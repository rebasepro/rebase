/**
 * `cora db restore` of a backup taken on the other side of the 0.40 move from
 * `rebase` to `cora`, against a real Postgres.
 *
 * - A 0.39 backup (a real `rebase` schema) restored with `--clean` over a
 *   database 0.40 had already moved: the prelude dropped the compatibility
 *   `rebase`, the dump recreated a real one, and the stale `cora` stayed. The
 *   next boot then refused with CoraSchemaConflictError, whose advice — drop
 *   `rebase` — would have thrown the restored backup away. `--clean` now drops
 *   `cora` and `corabase` too, so the database is the backup's own and the
 *   next boot moves it.
 * - Without `--clean`, that restore is refused before anything runs, in words
 *   that name the move and the `--clean` way round it.
 * - The reverse: a 0.40 backup restored over a database still on `rebase`
 *   leaves no conflict either.
 *
 * The starting point is the 0.39 baseline the upgrade suite uses. Requires
 * Docker and the Postgres client tools (`pg_dump`, `pg_restore`, `psql`).
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import pg from "pg";
import { fileURLToPath } from "url";
import { execa } from "execa";
import { imageForLocalClient, startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { coraRolesSetupSql } from "../../src/security/legacy-roles.js";
import { readCoraSchemaState, type CoraSchemaState } from "../../src/schema/legacy-schema.js";
import { prepareCoraSchema } from "../../src/schema/cora-schema-boot.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, "../..");
const monorepoRoot = path.resolve(pkgRoot, "../..");
const cliScript = path.join(pkgRoot, "src", "cli.ts");
const tsxBin = path.join(monorepoRoot, "node_modules", ".bin", "tsx");

const BASELINE = fileURLToPath(new URL("./boot-baselines/v0.39.0/", import.meta.url));
const ROLES_SQL = fs.readFileSync(`${BASELINE}roles.sql`, "utf8");
const DATABASE_SQL = fs.readFileSync(`${BASELINE}database.sql`, "utf8");

/** The users the 0.39 baseline holds. */
const BASELINE_USERS = 3;

function cleanEnv(connectionString: string): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (value !== undefined && !/^(npm_|PNPM_|pnpm_|NPM_)/i.test(key)) env[key] = value;
    }
    env.DATABASE_URL = connectionString;
    return env;
}

