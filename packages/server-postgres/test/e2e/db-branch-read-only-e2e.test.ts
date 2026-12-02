/**
 * `cora db branch list` and `info` read, and write nothing; `prune` writes
 * nothing it was not told to.
 *
 * Both ran `CREATE SCHEMA IF NOT EXISTS cora; CREATE SCHEMA IF NOT EXISTS corabase` and created the branch
 * registry before reading it, so a read-only command needed DDL rights, and
 * against a stopped database its first words were that DDL's Drizzle wrapper.
 * A database no branch was ever made on has no registry, and no branches.
 *
 * Requires Docker.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import pg from "pg";
import { startPgContainer, stopPgContainer, type PgContainer } from "./pg-setup.js";
import { runPluginCommand } from "../../src/cli.js";

class Exited extends Error {
    constructor(readonly code: number | undefined) {
        super(`process.exit(${code})`);
    }
}

describe("db branch list and info on a database with no branches", () => {
    let container: PgContainer;
    let admin: pg.Client;
    let workDir: string;
    let stdout: string[];
    let stderr: string[];
    const original = { DATABASE_URL: process.env.DATABASE_URL, cwd: process.cwd() };

    beforeAll(async () => {
        container = await startPgContainer();
        for (let attempt = 1; ; attempt++) {
            try {
                admin = new pg.Client({ connectionString: container.connectionString });
                await admin.connect();
                break;
            } catch (error) {
                if (attempt >= 10) throw error;
                await new Promise(resolve => setTimeout(resolve, 1000));
            }
        }
    }, 120_000);

    afterAll(async () => {
        if (admin) await admin.end().catch(() => {});
        if (container) await stopPgContainer(container.containerName);
    }, 30_000);

    beforeEach(() => {
        process.env.DATABASE_URL = container.connectionString;
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-branch-read-"));
        process.chdir(workDir);
        stdout = [];
        stderr = [];
        vi.spyOn(console, "log").mockImplementation((...parts: unknown[]) => { stdout.push(parts.map(String).join(" ")); });
        vi.spyOn(console, "error").mockImplementation((...parts: unknown[]) => { stderr.push(parts.map(String).join(" ")); });
        vi.spyOn(console, "warn").mockImplementation((...parts: unknown[]) => { stderr.push(parts.map(String).join(" ")); });
        vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
            throw new Exited(typeof code === "number" ? code : undefined);
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        process.chdir(original.cwd);
        if (original.DATABASE_URL === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = original.DATABASE_URL;
        fs.rmSync(workDir, { recursive: true, force: true });
    });

    async function run(args: string[]): Promise<number | undefined> {
        try {
            await runPluginCommand(args);
            return 0;
        } catch (error) {
            if (error instanceof Exited) return error.code;
            throw error;
        }
    }

    const legacySchemaExists = async () =>
        (await admin.query("SELECT 1 FROM pg_namespace WHERE nspname = 'cora'")).rows.length > 0;

    it("lists no branches, and creates neither the schema nor the registry", async () => {
        expect(await run(["db", "branch", "list"])).toBe(0);
        expect(stdout.join("\n")).toContain("No branches found");
        expect(await legacySchemaExists()).toBe(false);
    });

    it("refuses to prune without a terminal or --yes, instead of exiting 0 having done nothing", async () => {
        // A registry entry whose database is gone: something prune would remove.
        await admin.query(`CREATE SCHEMA IF NOT EXISTS cora; CREATE SCHEMA IF NOT EXISTS corabase;
            CREATE TABLE IF NOT EXISTS corabase.branches (name text PRIMARY KEY, db_name text NOT NULL UNIQUE,
                parent_db text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), metadata jsonb DEFAULT '{}');
            INSERT INTO corabase.branches (name, db_name, parent_db) VALUES ('gone', 'rb_gone', 'rebase')`);
        try {
            expect(await run(["db", "branch", "prune"])).toBe(1);
            expect(stderr.join("\n")).toContain("no terminal to confirm on");
            expect(stderr.join("\n")).toContain("--yes");
            expect((await admin.query("SELECT 1 FROM corabase.branches WHERE name = 'gone'")).rows).toHaveLength(1);
        } finally {
            await admin.query("DROP SCHEMA cora CASCADE");
        }
    });

    it("says a branch is not found, exits 1, and creates nothing", async () => {
        expect(await run(["db", "branch", "info", "feature_x"])).toBe(1);
        expect(stderr.join("\n")).toContain('Branch "feature_x" not found');
        expect(await legacySchemaExists()).toBe(false);
    });
});

/**
 * `db branch create` copies the database with `CREATE DATABASE … TEMPLATE`,
 * which refuses a source anyone is connected to. The connectivity probe every
 * `db` command runs first keeps its connection for the next step — on the
 * source database — and the branch command does not reuse it, so it has to be
 * let go before the copy. With it open, every create failed with "the source
 * database has active connections".
 */
describe("db branch create after the connectivity probe", () => {
    let container: PgContainer;
    let maintenance: pg.Client;
    let workDir: string;
    const original = { DATABASE_URL: process.env.DATABASE_URL, cwd: process.cwd() };

    beforeAll(async () => {
        container = await startPgContainer();
        // Every check runs on the `postgres` database: a session on the source
        // would itself block the copy under test.
        const url = new URL(container.connectionString);
        url.pathname = "/postgres";
        for (let attempt = 1; ; attempt++) {
            try {
                maintenance = new pg.Client({ connectionString: url.toString() });
                await maintenance.connect();
                break;
            } catch (error) {
                if (attempt >= 10) throw error;
                await new Promise(resolve => setTimeout(resolve, 1000));
            }
        }
    }, 120_000);

    afterAll(async () => {
        if (maintenance) await maintenance.end().catch(() => {});
        if (container) await stopPgContainer(container.containerName);
    }, 30_000);

    beforeEach(() => {
        process.env.DATABASE_URL = container.connectionString;
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-branch-create-"));
        process.chdir(workDir);
        vi.spyOn(console, "log").mockImplementation(() => {});
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
            throw new Exited(typeof code === "number" ? code : undefined);
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        process.chdir(original.cwd);
        if (original.DATABASE_URL === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = original.DATABASE_URL;
        fs.rmSync(workDir, { recursive: true, force: true });
    });

    async function run(args: string[]): Promise<number | undefined> {
        try {
            await runPluginCommand(args);
            return 0;
        } catch (error) {
            if (error instanceof Exited) return error.code;
            throw error;
        }
    }

    it("creates the branch database, and deletes it again", async () => {
        expect(await run(["db", "branch", "create", "probe_branch"])).toBe(0);
        const created = await maintenance.query("SELECT datname FROM pg_database WHERE datname LIKE '%probe_branch%'");
        expect(created.rows).toHaveLength(1);

        expect(await run(["db", "branch", "delete", "probe_branch", "--yes"])).toBe(0);
        const gone = await maintenance.query("SELECT datname FROM pg_database WHERE datname LIKE '%probe_branch%'");
        expect(gone.rows).toHaveLength(0);
    }, 60_000);
});
