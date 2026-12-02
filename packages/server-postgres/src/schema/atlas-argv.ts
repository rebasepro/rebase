/**
 * The argv `runAtlas` hands the Atlas binary, as a pure function.
 *
 * Split out of `cli.ts` because the flags an Atlas subcommand accepts are not
 * uniform and getting one wrong is fatal rather than degraded: Atlas rejects an
 * unknown flag before doing any work, so a flag on the wrong subcommand takes
 * the whole command down.
 *
 * `--exclude` is the one that bit. Of the six invocations here, exactly one
 * accepts it. The guard this replaces was `args.includes("apply") ||
 * args.includes("diff")`, and reading it as a *subcommand* test is the trap:
 * `migrate apply` passes `args.includes("apply")` just as `schema apply` does.
 * So the flag went onto three invocations, two of which reject it, and both
 * `cora db generate` and `cora db migrate` exited 1 with `unknown flag:
 * --exclude` for every project declaring a `search` block.
 *
 * The domain is half the identity of an Atlas subcommand, and a guard that
 * looks only at `args` cannot tell `schema apply` from `migrate apply`.
 *
 * Nothing here touches a database or the filesystem, so the whole matrix is
 * unit-tested in `atlas-argv.test.ts`.
 */
import { DEFAULT_MIGRATIONS_DIR, migrationsDirUrl } from "../database-target";

export interface AtlasInvocation {
    /** `schema` or `migrate`. */
    domain: string;
    /** The subcommand and its own flags, e.g. `["diff", "--dir", "file://…"]`. */
    args: string[];
    /** The target database, already rewritten for libpq. */
    url: string;
    /** The database Atlas plans against, already rewritten for libpq. */
    devUrl: string;
    /**
     * Everything the caller resolved for `--exclude`, in the order it should
     * appear. Dropped entirely when the subcommand does not accept the flag —
     * see {@link acceptsExcludeFlag}.
     */
    excludes?: string[];
    /**
     * The target is one database session that every connection shares — the
     * managed development database (PGlite). See {@link buildAtlasArgs} for
     * what that changes.
     */
    singleSession?: boolean;
}

/**
 * Does this Atlas invocation accept `--exclude`?
 *
 * Only `atlas schema apply` does, on the pinned 1.2.3. Measured against the
 * binary: `migrate diff` and `migrate apply` both answer `unknown flag:
 * --exclude`, and neither lists it in `--help` (`migrate apply` offers
 * `--url/--dir/--format/--revisions-schema/--dry-run/--lock-name/--lock-timeout/`
 * `--skip-lock/--baseline/--to-version/--tx-mode/--exec-order/--allow-dirty`).
 * Hence `domain === "schema"` and not just the subcommand.
 *
 * The `exclude` attribute of an `atlas.hcl` `env` block is not a way round it
 * either: measured, it is accepted and then ignored on the diff path, which is
 * the silent-no-match shape that costs the most time to notice.
 *
 * So the diff keeps the carved-out objects out of the migration afterwards
 * instead, with `stripCarvedOutStatements`.
 */
export function acceptsExcludeFlag(domain: string, args: string[]): boolean {
    return domain === "schema" && args.includes("apply");
}

/**
 * Does this Atlas invocation plan against the scratch database (`--dev-url`)?
 *
 * `schema apply` and `migrate diff` do; `migrate apply`, `hash` and `status`
 * never read it, so `db migrate` has no reason to create one.
 */
export function takesDevUrl(domain: string, args: string[]): boolean {
    return (domain === "schema" && args.includes("apply"))
        || (domain === "migrate" && args.includes("diff"));
}

/**
 * Does this Atlas invocation read or write the revisions table
 * (`corabase.atlas_schema_revisions`)? `migrate apply`, `set` and `status` do;
 * they are the ones handed `--revisions-schema`.
 */
export function readsRevisions(domain: string, args: string[]): boolean {
    return domain === "migrate" && (args.includes("apply") || args.includes("status") || args.includes("set"));
}

