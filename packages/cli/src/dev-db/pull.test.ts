/**
 * `cora db pull` — the parts that decide what gets copied and what gets
 * redacted.
 *
 * The anonymizer is opt-in, which makes its correctness *more* important rather
 * than less: someone who types `--anonymize` has decided the copy is sensitive,
 * and a pass that silently skipped the email column would leave them believing
 * something untrue about the data on their laptop. So these tests are about
 * what it catches, what it deliberately does not, and — the one that would
 * actually break a pull — that it never generates a statement Postgres will
 * reject.
 */

import { describe, expect, it } from "vitest";

import {
    anonymizableColumns,
    anonymizeStatements,
    attverNotice,
    clearStatements,
    describeDumpFailure,
    describeRestoreFailure,
    describeTarget,
    dumpArgs,
    dumpEnv,
    encodingRefusal,
    provisionableSchemas,
    replacementFor,
    restoreArgs,
    restoreEnv,
    restoreOutcome,
    schemasToClear,
    shouldAnonymize,
    sourceProblem,
    type ColumnRef
} from "./pull";

function column(overrides: Partial<ColumnRef> & { column: string }): ColumnRef {
    return { schema: "public", table: "users", dataType: "text", ...overrides };
}

describe("shouldAnonymize", () => {
    it.each([
        "email",
        "user_email",
        "email_address",
        "billing_email",
        "phone",
        "mobile",
        "first_name",
        "last_name",
        "full_name",
        "address",
        "postcode",
        "ssn",
        "passport",
        "password_hash",
        "api_key",
        "refresh_token",
        "ip_address",
        "user_agent"
    ])("redacts %s", (name) => {
        expect(shouldAnonymize(name)).toBe(true);
    });

    it.each(["id", "created_at", "title", "quantity", "status", "notes", "description", "slug"])(
        "leaves %s alone",
        (name) => {
            expect(shouldAnonymize(name)).toBe(false);
        }
    );

    it.each(["display_name", "first_name", "last_name", "full_name", "family_name", "middle_name"])(
        "redacts %s, a person's name wherever it is",
        (name) => {
            // `corabase.users.display_name` is the one place every user's name is
            // guaranteed to be, and `--anonymize` kept it: `Alice Real`.
            expect(shouldAnonymize(name, "users")).toBe(true);
            expect(shouldAnonymize(name, "orders")).toBe(true);
        }
    );

    it("redacts a bare `name` on a table of people, and nowhere else", () => {
        // A tag, a product or a category has a `name` too, and it is not
        // personal data; overwriting it would ruin the copy for nothing.
        for (const table of ["users", "profiles", "people", "customers", "members", "contacts", "employees", "authors"]) {
            expect(shouldAnonymize("name", table)).toBe(true);
        }
        for (const table of ["tags", "products", "categories", "posts"]) {
            expect(shouldAnonymize("name", table)).toBe(false);
        }
        expect(shouldAnonymize("name")).toBe(false);
    });

    it("does not pretend to find personal data in free text", () => {
        // The honest limit of a name-based pass, stated here so nobody reads
        // `--anonymize` as a guarantee. A `notes` column can hold anything.
        expect(shouldAnonymize("notes")).toBe(false);
        expect(shouldAnonymize("comment")).toBe(false);
    });
});

