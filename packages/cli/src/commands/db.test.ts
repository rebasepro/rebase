/**
 * `cora db` argument handling.
 *
 * The plugin CLI runs with `cwd: backendDir` — it must, because that is where
 * the plugin and its dependencies resolve from — while the developer types the
 * command at the project root. Every local path on the command line therefore
 * has to be resolved before the child is handed a different working directory.
 */
import { describe, it, expect, vi } from "vitest";
import path from "path";
import {
    absolutizeLocalPathArgs,
    databaseUrlOf,
    dbExamples,
    ManagedDatabaseRefusal,
    atlasDevDatabaseFor,
    atlasDevDatabaseOnRequest,
    refuseBranchOnManagedDatabase,
    refuseRestoreOnManagedDatabase
} from "./db.js";

const ROOT = path.resolve("/projects/my-app");

/**
 * Every spelling the driver's backup spec accepts — `backup-cli.ts` aliases
 * `--output` and `-o` onto `--out`, and `cora db backup --help` advertises
 * `--output`. The suite used to cover two of the three, and the uncovered one
 * was the one that was broken: `--output ./backups` reached the driver
 * unresolved and wrote under `backend/`.
 */
const DESTINATION_FLAGS = ["--out", "--output", "-o"];

describe("absolutizeLocalPathArgs", () => {
    it.each(DESTINATION_FLAGS)(
        "resolves a relative %s against the directory the user is standing in",
        flag => {
            /*
             * The reported bug: `cora db backup --out ./backups` from the
             * project root wrote to `backend/backups` while the success line
             * echoed the path as typed, so the file existed and the location
             * printed was wrong. That exact invocation is in `cora db
             * --help`'s own examples.
             */
            const out = absolutizeLocalPathArgs(["db", "backup", flag, "./backups"], ROOT);
            expect(out).toEqual(["db", "backup", flag, path.join(ROOT, "backups")]);
        }
    );

    it.each(DESTINATION_FLAGS)("handles the %s=<value> spelling", flag => {
        const out = absolutizeLocalPathArgs(["db", "backup", `${flag}=./backups`], ROOT);
        expect(out).toEqual(["db", "backup", `${flag}=${path.join(ROOT, "backups")}`]);
    });

    it.each(DESTINATION_FLAGS)("leaves an already-absolute %s path alone", flag => {
        const abs = path.resolve("/var/backups");
        expect(absolutizeLocalPathArgs(["db", "backup", flag, abs], ROOT))
            .toEqual(["db", "backup", flag, abs]);
    });

    it.each(DESTINATION_FLAGS)("never touches a remote %s destination", flag => {
        /*
         * The whole point of the fix is joining paths onto a cwd, and an
         * `s3://bucket/prefix` joined onto anything stops being a URL. Matched
         * as "scheme://" in general rather than a list of known schemes, so a
         * destination this build does not support yet still survives intact.
         */
        for (const url of ["s3://bucket/prefix", "gs://bucket/prefix", "https://example.com/x"]) {
            expect(absolutizeLocalPathArgs(["db", "backup", flag, url], ROOT))
                .toEqual(["db", "backup", flag, url]);
        }
    });

    it.each(DESTINATION_FLAGS)("does not mistake the next flag for the value of %s", flag => {
        const out = absolutizeLocalPathArgs(["db", "backup", flag, "--no-owner"], ROOT);
        expect(out).toEqual(["db", "backup", flag, "--no-owner"]);
    });

    it.each(DESTINATION_FLAGS)("does not treat %s's value as the restore positional", flag => {
        const out = absolutizeLocalPathArgs(
            ["db", "restore", flag, "./copy", "./backups/x.dump"],
            ROOT
        );
        expect(out).toEqual([
            "db", "restore", flag, path.join(ROOT, "copy"), path.join(ROOT, "backups/x.dump")
        ]);
    });

    it("resolves the dump file `db restore` reads", () => {
        // Otherwise the path printed by `db backup` could not be pasted into
        // `db restore` — the two commands would disagree about where it is.
        const out = absolutizeLocalPathArgs(
            ["db", "restore", "./backups/x.dump", "--create-db", "--target-db", "app_restored"],
            ROOT
        );
        expect(out).toEqual([
            "db", "restore", path.join(ROOT, "backups/x.dump"),
            "--create-db", "--target-db", "app_restored"
        ]);
    });

    it("does not treat a flag's value as the restore positional", () => {
        // `--target-db app_restored` must not have `app_restored` turned into a
        // path just because it is the first non-dash token after `restore`.
        const out = absolutizeLocalPathArgs(
            ["db", "restore", "--target-db", "app_restored", "./backups/x.dump"],
            ROOT
        );
        expect(out).toContain("app_restored");
        expect(out).toContain(path.join(ROOT, "backups/x.dump"));
    });

    it("leaves commands that carry no path untouched", () => {
        const args = ["db", "push", "--allow-destructive"];
        expect(absolutizeLocalPathArgs(args, ROOT)).toEqual(args);
    });

    it("does not mutate the array it was given", () => {
        const args = ["db", "backup", "--out", "./backups"];
        const copy = [...args];
        absolutizeLocalPathArgs(args, ROOT);
        expect(args).toEqual(copy);
    });
});

