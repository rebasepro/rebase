/**
 * The Atlas scratch database: what happens when it cannot be made, and what
 * happens to it afterwards.
 *
 * Atlas plans every change in a throwaway copy of the schema, which this
 * creates as `<db>_dev_diff` beside the real database. Two things were wrong:
 *
 *  - **The cause was thrown away.** An empty catch, commented "Ignore, let
 *    Atlas handle connection failures". Atlas's version of handling it is
 *    `postgres: querying system variables: pq: database "app_dev_diff" does
 *    not exist (3D000)`, four frames downstream, and `CREATE DATABASE` is a
 *    privilege managed providers withhold — so this is the first thing a
 *    hosted user hits and the one they can act on least.
 *  - **It was never dropped.** One per target, forever, and the only notice was
 *    `cora db branch prune` reporting "3 Atlas scratch database(s) left over
 *    from db push".
 *
 * Now a failure is returned to the caller, which plans against a database
 * `cora` supplies or stops with the message tested here.
 */
import { createDevDatabase, describeDevDatabaseFailure, getDevDatabaseUrl } from "../src/cli-helpers";

const URL = "postgres://app:secret@db.example.com:5432/app";

/** A `pg` Client that fails to connect with the given error. */
function clientThatThrows(error: unknown) {
    return class {
        connect() { return Promise.reject(error); }
        query() { return Promise.reject(error); }
        end() { return Promise.resolve(); }
    };
}

function mockPg(error: unknown) {
    jest.doMock("pg", () => ({ Client: clientThatThrows(error) }), { virtual: false });
}

describe("getDevDatabaseUrl", () => {
    it("names the scratch database after the real one", () => {
        expect(getDevDatabaseUrl(URL)).toContain("/app_dev_diff");
    });
});

describe("describeDevDatabaseFailure", () => {
    const refused = Object.assign(new Error("permission denied to create database"), { code: "42501" });

    it("names the database, the cause, the role, and every way to supply one on 42501", () => {
        const text = describeDevDatabaseFailure(refused, "app_dev_diff", "app");

        expect(text).toContain("app_dev_diff");
        expect(text).toContain("permission denied to create database");
        expect(text).toContain("The role \"app\" may not create databases");
        expect(text).toContain("CORABASE_ATLAS_DEV_URL");
        expect(text).toContain("CREATE DATABASE \"app_dev_diff\" OWNER \"app\";");
        expect(text).toContain("ALTER ROLE \"app\" CREATEDB;");
    });

    it("says why cora could not start a throwaway database, when it was asked", () => {
        const text = describeDevDatabaseFailure(refused, "app_dev_diff", "app", "Cannot find package '@electric-sql/pglite'");

        expect(text).toContain("could not start a throwaway local one either: Cannot find package '@electric-sql/pglite'");
    });

    it("names the cause for any other failure too, and never Atlas's 3D000", () => {
        const text = describeDevDatabaseFailure(new Error("connect ECONNREFUSED 127.0.0.1:5432"), "app_dev_diff");

        expect(text).toContain("ECONNREFUSED");
        expect(text).toContain("CORABASE_ATLAS_DEV_URL");
        expect(text).not.toContain("3D000");
    });

    it("quotes a role name for SQL, and writes a placeholder when the URL names none", () => {
        expect(describeDevDatabaseFailure(refused, "app_dev_diff", "we\"ird")).toContain("ALTER ROLE \"we\"\"ird\" CREATEDB;");
        expect(describeDevDatabaseFailure(refused, "app_dev_diff")).toContain("ALTER ROLE \"<role>\" CREATEDB;");
    });

    it("does not print the connection string, which carries the password", () => {
        expect(describeDevDatabaseFailure(refused, "app_dev_diff", "app")).not.toContain("secret");
    });
});

describe("createDevDatabase", () => {
    beforeEach(() => {
        jest.resetModules();
    });

    afterEach(() => {
        jest.dontMock("pg");
    });

    it("returns a role without CREATEDB as a failure with its cause, instead of swallowing it", async () => {
        const refused = Object.assign(new Error("permission denied to create database"), { code: "42501" });
        mockPg(refused);
        const { createDevDatabase: subject } = await import("../src/cli-helpers");

        await expect(subject(URL, getDevDatabaseUrl(URL))).resolves.toEqual({ kind: "failed", error: refused });
    });

    it("never throws — the caller decides what a failure costs", async () => {
        mockPg(new Error("something nobody classified"));
        const { createDevDatabase: subject } = await import("../src/cli-helpers");

        await expect(subject(URL, getDevDatabaseUrl(URL))).resolves.toMatchObject({ kind: "failed" });
    });
});

describe("the exported surface", () => {
    it("still offers createDevDatabase to the CLI", () => {
        expect(typeof createDevDatabase).toBe("function");
    });
});