describe("anonymizableColumns", () => {
    // The blog scaffold's `authors` is a table of people (`name`, `email`,
    // `picture`), and `--anonymize` replaced the addresses and copied every
    // name as it was: `Ann Author`, `Ben Writer`, `Cara Pen`.
    it("redacts a bare `name` on a table that also holds an email address", () => {
        const columns = [
            column({ table: "speakers", column: "name" }),
            column({ table: "speakers", column: "contact_email" }),
            column({ table: "tags", column: "name" }),
            column({ table: "tags", column: "slug" })
        ];

        expect(anonymizableColumns(columns).map((c) => `${c.table}.${c.column}`))
            .toEqual(["speakers.name", "speakers.contact_email"]);
    });

    it("judges each table by its own columns, in each schema", () => {
        const columns = [
            column({ schema: "public", table: "speakers", column: "name" }),
            column({ schema: "archive", table: "speakers", column: "name" }),
            column({ schema: "archive", table: "speakers", column: "email" })
        ];

        expect(anonymizableColumns(columns).map((c) => `${c.schema}.${c.table}.${c.column}`))
            .toEqual(["archive.speakers.name", "archive.speakers.email"]);
    });

    it("does not count an email-named column that holds no address", () => {
        const columns = [
            column({ table: "campaigns", column: "name" }),
            column({ table: "campaigns", column: "email_count", dataType: "integer" })
        ];

        expect(anonymizableColumns(columns)).toEqual([]);
    });

    it("skips a matching name whose type cannot hold the replacement", () => {
        // The failure this prevents: `UPDATE … SET user_id = 'Redacted'` on an
        // integer column, which errors and takes the whole pass down with it.
        const columns = [
            column({ column: "email", dataType: "text" }),
            column({ column: "email_verified_count", dataType: "integer" }),
            column({ column: "phone", dataType: "character varying" })
        ];

        expect(anonymizableColumns(columns).map((c) => c.column)).toEqual(["email", "phone"]);
    });

    it("accepts every textual type Postgres spells differently", () => {
        for (const dataType of ["text", "character varying", "varchar", "character", "char", "citext"]) {
            expect(anonymizableColumns([column({ column: "email", dataType })])).toHaveLength(1);
        }
    });
});

describe("anonymizeStatements", () => {
    it("rewrites the blog scaffold's authors, name and email both", () => {
        const statements = anonymizeStatements([
            column({ table: "authors", column: "name" }),
            column({ table: "authors", column: "email", unique: true }),
            column({ table: "authors", column: "picture" })
        ]);

        expect(statements).toHaveLength(1);
        expect(statements[0]).toContain('"name" = CASE WHEN "name" IS NULL THEN NULL ELSE \'Redacted\' END');
        expect(statements[0]).toContain('"email" = CASE WHEN "email" IS NULL THEN NULL ELSE concat(\'user-\'');
    });

    it("writes one UPDATE per table, with every matching column in it", () => {
        const statements = anonymizeStatements([
            column({ table: "users", column: "email" }),
            column({ table: "users", column: "last_name" }),
            column({ table: "orders", column: "phone" })
        ]);

        expect(statements).toEqual([
            'UPDATE "public"."orders" SET "phone" = CASE WHEN "phone" IS NULL THEN NULL ELSE \'+10000000000\' END;',
            'UPDATE "public"."users" SET "email" = CASE WHEN "email" IS NULL THEN NULL ELSE '
                + 'concat(\'user-\', left(replace(gen_random_uuid()::text, \'-\', \'\'), 32), \'@example.invalid\') END, '
                + '"last_name" = CASE WHEN "last_name" IS NULL THEN NULL ELSE \'Redacted\' END;'
        ]);
    });

    it("quotes identifiers, so a table called `order` or `user` still works", () => {
        // Both are reserved words. Unquoted, the UPDATE is a syntax error.
        const [statement] = anonymizeStatements([column({ table: "user", column: "email" })]);

        expect(statement).toContain('"public"."user"');
    });

    it("is deterministic, so two runs produce the same script", () => {
        const columns = [
            column({ table: "b", column: "phone" }),
            column({ table: "a", column: "email" }),
            column({ table: "a", column: "address" })
        ];

        expect(anonymizeStatements(columns)).toEqual(anonymizeStatements([...columns].reverse()));
    });

    it("rewrites the users table's names, and leaves a tag's name alone", () => {
        const statements = anonymizeStatements([
            column({ schema: "corabase", table: "users", column: "display_name" }),
            column({ schema: "corabase", table: "users", column: "name" }),
            column({ table: "tags", column: "name" })
        ]);

        expect(statements).toEqual([
            'UPDATE "corabase"."users" SET "display_name" = CASE WHEN "display_name" IS NULL THEN NULL ELSE \'Redacted\' END, '
                + '"name" = CASE WHEN "name" IS NULL THEN NULL ELSE \'Redacted\' END;'
        ]);
    });

    it("produces nothing when no column matches", () => {
        expect(anonymizeStatements([column({ column: "title" }), column({ column: "quantity" })])).toEqual([]);
    });

    it("keeps emails unique, because a UNIQUE index would otherwise reject the pass", () => {
        // Every row getting the same address is the obvious implementation and
        // it fails on the first table with a unique email constraint — which is
        // most of them. Not from `id` either: a table without one failed outright.
        expect(replacementFor(column({ column: "email" }))).toContain("gen_random_uuid()");
        expect(replacementFor(column({ column: "email" }))).not.toContain("id::text");
    });

    it("gives a unique column a value per row, whatever the pattern", () => {
        // The reported failure: every `token_hash` became `'REDACTED'`, and
        // `UNIQUE(token_hash)` refused the second refresh token.
        expect(replacementFor(column({ column: "token_hash", unique: false }))).toContain("'REDACTED'");
        expect(replacementFor(column({ column: "token_hash", unique: true }))).toContain("gen_random_uuid()");
        expect(replacementFor(column({ column: "phone", unique: true }))).toContain("gen_random_uuid()");
    });

    it("fits the replacement to the column's length", () => {
        // `zip char(5)` refused `'Redacted'`, and a refused statement fails the pass.
        expect(replacementFor(column({ column: "zip", maxLength: 5 }))).toContain("'Redac'");
        // Short and unique: the prefix goes first, the address shape stays.
        const tight = replacementFor(column({ column: "billing_email", maxLength: 30, unique: true }));
        expect(tight).toContain("left(replace(gen_random_uuid()::text, '-', ''), 14)");
        expect(tight).toContain("'@example.invalid'");
        expect(tight).not.toContain("'user-'");
        // Too short for any shape: random hex, cut to the column.
        expect(replacementFor(column({ column: "token", maxLength: 8, unique: true })))
            .toContain("concat('', left(replace(gen_random_uuid()::text, '-', ''), 8), '')");
    });

    it("keeps a NULL a NULL", () => {
        expect(replacementFor(column({ column: "phone" }))).toMatch(/^CASE WHEN "phone" IS NULL THEN NULL ELSE /);
    });

    it("quotes an identifier that has a double quote in it", () => {
        const [statement] = anonymizeStatements([column({ schema: "s", table: 'we"ird', column: "email" })]);
        expect(statement).toContain('UPDATE "s"."we""ird" SET');
    });
});