describe("atlasDevDatabaseOnRequest", () => {
    /**
     * Against a real Postgres the driver makes `<db>_dev_diff` itself, and a
     * role without CREATEDB (a Corabase Cloud tenant) is refused. The CLI then
     * starts a PGlite — only when the driver asks, never up front.
     */
    const start = () => vi.fn(async () => ({ url: "postgresql://postgres@127.0.0.1:61003/postgres", stop: vi.fn(async () => undefined) }));

    it.each(["push", "generate", "migrate"])("offers one for db %s, and starts it only when asked", async (sub) => {
        const starter = start();
        const offer = atlasDevDatabaseOnRequest(["node", "cora", "db", sub], {}, starter);
        expect(offer).toBeDefined();
        expect(starter).not.toHaveBeenCalled();
        expect(await offer?.url()).toContain("127.0.0.1:61003");
        expect(starter).toHaveBeenCalledTimes(1);
    });

    it("offers none for subcommands that do not use Atlas, or when CORABASE_ATLAS_DEV_URL names one", () => {
        for (const sub of ["backup", "restore", "branch", "pull"]) {
            expect(atlasDevDatabaseOnRequest(["node", "cora", "db", sub], {}, start())).toBeUndefined();
        }
        expect(atlasDevDatabaseOnRequest(["node", "cora", "db", "push"], { CORABASE_ATLAS_DEV_URL: "postgresql://me@localhost/scratch" }, start())).toBeUndefined();
    });
});

describe("atlasDevDatabaseFor", () => {
    /**
     * PGlite serves one database; Atlas needs a second empty one to diff
     * against. `CREATE DATABASE` against PGlite reports success and creates
     * nothing, so push, generate and migrate were refused on the managed
     * database — and with them every way to drop, rename or narrow a column
     * there. A throwaway second PGlite now stands in for the scratch database.
     */
    const fake = () => {
        const stop = vi.fn(async () => undefined);
        const start = vi.fn(async () => ({ url: "postgresql://postgres@127.0.0.1:61000/postgres?sslmode=disable", stop }));
        return { start, stop };
    };

    it.each(["push", "generate", "migrate"])("starts one for db %s on the managed database", async (sub) => {
        const { start } = fake();
        const dev = await atlasDevDatabaseFor(["node", "cora", "db", sub], "managed", {}, start);
        expect(start).toHaveBeenCalledTimes(1);
        expect(dev?.url).toContain("127.0.0.1:61000");
    });

    it("starts none against a real Postgres, where the driver makes <db>_dev_diff", async () => {
        const { start } = fake();
        for (const kind of ["url", "docker", "external"]) {
            expect(await atlasDevDatabaseFor(["node", "cora", "db", "push"], kind, {}, start)).toBeUndefined();
        }
        expect(start).not.toHaveBeenCalled();
    });

    it("starts none for subcommands that do not use Atlas", async () => {
        const { start } = fake();
        for (const sub of ["backup", "restore", "backups", "branch", "pull"]) {
            expect(await atlasDevDatabaseFor(["node", "cora", "db", sub], "managed", {}, start)).toBeUndefined();
        }
        expect(start).not.toHaveBeenCalled();
    });

    it("starts none when CORABASE_ATLAS_DEV_URL already names one", async () => {
        const { start } = fake();
        const dev = await atlasDevDatabaseFor(
            ["node", "cora", "db", "push"], "managed", { CORABASE_ATLAS_DEV_URL: "postgresql://me@localhost/scratch" }, start
        );
        expect(dev).toBeUndefined();
        expect(start).not.toHaveBeenCalled();
    });

    it("refuses as before, naming the cause and what works, when one cannot be started", async () => {
        const exit = vi.spyOn(process, "exit").mockImplementation(() => {
            throw new Error("the guard must not exit the process");
        });
        try {
            const failing = vi.fn(async () => { throw new Error("Could not load \"@electric-sql/pglite\""); });
            const error = await atlasDevDatabaseFor(["node", "cora", "db", "push"], "managed", {}, failing)
                .then(() => undefined, (e: unknown) => e);
            // A value, not an exit: `cora dev` runs this path in-process.
            expect(error).toBeInstanceOf(ManagedDatabaseRefusal);
            const output = (error as ManagedDatabaseRefusal).lines.join("\n");
            expect(output).toContain("@electric-sql/pglite");
            expect(output).toContain("DATABASE_URL");
            expect(output).toContain("CORABASE_ATLAS_DEV_URL");
        } finally {
            exit.mockRestore();
        }
    });
});

