/**
 * `db backup`, `db restore`, `db branch list`, `db branch info` and
 * `schema introspect` against a database that is not running say so the way
 * `db push` does: the boxed "Cannot connect to PostgreSQL at host:port" and
 * its fixes.
 *
 * `db backup` printed `✗ connect ECONNREFUSED 127.0.0.1:5433` and nothing
 * else. `db branch list` printed `✗ Failed query: CREATE SCHEMA IF NOT EXISTS
 * rebase params: connect ECONNREFUSED…` — a Drizzle wrapper, and the sign that
 * a read-only `list` ran DDL first.
 *
 * No Docker: a port nothing listens on refuses the connection at once. In the
 * e2e lane because it runs the driver CLI in-process, which needs ESM.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { logger } from "@corabase/server";
import { runPluginCommand } from "../../src/cli.js";
import { openRebase } from "../../src/index.js";
import { col, defineTable } from "@corabase/types";
import { compileSchema } from "@corabase/common";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const tsxBin = path.join(pkgRoot, "..", "..", "node_modules", ".bin", "tsx");

/** A port that refuses: bound, then closed, so nothing is on it. */
async function closedPort(): Promise<number> {
    const server = net.createServer();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("no port");
    await new Promise<void>(resolve => server.close(() => resolve()));
    return address.port;
}

/**
 * A one-table `schema` directory under `dir`. The builders are imported by
 * path, from source: the directory is outside the workspace, and the module
 * is loaded both in this process and by a spawned driver.
 */
function writeTasksSchema(dir: string): string {
    const schema = path.join(dir, "schema");
    fs.mkdirSync(schema);
    const builders = JSON.stringify(path.join(pkgRoot, "..", "types", "src", "index.ts"));
    fs.writeFileSync(path.join(schema, "tasks.ts"),
        `import { col, defineTable } from ${builders};\n` +
        "export const tasks = defineTable(\"tasks\", { columns: { id: col.uuid().primaryKey().defaultRandom() }, rls: \"admin-only\" });\n");
    fs.writeFileSync(path.join(schema, "index.ts"), "export { tasks } from \"./tasks\";\n");
    return schema;
}

class Exited extends Error {
    constructor(readonly code: number | undefined) {
        super(`process.exit(${code})`);
    }
}