describe("describeTarget", () => {
    it("names the host and database", () => {
        expect(describeTarget("postgresql://u:pw@db.example.com:5432/app")).toBe("db.example.com:5432/app");
    });

    it("never echoes the password", () => {
        // This line gets pasted into issues.
        const described = describeTarget("postgresql://admin:sup3rs3cret@db.example.com:5432/app");

        expect(described).not.toContain("sup3rs3cret");
        expect(described).not.toContain("admin");
    });

    it("says so rather than echoing a string it could not parse", () => {
        expect(describeTarget("not a url")).toBe("(unparseable connection string)");
    });

    it("names the host and database of libpq's keyword=value form, and nothing else", () => {
        expect(describeTarget("host=db.example.com port=6432 dbname=app user=u password='s3 cr\\'et'")).toBe("db.example.com:6432/app");
        expect(describeTarget("dbname=app")).toBe("(local socket)/app");
    });
});

describe("sourceProblem", () => {
    it.each([
        "postgresql://u:pw@db.example.com:5432/app?sslmode=require",
        "postgres://db/app",
        "host=db.example.com dbname=app",
        "host = db  dbname=app password='with space'"
    ])("accepts %s", (source) => {
        expect(sourceProblem(source)).toBeNull();
    });

    it.each([
        ["garbage", /neither a postgres:\/\/ URL nor libpq keyword=value pairs/],
        ["prod.example.com/app", /neither/],
        ["https://db.example.com/app", /an https:\/\/ URL|a https:\/\/ URL/],
        ["postgres://u:pw@[db/app", /not a valid one/]
    ])("refuses %s", (source, why) => {
        expect(sourceProblem(source)).toMatch(why);
    });
});

