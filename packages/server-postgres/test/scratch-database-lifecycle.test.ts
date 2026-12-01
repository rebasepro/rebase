/**
 * The Atlas scratch database is made only when Atlas needs it, and removed
 * after every db command that made it and succeeded.
 *
 * `<db>_dev_diff` is a full copy of the schema that `CREATE DATABASE` makes
 * beside the real one. Only a successful, applied `db push` dropped it:
 * `db push --dry-run` — described as "nothing was applied" — returned before
 * that line, `db generate` never reached one, and `db migrate` created it for
 * an Atlas call that never uses it. Each left a database on the server, which
 * on a provider that bills per database is a silent cost. Only an Atlas run
 * that failed against it keeps it: there it holds the state Atlas was planning
 * against. Every other way out drops it, including a crash and a destructive
 * push the user declined, because a scratch database left once is never
 * dropped again: the next push finds it there and takes it for one made by hand.
 */
import { buildAtlasArgs, takesDevUrl } from "../src/schema/atlas-argv";
import {
    atlasFailedBeforePlanning,
    CommandStopped,
    DevDatabaseUnavailable,
    ScratchDatabase,
    type ScratchCreation
} from "../src/cli-scratch-database";

const URL = "postgres://u:p@localhost:5432/app";
const DEV_URL = "postgres://u:p@localhost:5432/app_dev_diff";

function scratch(createsIt: boolean) {
    const create = jest.fn(async (): Promise<ScratchCreation> => ({ kind: createsIt ? "created" : "existed" }));
    const drop = jest.fn(async () => {});
    return { create, drop, database: new ScratchDatabase({ create, drop }) };
}

describe("the scratch database around a db command", () => {
    it("is dropped after a command that created it succeeds", async () => {
        const { database, drop } = scratch(true);

        await database.around(async () => {
            await database.ensure(URL, DEV_URL);
        });

        expect(drop).toHaveBeenCalledWith(URL, DEV_URL);
    });

    it("is dropped after a dry run, which returns early and applies nothing", async () => {
        const { database, drop } = scratch(true);
        const dryRun = async (): Promise<void> => {
            await database.ensure(URL, DEV_URL);
            return;
        };

        await database.around(dryRun);

        expect(drop).toHaveBeenCalledTimes(1);
    });

    it("is kept after an Atlas run against it fails, as the evidence", async () => {
        const { database, drop } = scratch(true);

        await expect(database.around(async () => {
            await database.ensure(URL, DEV_URL);
            database.keepAsEvidence();
            throw new Error("atlas exited 1");
        })).rejects.toThrow("atlas exited 1");

        expect(drop).not.toHaveBeenCalled();
    });

    // Atlas's first step on every connection is `querying system variables`.
    // Failing there — SSL refused, a login refused, a dropped socket — it
    // planned nothing, so the scratch database holds nothing to read; kept, it
    // stayed on the server for good, the next push taking it for one made by hand.
    it.each([
        "Error: postgres: querying system variables: pq: SSL is not enabled on the server",
        "Error: postgres: querying system variables: EOF",
        "Error: postgres: querying system variables: pq: password authentication failed for user \"rebase\" (28P01)",
        "Error: postgres: querying system variables: dial tcp 127.0.0.1:5432: connect: connection refused"
    ])("is dropped after an Atlas run that failed before planning: %s", async (stderr) => {
        const { database, drop } = scratch(true);

        await expect(database.around(async () => {
            await database.ensure(URL, DEV_URL);
            await database.afterAtlasFailure(stderr);
            throw new Error("atlas exited 1");
        })).rejects.toThrow("atlas exited 1");

        expect(drop).toHaveBeenCalledTimes(1);
        expect(atlasFailedBeforePlanning(stderr)).toBe(true);
    });

    it("is kept after an Atlas run that failed while planning", async () => {
        const { database, drop } = scratch(true);
        const stderr = "Error: schema.sql:1: pq: type \"nosuchtype\" does not exist at column 33 (42704)";

        await expect(database.around(async () => {
            await database.ensure(URL, DEV_URL);
            await database.afterAtlasFailure(stderr);
            throw new Error("atlas exited 1");
        })).rejects.toThrow("atlas exited 1");

        expect(drop).not.toHaveBeenCalled();
        expect(atlasFailedBeforePlanning(stderr)).toBe(false);
    });

    // The confirmation prompt crashed in the published driver, and the throw
    // skipped the drop: `rebase_dev_diff` stayed on the server for good.
    it("is dropped after a command that crashes, and the error still reaches the caller", async () => {
        const { database, drop } = scratch(true);

        await expect(database.around(async () => {
            await database.ensure(URL, DEV_URL);
            throw new TypeError("import___vite_browser_external.default.createInterface is not a function");
        })).rejects.toThrow(TypeError);

        expect(drop).toHaveBeenCalledWith(URL, DEV_URL);
    });

    it("is dropped when a destructive push is declined or cannot be confirmed", async () => {
        const { database, drop } = scratch(true);

        const stopped = database.around(async () => {
            await database.ensure(URL, DEV_URL);
            throw new CommandStopped("The destructive push was declined.");
        });

        await expect(stopped).rejects.toBeInstanceOf(CommandStopped);
        expect(drop).toHaveBeenCalledTimes(1);
    });

    it("is dropped once, however many times it is released", async () => {
        const { database, drop } = scratch(true);

        await database.around(async () => {
            await database.ensure(URL, DEV_URL);
            await database.release();
        });

        expect(drop).toHaveBeenCalledTimes(1);
    });

    it("is left alone when it was already there — somebody made it by hand", async () => {
        const { database, drop } = scratch(false);

        await database.around(async () => {
            await database.ensure(URL, DEV_URL);
        });

        expect(drop).not.toHaveBeenCalled();
    });

    it("is created once however many Atlas calls need it", async () => {
        const { database, create, drop } = scratch(true);

        await database.around(async () => {
            await database.ensure(URL, DEV_URL);
            await database.ensure(URL, DEV_URL);
        });

        expect(create).toHaveBeenCalledTimes(2);
        expect(drop).toHaveBeenCalledTimes(1);
    });
});

