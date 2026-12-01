/**
 * E2E: `cora db push` against a database whose role owns it but may not
 * create databases — the shape of a Corabase Cloud tenant (`app`, NOCREATEDB).
 *
 * Atlas plans every change in an empty scratch database, `<db>_dev_diff`,
 * which the push creates with `CREATE DATABASE`. Here that is refused, and
 * `db push --dry-run` failed with "permission denied to create database",
 * then Atlas's `database "…_dev_diff" does not exist (3D000)`.
 *
 * Three ways through, each against real Postgres:
 *  - run by `cora`, the driver asks its parent for an empty database (the CLI
 *    starts a throwaway PGlite) and plans against that one;
 *  - run alone, it stops before Atlas and names the variable that supplies one
 *    and the SQL an admin can run;
 *  - after that SQL, the scratch database an admin made is used and kept.
 *
 * Requires Docker, or `CORABASE_E2E_PG_URL` naming a Postgres server this suite
 * may create (and drop) databases and roles on.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import pg from "pg";
import { createRequire } from "module";
import { fileURLToPath, pathToFileURL } from "url";
import { execa } from "execa";
import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { coraRolesSetupSql } from "../../src/security/legacy-roles.js";
import {
    ATLAS_DEV_DATABASE_MESSAGE,
    ATLAS_DEV_DATABASE_REQUEST_ENV
} from "../../src/atlas-dev-database-request.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const pkgRoot = path.resolve(__dirname, "../..");
const monorepoRoot = path.resolve(pkgRoot, "../..");
const tsxLoader = pathToFileURL(createRequire(path.join(monorepoRoot, "noop.js")).resolve("tsx")).href;

const ITEMS = `import { col, defineTable } from "@corabase/types";

export const items = defineTable("items", {
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        title: col.text()
    },
    rls: "admin-only"
});
`;

const suffix = crypto.randomUUID().slice(0, 8);
const ROLE = `app_${suffix}`;
const DATABASE = `nocreatedb_${suffix}`;
const SCRATCH = `${DATABASE}_dev_diff`;
const SUPPLIED = `supplied_dev_${suffix}`;

function cleanEnv(connectionString: string): Record<string, string> {
    const env = { ...process.env } as Record<string, string>;
    for (const key of Object.keys(env)) {
        if (/^(npm_|PNPM_|pnpm_|NPM_|CORABASE_ATLAS_)/i.test(key)) delete env[key];
    }
    env.DATABASE_URL = connectionString;
    env.TSX_TSCONFIG_PATH = path.join(monorepoRoot, "tsconfig.typecheck.json");
    return env;
}

function withDatabase(server: string, database: string, credentials?: { user: string; password: string }): string {
    const url = new URL(server);
    url.pathname = `/${database}`;
    if (credentials) {
        url.username = credentials.user;
        url.password = credentials.password;
    }
    return url.toString();
}

describe("db push with a role that may not create databases", () => {
    let container: PgContainer | undefined;
    let server: string;
    let appUrl: string;
    let workDir: string;
    let schemaDir: string;

    async function asAdmin<T>(work: (client: pg.Client) => Promise<T>, database?: string): Promise<T> {
        const client = new pg.Client({ connectionString: database ? withDatabase(server, database) : server });
        await client.connect();
        try {
            return await work(client);
        } finally {
            await client.end();
        }
    }

    async function databaseExists(name: string): Promise<boolean> {
        return asAdmin(async client => (await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name])).rowCount === 1);
    }

    beforeAll(async () => {
        if (process.env.CORABASE_E2E_PG_URL) {
            server = process.env.CORABASE_E2E_PG_URL;
        } else {
            container = await startPgContainer();
            server = container.connectionString;
        }
        await asAdmin(async client => {
            await client.query(`CREATE ROLE "${ROLE}" LOGIN PASSWORD 'app' NOSUPERUSER NOCREATEDB NOCREATEROLE`);
            await client.query(`CREATE DATABASE "${DATABASE}" OWNER "${ROLE}"`);
        });
        // The roles the platform creates for a tenant before its first deploy.
        await asAdmin(client => client.query(coraRolesSetupSql(ROLE)), DATABASE);
        appUrl = withDatabase(server, DATABASE, { user: ROLE, password: "app" });

        const base = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-push-nocreatedb-"));
        workDir = path.join(base, "backend");
        schemaDir = path.join(workDir, "schema");
        fs.mkdirSync(schemaDir, { recursive: true });
        fs.writeFileSync(path.join(workDir, "package.json"), JSON.stringify({ name: "e2e-push-nocreatedb", type: "module" }));
        fs.writeFileSync(path.join(schemaDir, "items.ts"), ITEMS);
        fs.writeFileSync(path.join(schemaDir, "index.ts"), `export { items } from "./items";\n`);
    }, 120_000);

    afterAll(async () => {
        if (container) {
            await stopPgContainer(container.containerName);
            return;
        }
        if (!server) return;
        await asAdmin(async client => {
            for (const name of [DATABASE, SCRATCH, SUPPLIED]) {
                await client.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
            }
            await client.query(`DROP ROLE IF EXISTS "${ROLE}"`);
        }).catch(() => undefined);
    }, 60_000);

    /** The driver CLI as `cora` spawns it: node with the tsx loader, an IPC channel when `parent` answers on it. */
    function runPush(extra: string[], parent?: { supply: () => Promise<string> }) {
        const env = cleanEnv(appUrl);
        if (parent) env[ATLAS_DEV_DATABASE_REQUEST_ENV] = "1";
        const subprocess = execa(
            process.execPath,
            ["--import", tsxLoader, path.join(pkgRoot, "src", "cli.ts"), "db", "push", "--schema-dir", schemaDir, ...extra],
            { cwd: workDir, env, reject: false, stdin: "ignore", all: true, ipc: true }
        );
        const requests: unknown[] = [];
        if (parent) {
            subprocess.on("message", (message: unknown) => {
                requests.push(message);
                parent.supply().then(
                    url => subprocess.send({ type: ATLAS_DEV_DATABASE_MESSAGE, url }),
                    (err: unknown) => subprocess.send({ type: ATLAS_DEV_DATABASE_MESSAGE, error: String(err) })
                );
            });
        }
        return { result: subprocess, requests };
    }

    it("run alone, stops before Atlas and says how to supply a database to plan against", async () => {
        const { result } = runPush(["--dry-run"]);
        const run = await result;

        expect(run.exitCode, run.all).not.toBe(0);
        expect(run.all).toContain(SCRATCH);
        expect(run.all).toContain("CORABASE_ATLAS_DEV_URL");
        expect(run.all).toContain(`CREATE DATABASE "${SCRATCH}" OWNER "${ROLE}"`);
        expect(run.all).toContain(`ALTER ROLE "${ROLE}" CREATEDB`);
        // Not Atlas's symptom: the push stopped on the cause.
        expect(run.all).not.toContain("3D000");
        expect(await databaseExists(SCRATCH)).toBe(false);
    }, 120_000);

    it("run by cora, plans and applies against the empty database its parent supplies", async () => {
        const supply = async (): Promise<string> => {
            await asAdmin(client => client.query(`CREATE DATABASE "${SUPPLIED}"`));
            return withDatabase(server, SUPPLIED);
        };

        const dry = runPush(["--dry-run"], { supply });
        const planned = await dry.result;
        expect(planned.exitCode, planned.all).toBe(0);
        expect(planned.all).toMatch(/CREATE TABLE "public"\."items"/);
        expect(dry.requests).toEqual([{ type: ATLAS_DEV_DATABASE_MESSAGE }]);
        await asAdmin(client => client.query(`DROP DATABASE "${SUPPLIED}" WITH (FORCE)`));

        const applied = await runPush([], { supply }).result;
        expect(applied.exitCode, applied.all).toBe(0);
        const table = await asAdmin(client => client.query("SELECT to_regclass('public.items') IS NOT NULL AS present"), DATABASE);
        expect(table.rows[0].present).toBe(true);
        expect(await databaseExists(SCRATCH)).toBe(false);
        await asAdmin(client => client.query(`DROP DATABASE "${SUPPLIED}" WITH (FORCE)`));
    }, 240_000);

    it("uses, and keeps, the scratch database an admin created with the SQL it printed", async () => {
        await asAdmin(client => client.query(`CREATE DATABASE "${SCRATCH}" OWNER "${ROLE}"`));
        fs.writeFileSync(path.join(schemaDir, "items.ts"), ITEMS.replace("title: col.text()", "title: col.text(),\n        body: col.text()"));

        const run = await runPush(["--dry-run"]).result;

        expect(run.exitCode, run.all).toBe(0);
        // Planned against it: whatever the earlier tests applied, the new column is in the plan.
        expect(run.all).toMatch(/"body" text/);
        expect(await databaseExists(SCRATCH)).toBe(true);
    }, 120_000);
});