describe("pg_dump and pg_restore arguments", () => {
    const plan = {
        source: "postgresql://u:pw@prod/app",
        target: "postgresql://postgres@127.0.0.1:5555/postgres",
        anonymize: false,
        schemas: []
    };

    it("drops ownership and privileges from the dump", () => {
        // Production roles do not exist locally; without these every
        // `ALTER … OWNER TO` fails and buries the real output.
        const args = dumpArgs(plan);

        expect(args).toContain("--no-owner");
        expect(args).toContain("--no-acl");
        expect(args).toContain("--no-privileges");
        expect(args).toContain("--format=custom");
    });

    it("writes the rows as INSERTs for the managed database, and as COPY for Postgres", () => {
        // PGlite's socket server cannot receive COPY data: the restore failed
        // at the first table and the daemon stopped answering anyone.
        expect(dumpArgs({ ...plan, targetEngine: "pglite" })).toContain("--rows-per-insert=100");
        expect(dumpArgs({ ...plan, targetEngine: "postgres" }).join(" ")).not.toMatch(/--inserts|--rows-per-insert/);
        expect(dumpArgs(plan).join(" ")).not.toMatch(/--inserts|--rows-per-insert/);
    });

    it("passes each requested schema through", () => {
        const args = dumpArgs({ ...plan, schemas: ["public", "billing"] });

        expect(args.join(" ")).toContain("--schema public");
        expect(args.join(" ")).toContain("--schema billing");
    });

    it("restores over whatever is already there", () => {
        // A pull replaces. Without --clean --if-exists the restore fails on
        // every table that already exists, which is all of them.
        const args = restoreArgs(plan, "/tmp/dump.pgcustom");

        expect(args).toContain("--clean");
        expect(args).toContain("--if-exists");
        expect(args[args.length - 1]).toBe("/tmp/dump.pgcustom");
    });

    it("keeps passwords off both command lines, and hands each tool its own", () => {
        // A command line is readable in every process listing, and execa's
        // error repeats it. Each tool gets the password of the URL it opens.
        const withPasswords = { ...plan, target: "postgresql://postgres:localpw@127.0.0.1:5555/postgres?sslmode=disable" };
        const dump = dumpArgs(withPasswords).join(" ");
        const restore = restoreArgs(withPasswords, "/tmp/dump").join(" ");

        expect(dump).not.toContain("pw@");
        expect(restore).not.toContain("localpw");
        expect(dump).toContain("postgresql://u@prod/app");
        expect(restore).toContain("sslmode=disable");
        expect(dumpEnv(withPasswords)).toEqual({ PGPASSWORD: "pw" });
        expect(restoreEnv(withPasswords)).toEqual({ PGPASSWORD: "localpw" });
        expect(dumpEnv({ ...plan, source: "postgresql://u@prod/app" })).toEqual({});
        expect(restoreEnv({ ...plan, target: "postgresql://u@h/db?password=p%40ss" })).toEqual({ PGPASSWORD: "p@ss" });
    });

    it("never names a remote database as the restore target", () => {
        // There is deliberately no flag that makes this push: a tool that can
        // copy both ways eventually copies the wrong way.
        const args = restoreArgs(plan, "/tmp/dump");
        const target = args[args.indexOf("--dbname") + 1];

        expect(target).toBe(plan.target);
        expect(target).toContain("127.0.0.1");
    });
});

/**
 * What a finished `pg_restore` says about the copy.
 *
 * Its failure used to be swallowed whole — `.catch(() => "(pg_restore reported
 * non-fatal diagnostics)")` — and followed by "✓ Local database now holds a
 * copy". The local database had already been emptied by `--clean`, so a
 * restore that stopped half-way, or never started, ended on a green tick over
 * a partial or empty database.
 */
describe("attverNotice", () => {
    it("says once that pg_attver was taken out, why it was there and what fixes that", () => {
        const notice = attverNotice({ entries: 3, skipped: null, serverVersion: "18.7", dumpVersion: "18.4" });

        expect(notice).toBe("Your pg_dump (18.4) is older than the server it dumped from (18.7): its dump carried pg_attver "
            + "column options this database would refuse, so they were taken out of 3 table(s) before restoring. "
            + "Upgrading the PostgreSQL client tools to at least 18.7 is the supported fix.");
    });

    it("says nothing when there was nothing to take out", () => {
        expect(attverNotice({ entries: 0, skipped: null, serverVersion: "18.7", dumpVersion: "18.7" })).toBeNull();
    });
});