describe("which Atlas calls need the scratch database", () => {
    const invocations: [string, string[]][] = [
        ["schema", ["apply", "--to", "file://drizzle/schema.sql", "--dry-run"]],
        ["schema", ["apply", "--to", "file://drizzle/schema.sql", "--auto-approve"]],
        ["migrate", ["diff", "migration", "--dir", "file://drizzle/migrations", "--to", "file://drizzle/schema.sql"]],
        ["migrate", ["apply", "--dir", "file://drizzle/migrations"]],
        ["migrate", ["hash", "--dir", "file://drizzle/migrations"]],
        ["migrate", ["status", "--dir", "file://drizzle/migrations"]],
        ["schema", ["inspect"]]
    ];

    it.each(invocations)("%s %j agrees with the argv it is given", (domain, args) => {
        const argv = buildAtlasArgs({ domain, args, url: URL, devUrl: DEV_URL });
        expect(takesDevUrl(domain, args)).toBe(argv.includes("--dev-url"));
    });

    it("is not needed by `migrate apply`, which `db migrate` runs", () => {
        expect(takesDevUrl("migrate", ["apply", "--dir", "file://drizzle/migrations"])).toBe(false);
    });
});

/**
 * A role that owns its database and may not create another — a Corabase Cloud
 * tenant — cannot make the scratch database. The command plans against the
 * empty database `cora` supplies instead, or stops on the cause.
 */
describe("the scratch database when it cannot be created", () => {
    const refused = Object.assign(new Error("permission denied to create database"), { code: "42501" });
    const SUPPLIED = "postgres://postgres:postgres@127.0.0.1:61234/postgres";

    function refusing(fallback?: () => Promise<string | undefined>) {
        const create = jest.fn(async (): Promise<ScratchCreation> => ({ kind: "failed", error: refused }));
        const drop = jest.fn(async () => {});
        const offered = fallback ? jest.fn(fallback) : undefined;
        return { create, drop, offered, database: new ScratchDatabase({ create, drop, fallback: offered }) };
    }

    it("plans against the database the fallback supplies, and asks for it once per command", async () => {
        const { database, create, drop, offered } = refusing(async () => SUPPLIED);

        await database.around(async () => {
            expect(await database.ensure(URL, DEV_URL)).toBe(SUPPLIED);
            expect(await database.ensure(URL, DEV_URL)).toBe(SUPPLIED);
        });

        expect(offered).toHaveBeenCalledTimes(1);
        expect(offered).toHaveBeenCalledWith(refused, DEV_URL);
        expect(create).toHaveBeenCalledTimes(1);
        // Not ours: the CLI that started it stops it.
        expect(drop).not.toHaveBeenCalled();
    });

    it("stops on the cause when nothing is offered", async () => {
        const { database } = refusing(async () => undefined);

        const stopped = database.ensure(URL, DEV_URL);

        await expect(stopped).rejects.toBeInstanceOf(DevDatabaseUnavailable);
        await expect(stopped).rejects.toMatchObject({ cause: refused, devDatabaseUrl: DEV_URL, fallbackError: undefined });
    });

    it("stops on the cause, and says why, when the fallback could not start one", async () => {
        const { database } = refusing(async () => { throw new Error("Cannot find package '@electric-sql/pglite'"); });

        await expect(database.ensure(URL, DEV_URL)).rejects.toMatchObject({
            cause: refused,
            fallbackError: "Cannot find package '@electric-sql/pglite'"
        });
    });

    it("stops on the cause with no fallback at all", async () => {
        const { database } = refusing();

        await expect(database.ensure(URL, DEV_URL)).rejects.toBeInstanceOf(DevDatabaseUnavailable);
    });
});