describe("refuseBranchOnManagedDatabase", () => {
    /**
     * Measured on a fresh `cora init` scaffold: `branch create` answered
     * `✓ Branch "feature_x" created successfully.`, `branch list` showed it at
     * 7.1 MB, and connecting to `rb_feature_x` reported `current_database()` =
     * `postgres`. A table created "in the branch" appeared in the parent.
     *
     * PGlite serves one database, so `CREATE DATABASE ... TEMPLATE` writes a
     * catalog row and nothing else — and the catalog row is what makes the
     * listing's `JOIN pg_database` corroborate it.
     */
    const call = (args: string[], kind: string) => {
        const exit = vi.spyOn(process, "exit").mockImplementation(() => {
            throw new Error("the guard must not exit the process");
        });
        try {
            refuseBranchOnManagedDatabase(args, kind);
        } catch (error) {
            expect(error).toBeInstanceOf(ManagedDatabaseRefusal);
            return { refused: true, output: (error as ManagedDatabaseRefusal).lines.join("\n") };
        } finally {
            exit.mockRestore();
        }
        return { refused: false, output: "" };
    };

    it("refuses db branch on the managed database", () => {
        const { refused, output } = call(["node", "cora", "db", "branch", "create", "x"], "managed");
        expect(refused).toBe(true);
        expect(output).toContain("does not work on the managed development database");
    });

    it.each(["create", "list", "info", "delete"])("refuses branch %s, not create alone", (action) => {
        // `list` used to end with "Create one with: cora db branch create",
        // which is an invitation to do the broken thing.
        const { refused } = call(["node", "cora", "db", "branch", action], "managed");
        expect(refused).toBe(true);
    });

    it("says why, in terms of what would actually happen to the data", () => {
        const { output } = call(["node", "cora", "db", "branch", "create", "x"], "managed");
        expect(output).toContain("the copy would be the");
        expect(output).toContain("PGlite");
    });

    it("names something that works rather than merely declining", () => {
        const { output } = call(["node", "cora", "db", "branch", "create", "x"], "managed");
        expect(output).toContain("cora dev --docker");
        expect(output).toContain("DATABASE_URL");
    });

    it.each(["external", "docker"])("allows branching on a real Postgres (%s)", (kind) => {
        const { refused } = call(["node", "cora", "db", "branch", "create", "x"], kind);
        expect(refused).toBe(false);
    });

    it("leaves the other db subcommands alone", () => {
        // push/generate/migrate get a throwaway Atlas database instead (see
        // atlasDevDatabaseFor); backup is not refused at all, and restore has
        // its own refusal (refuseRestoreOnManagedDatabase).
        for (const sub of ["push", "backup", "restore", "pull"]) {
            expect(call(["node", "cora", "db", sub], "managed").refused).toBe(false);
        }
    });
});

describe("refuseRestoreOnManagedDatabase", () => {
    /**
     * A backup carries its rows as COPY data, and the managed database's
     * socket server cannot take `COPY … FROM stdin`: `cora db restore
     * --clean` into it hung the daemon, and every command after it, until
     * the daemon was killed.
     */
    const call = (args: string[], kind: string) => {
        try {
            refuseRestoreOnManagedDatabase(args, kind);
        } catch (error) {
            expect(error).toBeInstanceOf(ManagedDatabaseRefusal);
            return { refused: true, output: (error as ManagedDatabaseRefusal).lines.join("\n") };
        }
        return { refused: false, output: "" };
    };
    const line = (...words: string[]) => ["node", "cora", "db", "restore", "./backups/app.dump", ...words];

    it.each([[["--clean", "--yes"]], [["--yes"]], [[]]])("refuses a restore into the managed database (%j)", (words) => {
        const { refused, output } = call(line(...words), "managed");
        expect(refused).toBe(true);
        expect(output).toContain("cora db restore does not work on the managed development database.");
        expect(output).toContain("COPY");
        expect(output).toContain("Nothing was restored.");
    });

    it("names the restore that works, and how the copy then reaches the managed database", () => {
        const { output } = call(line("--clean", "--yes"), "managed");
        expect(output).toContain("cora db restore ./backups/app.dump --docker --clean --yes");
        expect(output).toContain("cora db pull --from");
    });

    it.each(["external", "docker"])("restores into a real Postgres (%s)", (kind) => {
        expect(call(line("--clean", "--yes"), kind).refused).toBe(false);
    });

    it("leaves the other db subcommands alone", () => {
        for (const sub of ["push", "backup", "pull", "backups"]) {
            expect(call(["node", "cora", "db", sub], "managed").refused).toBe(false);
        }
    });
});