describe("restoreOutcome", () => {
    it("calls a clean exit complete", () => {
        expect(restoreOutcome({ exitCode: 0, stderr: "" })).toEqual({ started: true, failure: null, advice: null });
    });

    it("does not send anyone to pull again for errors a second pull repeats", () => {
        // The restore runs into an emptied database, so what it could not
        // create it will not create next time either: an extension, a feature
        // this server lacks. "Pull again" sent the tester round in a loop.
        const outcome = restoreOutcome({
            exitCode: 1,
            stderr: "pg_restore: error: could not execute query: ERROR:  extension \"postgis\" is not available\n"
                + "pg_restore: warning: errors ignored on restore: 12\n"
        });

        expect(outcome.advice).toMatch(/repeat/i);
        expect(outcome.advice).toMatch(/extension/);
        expect(outcome.advice).not.toMatch(/^.*pull again\.?$/i);
    });

    it("on the managed database, sends a missing extension to Postgres in Docker", () => {
        // An extension cannot be installed into PGlite, so "install it here"
        // was advice nobody could follow.
        const run = { exitCode: 1, stderr: "pg_restore: warning: errors ignored on restore: 1\n" };

        const managed = restoreOutcome(run, "pglite").advice ?? "";
        expect(managed).toContain("cora db pull --docker");
        expect(managed).toContain("pg_trgm, unaccent, vector");
        expect(managed).not.toContain("Install it here");
        expect(restoreOutcome(run).advice).toContain("Install it here");
    });

    it("says to pull again only when that is what finishes the job", () => {
        expect(restoreOutcome({ exitCode: undefined, signal: "SIGINT", stderr: "" }).advice).toMatch(/pull again/i);
    });

    it("counts the objects pg_restore skipped, from its own summary line", () => {
        const outcome = restoreOutcome({
            exitCode: 1,
            stderr: "pg_restore: error: could not execute query: ERROR:  extension \"postgis\" is not available\n"
                + "pg_restore: warning: errors ignored on restore: 12\n"
        });

        expect(outcome.started).toBe(true);
        expect(outcome.failure).toMatch(/12 object\(s\)/);
    });

    it("still fails an exit it has no summary for", () => {
        expect(restoreOutcome({ exitCode: 2, stderr: "" }).failure).toMatch(/exited with code 2/);
    });

    it("fails a restore that was killed part-way", () => {
        const outcome = restoreOutcome({ exitCode: undefined, signal: "SIGKILL", stderr: "" });

        expect(outcome.started).toBe(true);
        expect(outcome.failure).toMatch(/SIGKILL/);
    });

    it("names an old pg_dump as the cause when the target refuses pg_attver, and how to fix it", () => {
        // The dump could not be edited (here, a format this Corabase does not
        // read), so the target met the key and dropped the table. "An
        // extension" sent people looking for the wrong thing.
        const outcome = restoreOutcome(
            {
                exitCode: 1,
                stderr: "pg_restore: error: could not execute query: ERROR:  unrecognized parameter \"pg_attver\"\n"
                    + "pg_restore: warning: errors ignored on restore: 1\n"
            },
            "postgres",
            { entries: 0, skipped: "its archive format is version 1.17.0, which this version of Corabase does not read", serverVersion: "18.7", dumpVersion: "18.4" }
        );

        expect(outcome.advice).toContain("Your pg_dump (18.4) is older than the server it dumped from (18.7)");
        expect(outcome.advice).toContain("archive format is version 1.17.0");
        expect(outcome.advice).toContain("Upgrade the PostgreSQL client tools to at least 18.7");
        expect(outcome.advice).not.toMatch(/extension/);
    });

    it("fails, and says nothing arrived, when pg_restore never started", () => {
        const outcome = restoreOutcome({ exitCode: undefined, code: "ENOENT", stderr: "" });

        expect(outcome.started).toBe(false);
        expect(outcome.failure).toMatch(/ENOENT/);
    });
});

/**
 * A pg_dump from PostgreSQL 17 or newer writes `SET transaction_timeout = 0;`
 * at the top of every dump. A target older than 17 has no such parameter, so
 * pg_restore counts that one statement as an error and exits 1 — and the pull
 * reported a failure although every table and row had arrived.
 *
 * The stderr below is pg_restore 18.4's, word for word, restoring a dump of a
 * PostgreSQL 18.7 database into postgres:15-alpine (15.19).
 */
