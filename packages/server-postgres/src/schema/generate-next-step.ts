/**
 * The lines `corabase schema generate` and `corabase db generate` end on.
 *
 * Its own module because `generate-drizzle-schema.ts` uses `import.meta` to
 * decide whether it was executed directly, which the driver's jest suite cannot
 * load at all — so the one sentence in that file with a decision in it had no
 * test and could not have one where it stood.
 *
 * Printed only by `corabase schema generate` itself. `db push` and `db generate`
 * run the same generator as their first step, and inside them the line was
 * wrong advice: `db push` was told to run `db generate`, and `db generate` to
 * run itself.
 */
import chalk from "chalk";

/**
 * A command name, highlighted the way the rest of the driver's output is: with
 * chalk, which drops the colour under `NO_COLOR`, when stdout is not a terminal,
 * and in CI logs. The escapes used to be written by hand here, so
 * `NO_COLOR=1 corabase schema generate > log` put `\x1b[1m\x1b[44m…` in the file.
 */
const command = (text: string): string => chalk.bold.bgBlue.black(text);

/**
 * What to do with the file that was just generated.
 *
 * Not the same answer on the managed development database: `corabase db generate`
 * plans with Atlas, Atlas needs a second empty database to diff against, and
 * PGlite serves exactly one — so the CLI refuses that command outright there.
 * This line recommended it unconditionally, which meant every stock scaffold
 * was told, by the tool itself, to run something the same tool would refuse.
 *
 * The kind arrives as `CORABASE_DEV_DATABASE_KIND`, set by the CLI from the
 * ordered resolution in `dev-db/resolve.ts`. It is a pure decision — nothing is
 * started to make it — and the driver cannot make it for itself: on the managed
 * path `DATABASE_URL` is a perfectly ordinary connection string to a Postgres
 * on loopback. Absent (the driver run directly, outside the CLI) keeps the
 * original wording.
 */
export const nextStepAfterGenerate = (): string => {
    if (process.env.CORABASE_DEV_DATABASE_KIND === "managed") {
        return `Start or restart ${command("corabase dev")} — boot applies your tables to the managed development database.`;
    }

    return `You can now run ${command("corabase db generate")} to generate the SQL migration files.`;
};

/**
 * What to do with the migration `corabase db generate` just wrote, or nothing
 * when it wrote none.
 *
 * `db migrate`, and for a project's first migration on a database that has
 * already booted, `--baseline` instead. Boot creates every collection's tables,
 * so the first migration — which creates them too — stops on `already exists`
 * there, on the managed database and on a server of your own alike. The newest
 * version is named: boot made the tables the collections declare now, which is
 * what that migration describes.
 *
 * Not for a later one: boot may have made an additive change already, and then
 * `db migrate` stops and names the version itself, but it never drops a
 * column, and baselining a destructive migration would skip its DROP.
 */
export const nextStepAfterDbGenerate = (migration: {
    /** The newest migration's version, or null when none can be read. */
    newestVersion: string | null;
    /** Whether this run wrote a migration. */
    wrote: boolean;
    /** Whether it is the project's first. */
    first: boolean;
    /** What the printed commands need to reach the same database: `""`, or ` --database analytics`. */
    commandSuffix?: string;
}): string[] => {
    if (!migration.wrote) return [];
    const suffix = migration.commandSuffix ?? "";
    const apply = `  Apply it with ${chalk.bold.green(`corabase db migrate${suffix}`)}.`;
    if (!migration.first) {
        return [`${apply} If boot has already made this change there, migrate stops and names the version to record.`];
    }
    const version = migration.newestVersion ?? "<version>";
    return [
        apply,
        "  On a database boot has already set up, these tables exist: record this first migration as applied instead,",
        `  with ${chalk.bold.green(`corabase db migrate${suffix} --baseline ${version}`)}.`
    ];
};
