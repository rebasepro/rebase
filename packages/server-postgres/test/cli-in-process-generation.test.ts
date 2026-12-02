/**
 * One-shot schema generation runs in the driver's own process.
 *
 * Every generation used to be three Node processes: the `cora` CLI, the
 * driver (under tsx), and a tsx child per generator — `schema generate` one,
 * `db push` and `db generate` two. Each child paid a Node start, tsx's loader
 * and an import of the whole server package before reading a table:
 * about 0.5 s apiece. The driver is one-shot, so nothing in it can go stale.
 *
 * These run the real driver CLI under tsx, with a preload that records every
 * process it spawns, and assert the generator scripts are not among them — and
 * that what is written, and what is printed on failure, is what the child
 * wrote and printed. `--watch` keeps its child (it must re-import on every
 * save); that path is not exercised here.
 */
import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const packageRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(packageRoot, "..", "..");
const fixtures = path.join(packageRoot, "test", "fixtures");

/** The workspace's tsx, found the way `resolveLocalBin` finds it. */
function tsxBin(): string {
    let dir = packageRoot;
    for (;;) {
        const candidate = path.join(dir, "node_modules", ".bin", "tsx");
        if (fs.existsSync(candidate)) return candidate;
        const parent = path.dirname(dir);
        if (parent === dir) break;
        dir = parent;
    }
    throw new Error("tsx not found");
}

/** A CommonJS preload that appends every spawned command line to `$SPAWN_LOG`. */
const RECORD_SPAWNS = `
const childProcess = require("child_process");
const fs = require("fs");
const { syncBuiltinESMExports } = require("module");
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "fork"]) {
    const original = childProcess[name];
    childProcess[name] = function (command, args, ...rest) {
        const argv = Array.isArray(args) ? args : [];
        fs.appendFileSync(process.env.SPAWN_LOG, JSON.stringify([String(command), ...argv.map(String)]) + "\\n");
        return original.call(this, command, args, ...rest);
    };
}
syncBuiltinESMExports();
`;

let work: string;
let spawnLog: string;
let preload: string;

beforeEach(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-inproc-gen-"));
    spawnLog = path.join(work, "spawns.log");
    preload = path.join(work, "record-spawns.cjs");
    fs.writeFileSync(preload, RECORD_SPAWNS);
    fs.writeFileSync(spawnLog, "");
});

afterEach(() => {
    fs.rmSync(work, { recursive: true, force: true });
});