describe("restoreOutcome on a target older than PostgreSQL 17", () => {
    const TRANSACTION_TIMEOUT_REFUSED = "pg_restore: error: could not execute query: ERROR:  unrecognized configuration parameter \"transaction_timeout\"\n"
        + "Command was: SET transaction_timeout = 0;\n";
    const RELATION_MISSING = "pg_restore: error: could not execute query: ERROR:  relation \"public.posts\" does not exist\n"
        + "Command was: ALTER TABLE ONLY public.posts\n"
        + "    ADD CONSTRAINT posts_pkey PRIMARY KEY (id);\n"
        + "\n"
        + "\n";
    const ignored = (count: number) => `pg_restore: warning: errors ignored on restore: ${count}\n`;

    it("calls the copy complete when the dump's SET transaction_timeout was the only error, and says so in one line", () => {
        const outcome = restoreOutcome({ exitCode: 1, stderr: TRANSACTION_TIMEOUT_REFUSED + ignored(1) }, "postgres", null, 15);

        expect(outcome).toEqual({ started: true, failure: null, advice: null, notice: expect.any(String) });
        expect(outcome.notice).toContain("PostgreSQL 15");
        expect(outcome.notice).toContain("SET transaction_timeout");
        expect(outcome.notice).toMatch(/complete/);
        expect(outcome.notice).not.toContain("\n");
    });

    it("still fails when another error came with it", () => {
        const outcome = restoreOutcome(
            { exitCode: 1, stderr: TRANSACTION_TIMEOUT_REFUSED + RELATION_MISSING + ignored(2) },
            "postgres",
            null,
            15
        );

        expect(outcome.failure).toMatch(/could not restore 2 object\(s\)/);
        expect(outcome.notice).toBeUndefined();
    });

    it("still fails when the summary counts more errors than it can see", () => {
        // An error it cannot read is not one it may call harmless.
        const outcome = restoreOutcome({ exitCode: 1, stderr: TRANSACTION_TIMEOUT_REFUSED + ignored(3) }, "postgres", null, 15);

        expect(outcome.failure).toMatch(/could not restore 3 object\(s\)/);
    });

    it("leaves a target on PostgreSQL 17 or newer exactly as before", () => {
        // There the parameter exists, so a refusal of it is not the known one.
        for (const major of [17, 18]) {
            const run = { exitCode: 1, stderr: TRANSACTION_TIMEOUT_REFUSED + ignored(1) };
            expect(restoreOutcome(run, "postgres", null, major)).toEqual(restoreOutcome(run));
            expect(restoreOutcome(run, "postgres", null, major).failure).toMatch(/could not restore 1 object\(s\)/);
        }
    });

    it("leaves a target whose version it could not read exactly as before", () => {
        const run = { exitCode: 1, stderr: TRANSACTION_TIMEOUT_REFUSED + ignored(1) };

        expect(restoreOutcome(run, "postgres", null, null)).toEqual(restoreOutcome(run));
        expect(restoreOutcome(run).failure).toMatch(/could not restore 1 object\(s\)/);
    });
});

/**
 * A pull from a LATIN1 database into the managed one emptied it and then
 * restored nothing: pg_restore's first statement, `SET client_encoding =
 * 'LATIN1'`, left the PGlite daemon answering nobody, and every statement
 * after it failed on "no connection to the server". So a dump the managed
 * database cannot take is refused before anything is emptied.
 */
describe("encodingRefusal", () => {
    it("refuses a dump that is not UTF8 on the managed database, before anything is emptied", () => {
        const refused = encodingRefusal("pglite", "LATIN1");

        expect(refused).toMatchObject({ cleared: false, started: false });
        expect(refused?.failure).toContain("LATIN1");
        expect(describeRestoreFailure(refused ?? { cleared: true, started: true, failure: null, advice: null }, "prod/app").join("\n"))
            .toContain("the local database is as it was");
    });

    it("names the ways to pull it that exist: Postgres in Docker, or the Postgres DATABASE_URL names", () => {
        const advice = encodingRefusal("pglite", "LATIN1")?.advice ?? "";

        expect(advice).toContain("cora db pull --docker");
        expect(advice).toContain("DATABASE_URL");
        expect(advice).not.toContain("--to");
    });

    it("refuses every encoding but UTF8 on the managed database, SQL_ASCII included", () => {
        for (const encoding of ["SQL_ASCII", "WIN1252", "EUC_JP", "LATIN9", "SJIS"]) {
            expect(encodingRefusal("pglite", encoding)?.failure).toContain(encoding);
        }
    });

    it("takes a UTF8 dump on the managed database, however the name is spelt", () => {
        for (const encoding of ["UTF8", "utf8", "UTF-8"]) expect(encodingRefusal("pglite", encoding)).toBeNull();
    });

    it("leaves a dump in any encoding to a Postgres target, which converts it itself", () => {
        for (const encoding of ["LATIN1", "SQL_ASCII", "WIN1252", "UTF8"]) expect(encodingRefusal("postgres", encoding)).toBeNull();
    });

    it("does not refuse a dump whose encoding could not be read", () => {
        // Not a custom-format archive this Corabase reads: pg_restore says what
        // it makes of it, as before.
        expect(encodingRefusal("pglite", null)).toBeNull();
    });
});