describe("cora db restore across the 0.40 schema move (E2E)", () => {
    let container: PgContainer;
    let backend: string;
    let dump039: string;
    let dump040: string;
    const quiet: Array<{ mockRestore(): void }> = [];

    const urlFor = (database: string, user?: { name: string; password: string }): string => {
        const url = new URL(container.connectionString);
        url.pathname = `/${database}`;
        if (user) {
            url.username = user.name;
            url.password = user.password;
        }
        return url.toString();
    };
    const asApp = (database: string) => urlFor(database, { name: "app", password: "app" });

    const query = async (url: string, text: string): Promise<Record<string, unknown>[]> => {
        const client = new pg.Client({ connectionString: url });
        await client.connect();
        try {
            return (await client.query(text)).rows;
        } finally {
            await client.end();
        }
    };

    const psql = async (database: string, sql: string): Promise<void> => {
        await execa("docker", ["exec", "-i", container.containerName, "psql", "-U", "rebase", "-d", database, "-v", "ON_ERROR_STOP=1", "-q"], { input: sql });
    };

    const stateOf = async (database: string): Promise<CoraSchemaState> => {
        const client = new pg.Client({ connectionString: urlFor(database) });
        await client.connect();
        try {
            return (await readCoraSchemaState(async (text) => (await client.query(text)).rows)).state;
        } finally {
            await client.end();
        }
    };

    const usersIn = async (database: string, schema: "corabase" | "rebase"): Promise<number> =>
        Number((await query(urlFor(database), `SELECT count(*)::int AS n FROM "${schema}".users`))[0].n);

    /** `prepareCoraSchema`, as the 0.40 boot runs it first, connected as the database's owner. */
    const moveAsBoot = async (database: string): Promise<void> => {
        const pool = new pg.Pool({ connectionString: asApp(database) });
        try {
            await prepareCoraSchema(pool, { provision: true, rls: { roles: ["cora_user"], provisionRole: "auto" } });
        } finally {
            await pool.end();
        }
    };

    const cli = (database: string, args: string[]) =>
        execa(tsxBin, [cliScript, ...args], {
            cwd: backend, env: cleanEnv(urlFor(database)), reject: false, stdin: "ignore", all: true
        });

    const backupOf = async (database: string, dir: string): Promise<string> => {
        const backup = await cli(database, ["db", "backup", "--out", dir]);
        expect(backup.exitCode, backup.all).toBe(0);
        const dump = fs.readdirSync(dir).find(name => name.endsWith(".dump"));
        expect(dump, backup.all).toBeDefined();
        return path.join(dir, dump!);
    };

    const restoreBaseline = async (database: string): Promise<void> => {
        await psql("rebase", `CREATE DATABASE ${database} OWNER app`);
        await psql(database, DATABASE_SQL);
    };

    beforeAll(async () => {
        // pg_dump must be at least as new as the server; see imageForLocalClient.
        container = await startPgContainer({ image: await imageForLocalClient() });
        quiet.push(
            vi.spyOn(console, "log").mockImplementation(() => undefined),
            vi.spyOn(console, "info").mockImplementation(() => undefined),
            vi.spyOn(console, "debug").mockImplementation(() => undefined),
            vi.spyOn(console, "warn").mockImplementation(() => undefined)
        );
        await query(container.connectionString, "CREATE ROLE app LOGIN PASSWORD 'app' NOSUPERUSER NOCREATEROLE NOCREATEDB");
        await psql("rebase", ROLES_SQL);
        await psql("rebase", coraRolesSetupSql("app"));

        const base = fs.mkdtempSync(path.join(os.tmpdir(), "cora-move-restore-e2e-"));
        backend = path.join(base, "backend");
        fs.mkdirSync(backend, { recursive: true });
        fs.writeFileSync(path.join(backend, "package.json"), JSON.stringify({ name: "cora-move-restore-e2e", type: "module" }));

        // A 0.39 database, and its backup: the pre-0.40 dump.
        await restoreBaseline("taken039");
        dump039 = await backupOf("taken039", path.join(base, "backups-039"));

        // A database 0.40 moved, holding a user the 0.39 backup does not.
        await restoreBaseline("moved");
        await moveAsBoot("moved");
        await query(urlFor("moved"), "INSERT INTO corabase.users (email) VALUES ('after-the-move@example.com')");
        expect(await stateOf("moved")).toBe("current");
        dump040 = await backupOf("moved", path.join(base, "backups-040"));

        // A database still on 0.39, for the reverse.
        await restoreBaseline("still039");
        expect(await stateOf("still039")).toBe("legacy");
    }, 300_000);

    afterAll(async () => {
        for (const spy of quiet) spy.mockRestore();
        if (container) await stopPgContainer(container.containerName);
    }, 60_000);

    it("refuses a 0.39 backup over a moved database without --clean, naming the move, and changes nothing", async () => {
        const restored = await cli("moved", ["db", "restore", dump039, "--yes"]);
        const said = restored.all ?? "";

        expect(restored.exitCode, said).toBe(1);
        expect(said).toMatch(/taken before 0\.40/);
        expect(said).toMatch(/"moved" has been moved since/);
        expect(said).toMatch(/Nothing was restored or changed/);
        expect(said).toContain(`cora db restore ${dump039} --clean --yes`);
        expect(said).not.toMatch(/Roles: \d+ applied/);
        expect(await stateOf("moved")).toBe("current");
        expect(await usersIn("moved", "corabase")).toBe(BASELINE_USERS + 1);
    }, 120_000);

    it("refuses --clean --continue-on-error for it, since pg_restore's own --clean leaves cora behind", async () => {
        const restored = await cli("moved", ["db", "restore", dump039, "--clean", "--continue-on-error", "--yes"]);
        const said = restored.all ?? "";

        expect(restored.exitCode, said).toBe(1);
        expect(said).toMatch(/--continue-on-error/);
        expect(said).toMatch(/Nothing was restored or changed/);
        expect(await stateOf("moved")).toBe("current");
    }, 120_000);

    it("with --clean, restores a 0.39 backup over a moved database as the backup was, and the next boot moves it", async () => {
        const restored = await cli("moved", ["db", "restore", dump039, "--clean", "--yes"]);
        const said = restored.all ?? "";

        expect(restored.exitCode, said).toBe(0);
        expect(said).toMatch(/--clean also drops "cora"/);
        // Exactly the backup's pre-0.40 state: a real rebase, no cora.
        expect(await stateOf("moved")).toBe("legacy");
        expect(await usersIn("moved", "rebase")).toBe(BASELINE_USERS);

        // And the 0.40 boot moves it, as it moves any 0.39 database.
        await moveAsBoot("moved");
        expect(await stateOf("moved")).toBe("current");
        expect(await usersIn("moved", "corabase")).toBe(BASELINE_USERS);
        const [stamp] = await query(urlFor("moved"), "SELECT value FROM corabase.schema_meta WHERE key = 'auth_schema_version'");
        expect(stamp.value).toBe("4");
    }, 180_000);

    it("refuses a 0.40 backup over a database still on rebase without --clean, naming the move", async () => {
        const restored = await cli("still039", ["db", "restore", dump040, "--yes"]);
        const said = restored.all ?? "";

        expect(restored.exitCode, said).toBe(1);
        expect(said).toMatch(/taken by 0\.40 or later/);
        expect(said).toMatch(/Nothing was restored or changed/);
        expect(said).toContain(`cora db restore ${dump040} --clean --yes`);
        expect(await stateOf("still039")).toBe("legacy");
        expect(await usersIn("still039", "rebase")).toBe(BASELINE_USERS);
    }, 120_000);

    it("with --clean, restores a 0.40 backup over a database still on rebase and leaves no conflict", async () => {
        const restored = await cli("still039", ["db", "restore", dump040, "--clean", "--yes"]);
        const said = restored.all ?? "";

        expect(restored.exitCode, said).toBe(0);
        expect(await stateOf("still039")).toBe("current");
        expect(await usersIn("still039", "corabase")).toBe(BASELINE_USERS + 1);
        // The boot finds nothing to refuse.
        await expect(moveAsBoot("still039")).resolves.toBeUndefined();
    }, 180_000);
});
