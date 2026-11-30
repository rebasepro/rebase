/**
 * `assertDbCommandLine` judges every `corabase db …` line the driver answers,
 * with the parse each command runs itself, and without connecting to anything.
 *
 * The CLI calls it before it starts a database for the driver. Without it,
 * `corabase db push --dry-rn` started the remembered container (or booted the
 * managed PGlite daemon) and only then heard that the flag does not exist.
 */
import { assertDbCommandLine } from "../src/db-command-line";
import { DRIVER_DB_SUBCOMMANDS, isDriverDbSubcommand } from "../src/db-subcommands";

// The backup module runs pg_dump through execa, which is ESM-only and which
// jest's CommonJS loader cannot require. Nothing here runs a tool.
jest.mock("execa", () => ({ execa: jest.fn() }));

describe("assertDbCommandLine", () => {
    it("refuses a misspelt push flag in the driver's own words", () => {
        expect(() => assertDbCommandLine(["db", "push", "--dry-rn"]))
            .toThrow("`corabase db push` has no option --dry-rn — did you mean --dry-run? Nothing was run.");
    });

    it.each([
        [["db", "generate", "--schema-di", "x"], /`corabase db generate` has no option --schema-di — did you mean --schema-dir\?/],
        [["db", "push", "--collections", "../config/collections"], /--collections was removed: .*--schema-dir <dir>.*migrate-collections-to-tables/],
        [["db", "generate", "add_tags", "-c", "x"], /-c was removed: .*--schema-dir/],
        [["db", "migrate", "--baselin", "1"], /`corabase db migrate` has no option --baselin — did you mean --baseline\?/],
        [["db", "branch", "create", "x", "--froce"], /`corabase db branch create` has no option --froce — did you mean --force\?/],
        [["db", "branch", "prune", "--older-then", "1d"], /`corabase db branch prune` has no option --older-then/],
        [["db", "backup", "--ot", "x"], /`corabase db backup` has no option --ot — did you mean --out\?/],
        [["db", "backup", "--exclude-schema", "rebase"], /leaves out the rebase schema/],
        [["db", "backup", "./backups"], /takes no argument "\.\/backups"/],
        [["db", "restore", "x.dump", "--targt-db", "y"], /`corabase db restore` has no option --targt-db — did you mean --target-db\?/],
        [["db", "restore", "a.dump", "b.dump"], /restores one backup, and was given 2/],
        [["db", "backups", "list", "--ot", "x"], /`corabase db backups list` has no option --ot — did you mean --out\?/],
        [["db", "backup", "list", "--ot", "x"], /`corabase db backups list` has no option --ot — did you mean --out\?/],
        [["db", "request-role", "migrate", "--too", "x"], /`corabase db request-role migrate` has no option --too — did you mean --to\?/],
        [["db", "request-role", "migrate"], /needs --to/],
        [["db", "provision"], /pass --print/]
    ])("refuses %j", (line, message) => {
        expect(() => assertDbCommandLine(line)).toThrow(message);
    });

    it.each([
        [["db", "push", "--dry-run", "--schema-dir", "/abs/backend/schema", "-y"]],
        [["db", "push", "--allow-destructive", "--database-url", "postgres://u:p@h/db", "--docker", "--debug"]],
        [["db", "generate", "add_tags", "--schema-dir=/abs/backend/schema"]],
        [["db", "migrate", "--baseline", "20261014102032"]],
        [["db", "migrate", "--refuse-destructive"]],
        [["db", "branch", "create", "feature", "--from", "main", "--force"]],
        [["db", "branch", "list"]],
        [["db", "branch", "delete", "feature", "--yes"]],
        [["db", "branch", "prune", "--older-than", "14d", "--include-dev-diff", "-y"]],
        [["db", "backup", "--out", "./backups", "--exclude-schema", "audit"]],
        [["db", "restore", "x.dump", "--target-db", "fresh", "--create-db", "--clean", "--yes"]],
        [["db", "backups", "list", "--out", "s3://bucket/prefix"]],
        [["db", "backup", "list", "-o", "./backups"]],
        [["db", "request-role", "migrate", "--to", "acme_prod_user", "--dry-run"]],
        [["db", "provision", "--print", "--docker"]]
    ])("accepts %j", (line) => {
        expect(() => assertDbCommandLine(line)).not.toThrow();
    });

    // A connection string typed where a flag's value belongs is still a password.
    it.each([
        [["db", "backup", "postgres://app:hunter2@db/prod"]],
        [["db", "restore", "x.dump", "postgres://app:hunter2@db/prod"]],
        [["db", "branch", "create", "x", "--from postgres://app:hunter2@db/prod"]]
    ])("refuses %j without repeating the password", (line) => {
        expect(() => assertDbCommandLine(line)).toThrow(/postgres:\/\/app:\*\*\*@db\/prod/);
    });

    it("leaves --help to the dispatch, which prints rather than runs", () => {
        expect(() => assertDbCommandLine(["db", "push", "--dry-rn", "--help"])).not.toThrow();
    });

    it("passes a subcommand it does not answer, for the dispatch to name", () => {
        expect(() => assertDbCommandLine(["db", "psh", "--dry-rn"])).not.toThrow();
        expect(() => assertDbCommandLine(["schema", "generate", "--ouput", "x"])).not.toThrow();
        // An action the branch table does not list is the dispatch's too.
        expect(() => assertDbCommandLine(["db", "branch", "rename", "--x"])).not.toThrow();
    });

    it("covers the subcommands the dispatch accepts, and only those", () => {
        expect([...DRIVER_DB_SUBCOMMANDS].sort()).toEqual(["backup", "backups", "branch", "generate", "migrate", "provision", "push", "request-role", "restore"]);
        expect(DRIVER_DB_SUBCOMMANDS.every(isDriverDbSubcommand)).toBe(true);
        expect(isDriverDbSubcommand("url")).toBe(false);
        expect(isDriverDbSubcommand(undefined)).toBe(false);
    });
});
