/**
 * The driver is told where `rebase` was run.
 *
 * It runs in `backend/`, so the paths it resolves itself were relative to the
 * wrong directory: `corabase db backup` with no `--out` wrote to
 * `<root>/backend/backups` and `corabase db backups list` looked there, while
 * `corabase db backup --out ./backups`, whose path this CLI resolves, wrote to
 * `<root>/backups`. `CORABASE_INVOCATION_CWD` is what the driver resolves against
 * (`INVOCATION_CWD_ENV` in `@corabase/server-postgres`).
 */
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const ROOT = path.resolve("/projects/shop");

vi.mock("../utils/project", async importOriginal => ({
    ...(await importOriginal<typeof import("../utils/project")>()),
    findProjectRoot: () => ROOT,
    requireProjectRoot: () => ROOT,
    requireBackendDir: () => path.join(ROOT, "backend"),
    findEnvFile: () => path.join(ROOT, ".env"),
    readEnvFile: () => ({ DATABASE_URL: "postgres://u:p@127.0.0.1:5432/shop" }),
    resolveTsx: () => "/bin/true",
    getActiveBackendPlugin: () => "@corabase/server-postgres",
    resolvePluginCliScript: () => "/tmp/rebase-test-plugin-cli.js"
}));

vi.mock("execa", () => ({ execa: vi.fn(async () => ({ exitCode: 0 })) }));

vi.mock("../dev-db/prepare", () => ({
    prepareDatabaseEnv: vi.fn(async () => ({
        env: {},
        database: { kind: "external" as const, url: "postgres://u:p@127.0.0.1:5432/shop", source: "env-file" as const },
        description: "the configured database"
    })),
    managedNotices: () => [],
    DEV_DATABASE_KIND_ENV: "CORABASE_DEV_DATABASE_KIND",
    // The scaffold default; a flag can name another database for one command.
    devDatabaseKind: () => "managed" as const,
    resolveProjectDatabase: () => ({ kind: "external" as const, url: "postgres://u:p@127.0.0.1:5432/shop", source: "env-file" as const }),
    resolveActiveBranch: () => null,
    resolveComposeUrl: () => null
}));

import { dbCommand } from "./db";
import { execa } from "execa";

const execaSpy = vi.mocked(execa);
import { spawnCall } from "../../test/helpers/spawn-call";
const argv = (...line: string[]) => ["/usr/bin/node", "/usr/local/bin/rebase", ...line];

/** The driver spawn: its working directory and environment. */
function driverSpawn(): { cwd?: string; env?: Record<string, string> } {
    const call = spawnCall(execaSpy.mock.calls.at(-1));
    return call ? { cwd: call.cwd, env: call.env } : {};
}

beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => vi.restoreAllMocks());

describe("the directory `rebase` was run from", () => {
    it.each([
        ["backup", ["db", "backup"]],
        ["backups", ["db", "backups", "list"]],
        ["restore", ["db", "restore", "./backups/x.dump", "--yes"]]
    ])("reaches the driver for `db %s`, which runs in backend/", async (subcommand, line) => {
        await dbCommand(subcommand, argv(...line));

        expect(driverSpawn().cwd).toBe(path.join(ROOT, "backend"));
        expect(driverSpawn().env?.CORABASE_INVOCATION_CWD).toBe(process.cwd());
    });
});

// The driver's "Cannot connect" banner said "Verify DATABASE_URL in your .env
// file" whatever named the database; it is told which, to name that instead.
describe("what named the database", () => {
    it("reaches the driver as CORABASE_DATABASE_SOURCE", async () => {
        await dbCommand("push", argv("db", "push"));

        expect(driverSpawn().env?.CORABASE_DATABASE_SOURCE).toBe("env-file");
    });

    // The driver gives the managed database its own Atlas handling
    // (`--skip-lock`, the revisions table made first). A project whose default
    // is the managed database, migrating a real Postgres named by a flag, must
    // not get it: the kind is the database this command resolved.
    it("reaches the driver as the kind this command resolved, not the project's default", async () => {
        await dbCommand("migrate", argv("db", "migrate", "--database-url", "postgres://u:p@127.0.0.1:5432/shop"));

        expect(driverSpawn().env?.CORABASE_DEV_DATABASE_KIND).toBe("external");
    });
});