/**
 * A pull replaces the local database's contents, and `pg_restore --clean` alone
 * does not: it drops what the dump holds, one object at a time and without
 * CASCADE, so anything local the source lacks blocks it. `cora db migrate`'s
 * `corabase.atlas_schema_revisions` made `DROP SCHEMA IF EXISTS cora` fail on
 * every pull from a database that had never run it — a false "incomplete copy",
 * exit 1, and "pull again", which failed the same way.
 */
describe("schemasToClear", () => {
    const present = [{ schema: "public" }, { schema: "cora" }, { schema: "scratch" }, { schema: "pg_toast" }, { schema: "information_schema" }];

    it("clears every schema of the local database for a whole-database pull", () => {
        expect(schemasToClear(present, [])).toEqual(["cora", "public", "scratch"]);
    });

    it("clears only the schemas a --schema pull copies", () => {
        expect(schemasToClear(present, ["public", "billing"])).toEqual(["public"]);
    });
});

describe("clearStatements", () => {
    it("drops each schema with what is in it, quoted", () => {
        expect(clearStatements(["cora", "odd\"name"])).toEqual([
            'DROP SCHEMA IF EXISTS "cora" CASCADE',
            'DROP SCHEMA IF EXISTS "odd""name" CASCADE'
        ]);
    });

    it("puts back an empty public schema, which a dump does not create", () => {
        // pg_dump leaves out the CREATE for a default `public`, and every table
        // in it would then have nowhere to go.
        expect(clearStatements(["public"])).toEqual([
            'DROP SCHEMA IF EXISTS "public" CASCADE',
            "CREATE SCHEMA public",
            "GRANT USAGE ON SCHEMA public TO PUBLIC"
        ]);
    });
});

describe("describeRestoreFailure", () => {
    const source = "prod.example.com:5432/app";

    it("says the copy is incomplete when something arrived", () => {
        const lines = describeRestoreFailure({ cleared: true, started: true, failure: "pg_restore could not restore 2 object(s).", advice: "Fix it." }, source);

        expect(lines[0]).toBe("pg_restore could not restore 2 object(s).");
        expect(lines.join("\n")).toContain(`incomplete copy of ${source}`);
        expect(lines[lines.length - 1]).toBe("Fix it.");
    });

    it("says the database was left as it was when emptying it failed", () => {
        const lines = describeRestoreFailure({ cleared: false, started: false, failure: "x", advice: "y" }, source);

        expect(lines.join("\n")).toContain("as it was");
        expect(lines.join("\n")).not.toContain("incomplete copy");
    });

    it("says it was emptied when nothing arrived after that", () => {
        expect(describeRestoreFailure({ cleared: true, started: false, failure: "x", advice: "y" }, source).join("\n"))
            .toContain("emptied");
    });
});

describe("provisionableSchemas", () => {
    /**
     * The grant repair that runs after a restore. `pg_dump --no-privileges`
     * strips every GRANT, so a pulled database arrives with its policies and no
     * privileges — measured at 68 policies / 0 grants against a source with 60,
     * and a read as `cora_user` failing with `permission denied for table
     * leads`. These fix which schemas that repair covers.
     */
    it("keeps the schemas a Corabase project actually uses", () => {
        expect(provisionableSchemas([{ schema: "public" }, { schema: "cora" }, { schema: "corabase" }]))
            .toEqual(["cora", "corabase", "public"]);
    });

    it("keeps a schema the source has and this project never declared", () => {
        // Boot grants on its `managedSchemas`; a restore only knows what
        // arrived, and a pulled database may carry more than the collections do.
        expect(provisionableSchemas([{ schema: "public" }, { schema: "analytics" }]))
            .toContain("analytics");
    });

    it("drops the catalogs, which are never ours to grant on", () => {
        const schemas = provisionableSchemas([
            { schema: "public" },
            { schema: "pg_catalog" },
            { schema: "information_schema" },
            { schema: "pg_toast" },
            { schema: "pg_temp_1" }
        ]);

        expect(schemas).toEqual(["public"]);
    });

    it("does not mistake a schema that merely starts like a table prefix", () => {
        // `pgboss` is a real schema name in the wild; only `pg_*` is reserved.
        expect(provisionableSchemas([{ schema: "pgboss" }])).toEqual(["pgboss"]);
    });

    it("de-duplicates and sorts, so the reported count is the real one", () => {
        expect(provisionableSchemas([{ schema: "cora" }, { schema: "public" }, { schema: "cora" }]))
            .toEqual(["cora", "public"]);
    });

    it("survives a database with nothing but catalogs", () => {
        expect(provisionableSchemas([{ schema: "pg_catalog" }])).toEqual([]);
    });
});

