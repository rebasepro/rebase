/**
 * `corabase console`: the CLI's half — the line is checked strictly, the
 * database is resolved the way `corabase db push` resolves it, and the driver is
 * handed `console …` with the paths made absolute and the history file named.
 *
 * The driver's half (`server-postgres/src/cli-console.ts`) is exercised against
 * a real database in `server-postgres/test/e2e/open-rebase-e2e.test.ts`.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let scratch: string;

vi.mock("../utils/project", async importOriginal => {
    const actual = await importOriginal<typeof import("../utils/project")>();
    return {
        ...actual,
        requireProjectRoot: () => scratch,
        requireBackendDir: () => path.join(scratch, "backend"),
        findEnvFile: () => null,
        getActiveBackendPlugin: () => "@corabase/server-postgres",
        resolvePluginCliScript: () => "/tmp/rebase-test-plugin-cli.ts"
    };
});

vi.mock("../dev-db/prepare", async importOriginal => {
    const actual = await importOriginal<typeof import("../dev-db/prepare")>();
    return {
        ...actual,
        devDatabaseKind: () => "managed",
        prepareDatabaseEnv: vi.fn(async (_root: string, options: { onProgress?: (line: string) => void }) => {
            options.onProgress?.("Starting the development database…");
            return {
                database: { kind: "managed", source: "managed" },
                env: { DATABASE_URL: "postgresql://postgres@127.0.0.1:54329/managed", CORABASE_DB_POOL_MAX: "1" },
                description: "the managed development database"
            };
        }),
        managedNotices: () => ["Using the managed development database."]
    };
});

vi.mock("execa", () => ({ execa: vi.fn(async () => ({ exitCode: 0 })) }));

import { execa } from "execa";
import { consoleCommand } from "./console";
import { prepareDatabaseEnv } from "../dev-db/prepare";

const execaSpy = vi.mocked(execa);
import { spawnCall } from "../../test/helpers/spawn-call";
const prepareSpy = vi.mocked(prepareDatabaseEnv);
let stdout: string[];
let stderr: string[];

beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-console-"));
    fs.mkdirSync(path.join(scratch, "backend"), { recursive: true });
    fs.mkdirSync(path.join(scratch, "backend", "schema"), { recursive: true });
    execaSpy.mockClear();
    prepareSpy.mockClear();
    stdout = [];
    stderr = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { stdout.push(args.map(String).join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { stderr.push(args.map(String).join(" ")); });
});

afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(scratch, { recursive: true, force: true });
});

/** Run `body` with `process.stdin.isTTY` reading `tty`. */
async function withStdinTTY(tty: boolean, body: () => Promise<unknown>): Promise<void> {
    const own = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
    Object.defineProperty(process.stdin, "isTTY", { value: tty, configurable: true, writable: true });
    try {
        await body();
    } finally {
        if (own) Object.defineProperty(process.stdin, "isTTY", own);
        else Reflect.deleteProperty(process.stdin, "isTTY");
    }
}

/** What the driver was spawned with: its argv after the script, and its environment. */
function spawned(): { args: string[]; env: Record<string, string> } {
    expect(execaSpy).toHaveBeenCalledTimes(1);
    const call = spawnCall(execaSpy.mock.calls[0]);
    const argv = call?.args ?? [];
    const script = argv.indexOf("/tmp/rebase-test-plugin-cli.ts");
    return { args: argv.slice(script + 1), env: call?.env ?? {} };
}