function runDriver(args: string[]) {
    return spawnSync(tsxBin(), [path.join(packageRoot, "src", "cli.ts"), ...args], {
        cwd: work,
        encoding: "utf8",
        env: {
            ...process.env,
            DOTENV_CONFIG_QUIET: "true",
            // Workspace packages from source: a worktree has no `dist`.
            TSX_TSCONFIG_PATH: path.join(repoRoot, "tsconfig.typecheck.json"),
            NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --require ${preload}`.trim(),
            SPAWN_LOG: spawnLog
        }
    });
}

/** The command lines the driver spawned that ran one of the generator scripts. */
function generatorSpawns(): string[][] {
    return fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean)
        .map(line => JSON.parse(line) as string[])
        .filter(argv => argv.some(arg => /schema[\\/](?:bin[\\/])?generate-(?:drizzle-schema|postgres-ddl)\.[jt]s$/.test(arg)));
}

describe("schema generate", () => {
    it("writes the schema without starting a generator process", () => {
        const output = path.join(work, "schema.generated.ts");
        const result = runDriver([
            "schema", "generate",
            `--schema-dir=${path.join(fixtures, "broken-resources", "schema")}`,
            `--output=${output}`
        ]);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain(`Drizzle schema generated successfully at ${output}`);
        expect(fs.readFileSync(output, "utf8")).toContain("export const tags");
        // The preload ran: tsx's own relaunch of node is in the log.
        expect(fs.readFileSync(spawnLog, "utf8")).not.toBe("");
        expect(generatorSpawns()).toEqual([]);
    }, 60_000);

    // `cora build` runs this on every build, and `cora dev`'s backend runs
    // under `tsx watch`, which imports the file: a rewrite of identical bytes
    // still fires a change event, so every build restarted the running dev
    // backend (dropping its realtime sockets) though no table had changed
    // (loop-fresh-init, 2026-12-01).
    it("leaves an unchanged schema file untouched, and rewrites one that differs", () => {
        const output = path.join(work, "schema.generated.ts");
        const args = [
            "schema", "generate",
            `--schema-dir=${path.join(fixtures, "broken-resources", "schema")}`,
            `--output=${output}`
        ];
        expect(runDriver(args).status).toBe(0);
        const generated = fs.readFileSync(output, "utf8");
        const past = new Date("2020-01-01T00:00:00Z");
        fs.utimesSync(output, past, past);

        const again = runDriver(args);
        expect(again.status).toBe(0);
        expect(again.stdout).toContain(`Drizzle schema generated successfully at ${output}`);
        expect(fs.statSync(output).mtimeMs).toBe(past.getTime());

        fs.writeFileSync(output, generated + "\n// edited by hand\n");
        expect(runDriver(args).status).toBe(0);
        expect(fs.readFileSync(output, "utf8")).toBe(generated);
    }, 90_000);

    it("fails as the child did: its error, the verdict, exit 1, nothing written", () => {
        const output = path.join(work, "schema.generated.ts");
        const result = runDriver([
            "schema", "generate",
            `--schema-dir=${path.join(fixtures, "broken-collection", "schema")}`,
            `--output=${output}`
        ]);

        expect(result.status).toBe(1);
        expect(result.stderr).toContain("Error generating schema");
        expect(result.stderr).toContain("did not evaluate");
        expect(result.stderr).toContain("Drizzle schema generation failed — nothing was applied.");
        expect(fs.existsSync(output)).toBe(false);
        expect(generatorSpawns()).toEqual([]);
    }, 60_000);
});

describe("what the generator prints", () => {
    const schemaDir = () => `--schema-dir=${path.join(fixtures, "broken-resources", "schema")}`;

    it("ends `schema generate` on the next step, as plain text when stdout is not a terminal", () => {
        const output = path.join(work, "schema.generated.ts");
        const result = runDriver(["schema", "generate", schemaDir(), `--output=${output}`]);

        expect(result.status).toBe(0);
        expect(result.stdout).toContain("You can now run cora db generate");
        // The escapes were written by hand, so a log file got `[1m[44m…`.
        expect(result.stdout).not.toContain("\x1b[");
    }, 60_000);

    it("does not tell `db push` to run `db generate`, nor `db push --dry-run` to write the project", () => {
        // A project upgraded from a release that committed the generated SQL
        // into `drizzle/`, with a schema file that is out of date.
        const schemaFile = path.join(work, "src", "schema.generated.ts");
        fs.mkdirSync(path.dirname(schemaFile), { recursive: true });
        fs.writeFileSync(schemaFile, "// hand-checked, out of date\n");
        const legacy = path.join(work, "drizzle", "schema.sql");
        fs.mkdirSync(path.dirname(legacy), { recursive: true });
        fs.writeFileSync(legacy, "-- This file is auto-generated by the Corabase DDL generator.\n");

        // The fixture's table without its throwing resources module.
        const tablesDir = path.join(work, "schema");
        fs.cpSync(path.join(fixtures, "broken-resources", "schema"), tablesDir, { recursive: true });

        // No database: the run stops at Atlas. Everything asserted happens before.
        const result = runDriver(["db", "push", "--dry-run", `--schema-dir=${tablesDir}`]);

        expect(result.stdout).toContain("PostgreSQL DDL generated successfully");

        expect(result.stdout).not.toContain("You can now run");
        expect(fs.readFileSync(schemaFile, "utf8")).toBe("// hand-checked, out of date\n");
        expect(fs.existsSync(legacy)).toBe(true);
        // The plan's input is still written, to the scratch directory.
        expect(fs.existsSync(path.join(work, ".corabase", "sql", "schema.sql"))).toBe(true);
    }, 60_000);

    it("does not tell `db generate` to run itself", () => {
        const tablesDir = path.join(work, "schema");
        fs.cpSync(path.join(fixtures, "broken-resources", "schema"), tablesDir, { recursive: true });

        // No database: the run stops at Atlas, after step 1.
        const result = runDriver(["db", "generate", `--schema-dir=${tablesDir}`]);

        expect(result.stdout).toContain("Drizzle schema generated successfully");
        expect(result.stdout).not.toContain("You can now run cora db generate");
    }, 60_000);

    it("prints a broken schema module's message without a stack, unless --debug", () => {
        const args = [
            "schema", "generate",
            `--schema-dir=${path.join(fixtures, "broken-collection", "schema")}`,
            `--output=${path.join(work, "out.ts")}`
        ];
        const plain = runDriver(args);
        expect(plain.status).toBe(1);
        expect(plain.stderr).toContain("did not evaluate");
        expect(plain.stderr).not.toMatch(/\n\s+at .+:\d+:\d+/);
        expect(plain.stderr).toContain("Re-run with --debug for the stack trace.");

        process.env.CORABASE_DEBUG = "1";
        try {
            const debug = runDriver(args);
            expect(debug.stderr).toMatch(/\n\s+at .+:\d+:\d+/);
        } finally {
            delete process.env.CORABASE_DEBUG;
        }
    }, 60_000);
});