describe("the examples in `cora db --help`", () => {
    /**
     * `db branch` is refused on the managed development database, by the
     * guard above, in this same file. On the project the CLI had just
     * scaffolded, the first thing `cora db --help` offered used to be a
     * command that answers with a refusal. `db push` works there now, through
     * a throwaway Atlas database, and is offered.
     */
    // eslint-disable-next-line no-control-regex
    const plain = (kind: Parameters<typeof dbExamples>[0]) => dbExamples(kind).replace(/\x1b\[[0-9;]*m/g, "");

    const REFUSED_ON_MANAGED = ["cora db branch"];
    const FULL_WORKFLOW = ["cora db push", "cora db generate", "cora db migrate", "cora db branch"];

    it("offers db push on the managed database, for the changes boot will not make", () => {
        expect(plain("managed")).toContain("cora db push");
    });

    it("offers nothing the managed database refuses", () => {
        const examples = plain("managed");
        for (const command of REFUSED_ON_MANAGED) {
            expect(examples, `${command} is refused on the managed database`).not.toContain(command);
        }
    });

    it("leads with something that works there", () => {
        const first = plain("managed").split("\n").find(l => l.trim() && !l.trim().startsWith("#"))!;
        expect(first).toContain("cora schema generate");
    });

    it("names how to get a database those commands do work on", () => {
        // Declining without naming the alternative is how a reader concludes
        // their install is broken.
        const examples = plain("managed");
        expect(examples).toContain("cora dev --docker");
        expect(examples).toContain("DATABASE_URL");
    });

    it.each(["external", "docker", null] as const)("keeps the full workflow for %s", (kind) => {
        const examples = plain(kind);
        for (const command of FULL_WORKFLOW) expect(examples).toContain(command);
    });
});

/**
 * `db pull` and `db url` answer the same question about the same project.
 *
 * They did not. `prepareDatabaseEnv` returns `env: {}` for a plain external
 * database — the connection string is already in a place the child reads — so
 * `db pull`, which read only `prepared.env.DATABASE_URL ?? process.env
 * .DATABASE_URL`, answered `✗ No local database to pull into.` on the standard
 * configuration: `DATABASE_URL` in `.env` and nowhere else. `cora db url` on
 * the same project printed the URL. Exporting it in the shell made the pull
 * work, which is how a broken command comes to look like a user error.
 */
describe("databaseUrlOf", () => {
    const external = (url: string) => ({ kind: "external", url, source: "env-file" } as const);

    it("finds the URL that is only in .env", () => {
        expect(databaseUrlOf(
            { env: {}, database: external("postgres://u@h/app") },
            { DATABASE_URL: "postgres://u@h/app" }
        )).toBe("postgres://u@h/app");
    });

    it("prefers the prepared environment, which is where a branch URL lives", () => {
        expect(databaseUrlOf(
            { env: { DATABASE_URL: "postgres://u@h/rb_feature" }, database: external("postgres://u@h/app") },
            { DATABASE_URL: "postgres://u@h/app" }
        )).toBe("postgres://u@h/rb_feature");
    });

    it("does not invent a URL for the managed database", () => {
        // The managed variant carries no `url` at all: it is served by a daemon
        // the caller may not have started. `prepareDatabaseEnv` puts the real
        // one in `env` when it does start it.
        expect(databaseUrlOf({ env: {}, database: { kind: "managed", source: "managed" } }, {}))
            .toBeUndefined();
    });

    it("still answers for a project that configured nothing anywhere", () => {
        expect(databaseUrlOf({ env: {}, database: external("") }, {})).toBeUndefined();
    });
});