describe("db commands with the database down", () => {
    const originalEnv = { DATABASE_URL: process.env.DATABASE_URL, cwd: process.cwd() };
    let stderr: string[];
    let port: number;
    let workDir: string;

    beforeEach(async () => {
        port = await closedPort();
        process.env.DATABASE_URL = `postgresql://app:app@127.0.0.1:${port}/app?sslmode=disable`;
        // A directory with no .env, so the URL above is the one read.
        workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-db-down-"));
        process.chdir(workDir);
        stderr = [];
        const capture = (...parts: unknown[]) => { stderr.push(parts.map(String).join(" ")); };
        vi.spyOn(console, "error").mockImplementation(capture);
        vi.spyOn(console, "warn").mockImplementation(capture);
        vi.spyOn(console, "log").mockImplementation(() => undefined);
        vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
            throw new Exited(typeof code === "number" ? code : undefined);
        });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        process.chdir(originalEnv.cwd);
        if (originalEnv.DATABASE_URL === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = originalEnv.DATABASE_URL;
        fs.rmSync(workDir, { recursive: true, force: true });
    });

    async function run(args: string[]): Promise<{ code: number | undefined; stderr: string }> {
        let code: number | undefined;
        try {
            await runPluginCommand(args);
        } catch (error) {
            if (!(error instanceof Exited)) throw error;
            code = error.code;
        }
        return { code, stderr: stderr.join("\n") };
    }

    for (const args of [["db", "backup"], ["db", "branch", "list"], ["db", "branch", "info", "feature_x"]]) {
        it(`corabase ${args.join(" ")} names the database it cannot reach, and runs nothing`, async () => {
            const { code, stderr: written } = await run(args);
            expect(code).toBe(1);
            expect(written).toContain(`Cannot connect to PostgreSQL at 127.0.0.1:${port}`);
            expect(written).not.toMatch(/Failed query/);
            expect(written).not.toMatch(/CREATE SCHEMA/);
        });
    }

    it("corabase schema introspect names it, says it once, and leaves no empty directory", async () => {
        // Spawned: the introspector is a child process of the driver CLI.
        const output = path.join(workDir, "backend", "schema");
        const env = { ...process.env, DATABASE_URL: process.env.DATABASE_URL ?? "" };
        const run = await execa(tsxBin, [path.join(pkgRoot, "src", "cli.ts"), "schema", "introspect", "--schema-dir", output],
            { cwd: workDir, env, reject: false, stdin: "ignore", all: true });
        expect(run.exitCode).toBe(1);
        expect(run.all).toContain(`Cannot connect to PostgreSQL at 127.0.0.1:${port}`);
        expect(run.all).not.toMatch(/Failed to run schema introspector/);
        expect(fs.existsSync(output)).toBe(false);
    }, 60_000);

    /**
     * `db push` and `db migrate` printed `⚠️ Failed to bootstrap the RLS helper
     * functions: connect ECONNREFUSED…` above the banner: the first step that
     * reaches the database reported the failure as a warning of its own, then
     * the next one said what was actually wrong.
     */
    it("corabase db migrate says it once: the banner, with no RLS-helper warning above it", async () => {
        fs.mkdirSync(path.join(workDir, "drizzle", "migrations"), { recursive: true });
        fs.writeFileSync(path.join(workDir, "drizzle", "migrations", "20260101000000_init.sql"), "CREATE TABLE t (id int);\n");
        const { code, stderr: written } = await run(["db", "migrate"]);
        expect(code).toBe(1);
        expect(written).toContain(`Cannot connect to PostgreSQL at 127.0.0.1:${port}`);
        expect(written).not.toMatch(/Failed to bootstrap the RLS helper functions/);
        expect(written.match(/Cannot connect to PostgreSQL/g)).toHaveLength(1);
    });

    it("corabase db push says it once too", async () => {
        const schema = writeTasksSchema(workDir);
        const { code, stderr: written } = await run(["db", "push", "--schema-dir", schema, "--yes"]);
        expect(code).toBe(1);
        expect(written).toContain(`Cannot connect to PostgreSQL at 127.0.0.1:${port}`);
        expect(written).not.toMatch(/Failed to bootstrap the RLS helper functions/);
        expect(written.match(/Cannot connect to PostgreSQL/g)).toHaveLength(1);
    }, 60_000);

    /**
     * `corabase console -e` printed an empty `❌ [ERROR]` line, the banner, then
     * the same diagnosis again as the error: opening logged the banner and
     * threw, and the console printed what it threw.
     */
    it("corabase console --eval names it once: no empty error line, no second copy", async () => {
        const schema = writeTasksSchema(workDir);
        const env = { ...process.env, DATABASE_URL: process.env.DATABASE_URL ?? "", LOG_LEVEL: "info" };
        const console = await execa(tsxBin, [path.join(pkgRoot, "src", "cli.ts"), "console", "--eval", "1", "--schema-dir", schema],
            { cwd: workDir, env, reject: false, stdin: "ignore", all: true });
        expect(console.exitCode).toBe(1);
        expect(console.stdout).toBe("");
        expect(console.all).toContain(`Cannot connect to PostgreSQL at 127.0.0.1:${port}`);
        expect(console.all?.match(/Cannot connect to PostgreSQL/g)).toHaveLength(1);
        expect(console.all).not.toMatch(/\[ERROR\]\s*$/m);
    }, 60_000);

    it("openRebase throws one readable error, and logs nothing, for a database it cannot reach", async () => {
        const error = vi.spyOn(logger, "error");
        try {
            // Declared tables, so the open fails on the connection, not on reading the catalogue.
            const tasks = defineTable("tasks", { columns: { id: col.uuid().primaryKey() }, rls: "admin-only" });
            await expect(openRebase({ databaseUrl: process.env.DATABASE_URL ?? "", tables: compileSchema([tasks]) })).rejects.toThrow(new RegExp(`^Cannot connect to PostgreSQL at 127\\.0\\.0\\.1:${port}: connect ECONNREFUSED`));
            expect(error).not.toHaveBeenCalled();
        } finally {
            error.mockRestore();
        }
    });

    it("corabase db restore names it too", async () => {
        const dump = path.join(workDir, "x.dump");
        fs.writeFileSync(dump, "not a real dump");
        const { code, stderr: written } = await run(["db", "restore", dump, "--yes"]);
        expect(code).toBe(1);
        expect(written).toContain(`Cannot connect to PostgreSQL at 127.0.0.1:${port}`);
    });
});