/**
 * Assemble the full argv, connection flags and all.
 *
 * On a single-session database `migrate apply` skips its advisory lock. The
 * lock is session-level, and a session every connection shares grants it to
 * all of them, so it excludes no one; what it does cost there is a connection.
 * The managed database leaves a command two connections beside a running
 * `cora dev` (`MANAGED_COMMAND_CONNECTIONS` in the CLI), so `migrate apply`'s
 * third — its own, the lock's, the revisions table's — was closed unanswered
 * and Atlas said only `Error: EOF`. `migrate set`, which has
 * no `--skip-lock`, is bound to the revisions schema instead, which spares it
 * the revisions table's connection.
 */
export function buildAtlasArgs(invocation: AtlasInvocation): string[] {
    const { domain, args, url, devUrl, excludes = [], singleSession = false } = invocation;
    const argv = [domain, ...args];

    if (domain === "schema") {
        if (args.includes("apply")) {
            argv.push("--url", url, "--dev-url", devUrl);
        } else if (args.includes("clean") || args.includes("inspect")) {
            argv.push("--url", url);
        }
    } else if (domain === "migrate") {
        if (args.includes("diff")) {
            argv.push("--dev-url", devUrl);
        } else if (args.includes("set") && singleSession) {
            // `migrate set` takes no `--skip-lock`, and with `--revisions-schema`
            // it opens a second client for that schema: three connections, of
            // which beside a running `cora dev` the third was closed
            // unanswered (`EOF`). Bound to the schema the table is in, Atlas
            // reads and writes it on the connection it already has — two.
            argv.push("--url", withSearchPath(url, "corabase"));
        } else if (readsRevisions(domain, args)) {
            argv.push("--url", url, "--revisions-schema", "corabase");
            // Measured against the pinned binary: `sql/migrate: baseline and
            // allow-dirty are mutually exclusive`. `--baseline` is the caller's
            // explicit answer to the same question `--allow-dirty` answers by
            // default, so it wins, and adding both would refuse the command.
            if (args.includes("apply") && !args.includes("--baseline")) {
                argv.push("--allow-dirty");
            }
            // Only `apply` takes it: `migrate set` and `status` take no lock.
            if (args.includes("apply") && singleSession) {
                argv.push("--skip-lock");
            }
        }
    }

    // Second line of defence, deliberately not a caller's responsibility: a
    // future caller that resolves excludes for the diff path gets them dropped
    // here rather than a command that will not run.
    if (acceptsExcludeFlag(domain, args)) {
        for (const exclude of excludes) {
            argv.push("--exclude", exclude);
        }
    }

    return argv;
}

/**
 * The URL with its `search_path` set to `schema`: an Atlas URL bound to that
 * schema. Every other parameter is kept as written. A URL that does not
 * parse is returned unchanged.
 */
function withSearchPath(url: string, schema: string): string {
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return url;
    }
    const params = Array.from(parsed.searchParams.entries()).filter(([key]) => key !== "search_path");
    params.push(["search_path", schema]);
    // By hand, as `forLibpq` re-serializes: URLSearchParams writes a space as
    // `+`, which libpq does not read as one.
    parsed.search = params.map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join("&");
    return parsed.toString();
}

/**
 * `atlas migrate apply`'s own arguments for `cora db migrate`.
 *
 * `positionals` are what is left of the user's line once every flag the
 * driver knows has been consumed — at most the optional amount Atlas takes. A
 * flag reaching here is a flag Atlas rejects before doing any work.
 *
 * `dir` is the migration directory as Atlas's `--dir` takes it: the default
 * database's, or the one a named database keeps (`database-target.ts`).
 */
export function migrateApplyArgs(positionals: string[], baseline: string | undefined, dir = migrationsDirUrl(DEFAULT_MIGRATIONS_DIR)): string[] {
    return [
        "apply",
        "--dir", dir,
        ...(baseline ? ["--baseline", baseline] : []),
        ...positionals.filter(positional => positional !== "migrate")
    ];
}