/**
 * Why `pg_dump` could not read the source. It printed its own error and then
 * the CLI's `✗ Command failed with exit code 1: pg_dump …`, where every other
 * database command prints a banner naming the server it could not reach.
 */
describe("describeDumpFailure", () => {
    const source = "postgresql://app:s3cret@db.example.com:6543/app";

    it("names the server it could not reach, in the banner, and says nothing was changed", () => {
        const text = describeDumpFailure(source, {
            exitCode: 1,
            stderr: "pg_dump: error: connection to server at \"db.example.com\" (10.0.0.5), port 6543 failed: Connection refused\n"
                + "\tIs the server running on that host and accepting TCP/IP connections?\n"
        }).join("\n");

        expect(text).toContain("Cannot connect to PostgreSQL at db.example.com:6543");
        expect(text).toContain("pg_dump said: connection to server at");
        expect(text).toContain("--from");
        expect(text).toContain("Nothing was changed");
        expect(text).not.toContain("s3cret");
        expect(text).not.toContain("Command failed");
    });

    it("calls a host name that does not resolve unreachable too", () => {
        const text = describeDumpFailure(source, {
            exitCode: 1,
            stderr: "pg_dump: error: could not translate host name \"db.example.com\" to address: nodename nor servname provided, or not known\n"
        }).join("\n");

        expect(text).toContain("Cannot connect to PostgreSQL at db.example.com:6543");
    });

    it("says the credentials were refused, naming the user and not the password", () => {
        const text = describeDumpFailure(source, {
            exitCode: 1,
            stderr: "pg_dump: error: connection to server at \"db.example.com\", port 6543 failed: FATAL:  password authentication failed for user \"app\"\n"
        }).join("\n");

        expect(text).toContain("Authentication failed for user \"app\" at db.example.com:6543");
        expect(text).not.toContain("Cannot connect");
        expect(text).not.toContain("s3cret");
    });

    /**
     * The third way a `--from` can be wrong, and the one that was left raw:
     * `pg_dump: error: … database "nodb" does not exist` and then a ✗ line,
     * where the unreachable and wrong-password cases had their banner.
     */
    it("says the database --from names does not exist, in the banner", () => {
        const lines = describeDumpFailure(source, {
            exitCode: 1,
            stderr: "pg_dump: error: connection to server at \"db.example.com\" (10.0.0.5), port 6543 failed: FATAL:  database \"nodb\" does not exist\n"
        });
        const text = lines.join("\n");

        expect(text).toContain("Database \"nodb\" does not exist at db.example.com:6543");
        expect(text).toContain("Check the database name in --from");
        expect(text).toContain("Nothing was changed");
        expect(text).not.toContain("Authentication failed");
        expect(lines.some(line => line.startsWith("pg_dump: error:"))).toBe(false);
        expect(lines.some(line => line.startsWith("✗"))).toBe(false);
    });

    it("keeps pg_dump's own words for anything else, and says what to do about a version mismatch", () => {
        const lines = describeDumpFailure(source, {
            exitCode: 1,
            stderr: "pg_dump: error: aborting because of server version mismatch\n"
                + "pg_dump: detail: server version: 19.0; pg_dump version: 18.4\n"
        });

        expect(lines[0]).toBe("pg_dump: error: aborting because of server version mismatch");
        expect(lines).toContain("✗ pg_dump could not dump db.example.com:6543/app (exit code 1).");
        expect(lines.join("\n")).toContain("at least as new");
        expect(lines.join("\n")).toContain("Nothing was changed");
    });

    it("says pg_dump could not start, or was stopped", () => {
        expect(describeDumpFailure(source, { exitCode: undefined, code: "ENOENT" })[0]).toMatch(/could not be started \(ENOENT\)/);
        expect(describeDumpFailure(source, { exitCode: undefined, signal: "SIGINT" })[0]).toMatch(/stopped by SIGINT/);
    });
});