describe("corabase console", () => {
    it("--eval hands the driver the code, the history file and the resolved database", async () => {
        await consoleCommand(["node", "corabase", "console", "-e", "rebase.sql('select 1')"]);

        const { args, env } = spawned();
        expect(args).toEqual([
            "console", "-e", "rebase.sql('select 1')",
            `--history=${path.join(scratch, ".rebase", "console_history")}`
        ]);
        expect(env.DATABASE_URL).toBe("postgresql://postgres@127.0.0.1:54329/managed");
        expect(env.CORABASE_DB_POOL_MAX).toBe("1");
    });

    it("tells the driver which kind of database this run resolved, flags included", async () => {
        // The driver words a failure to open for it: a managed database with
        // no free connection is not "is your Postgres running?".
        await consoleCommand(["node", "corabase", "console", "-e", "1"]);
        expect(spawned().env.CORABASE_DEV_DATABASE_KIND).toBe("managed");

        execaSpy.mockClear();
        prepareSpy.mockResolvedValueOnce({
            database: { kind: "external", url: "postgresql://me@db.example.com/app", source: "flag" },
            env: {},
            description: "your database (--database-url)"
        });
        await consoleCommand(["node", "corabase", "console", "-e", "1", "--database-url", "postgresql://me@db.example.com/app"]);
        expect(spawned().env.CORABASE_DEV_DATABASE_KIND).toBe("external");
    });

    it("--eval keeps stdout for the result: the database notices go to stderr", async () => {
        await consoleCommand(["node", "corabase", "console", "--eval", "1 + 1"]);
        expect(stdout).toEqual([]);
        expect(stderr.join("\n")).toContain("Using the managed development database.");
    });

    /**
     * `printf '…' | corabase console > out` put "Using the managed development
     * database…" in `out`, among the REPL's answers. Piped, stdout is what a
     * pipe reads; what the console says about itself goes to stderr, as it
     * does with --eval.
     */
    it("piped into the REPL, the database notices go to stderr", async () => {
        await withStdinTTY(false, () => consoleCommand(["node", "corabase", "console"]));
        expect(stdout).toEqual([]);
        expect(stderr.join("\n")).toContain("Using the managed development database.");
    });

    it("typed at a terminal, they stay on stdout", async () => {
        await withStdinTTY(true, () => consoleCommand(["node", "corabase", "console"]));
        expect(stdout.join("\n")).toContain("Using the managed development database.");
    });

    it("resolves --schema-dir from where the command was run, not from backend/", async () => {
        const cwd = process.cwd();
        process.chdir(scratch);
        try {
            await consoleCommand(["node", "corabase", "console", "--schema-dir", "backend/schema"]);
        } finally {
            process.chdir(cwd);
        }
        expect(spawned().args).toContain(fs.realpathSync(path.join(scratch, "backend", "schema")));
    });

    it("refuses --collections with the flag that replaced it, before anything starts", async () => {
        await expect(consoleCommand(["node", "corabase", "console", "-c", "config/collections"]))
            .rejects.toThrow(/-c was removed.*--schema-dir/s);
        expect(prepareSpy).not.toHaveBeenCalled();
        expect(execaSpy).not.toHaveBeenCalled();
    });

    it("refuses a --schema-dir path that is not there in its own terms, not db push's", async () => {
        vi.spyOn(process, "exit").mockImplementation((code?: string | number | null) => {
            throw new Error(`process.exit(${code})`);
        });

        await expect(consoleCommand(["node", "corabase", "console", "--schema-dir", path.join(scratch, "nope")]))
            .rejects.toThrow("process.exit(1)");

        const said = stderr.join("\n");
        expect(said).toContain("Schema directory not found");
        expect(said).toContain("Nothing was started");
        expect(said).not.toContain("drop");
        expect(execaSpy).not.toHaveBeenCalled();
    });

    it("refuses an unknown flag before a database is resolved", async () => {
        await expect(consoleCommand(["node", "corabase", "console", "--evel", "1"])).rejects.toThrow(/--evel/);
        expect(prepareSpy).not.toHaveBeenCalled();
        expect(execaSpy).not.toHaveBeenCalled();
    });

    it("--help prints every flag and touches nothing", async () => {
        await consoleCommand(["node", "corabase", "console", "--help"]);
        const help = stdout.join("\n");
        for (const flag of ["--eval", "--schema-dir", "--database-url", "--docker"]) expect(help).toContain(flag);
        expect(prepareSpy).not.toHaveBeenCalled();
        expect(execaSpy).not.toHaveBeenCalled();
    });
});
