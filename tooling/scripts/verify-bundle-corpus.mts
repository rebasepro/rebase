/**
 * The bundle corpus: every shape of bundle we have ever shipped, booted on the
 * runtime as it is today.
 *
 * The managed tier moves projects onto new runtime images automatically, in
 * waves, without anyone rebuilding the project. That is the whole promise, and
 * the thing standing behind it has until now been a health gate watching request
 * rates and error rates — which can see a crash loop and cannot see a bundle
 * that quietly stopped loading its tables, a schema version that changed
 * identity under a deployed project, or an old manifest shape that now parses to
 * something subtly different. Those are exactly the regressions a fleet-wide
 * auto-upgrade turns into an outage for everyone at once.
 *
 * So: frozen bundles, checked into `fixtures/bundles/`, booted for real against
 * a real Postgres. They are recorded once and frozen by hand, never regenerated
 * by `cora build`, and that is deliberate — a fixture the builder regenerates moves whenever the
 * builder moves, which is the one thing a regression corpus must not do. A
 * fixture here is a historical artifact. When one stops working, the finding is
 * that a bundle already deployed would stop working.
 *
 *     createdb rebase_corpus
 *     node --import tsx tooling/scripts/verify-bundle-corpus.mts
 *
 * Override the database with CORPUS_DATABASE_URL.
 *
 * Adding a bundle: copy the closest existing directory, change the table names
 * in its `backend/schema` so it owns its own tables, and add an entry to CORPUS
 * below. Record one per release — the value is entirely in how far back the
 * oldest one goes.
 *
 * Bundle format 3 (0.31) is where tables begin, and the runtime refuses every
 * earlier bundle at manifest read with a message naming the codemod: formats 1
 * and 2 carry `config/collections`, which it no longer reads, and serving one
 * would mean introspecting the database instead of serving the declared tables.
 * So the format-1 and format-2 fixtures are kept as specimens of that refusal —
 * the contract for a deployed project that was never migrated is now "refused,
 * loudly, with the way out", and that is what they assert. `format3-tables`
 * (0.31, runtime contract 2) joined them at 0.40. The fleet-upgrade promise for
 * tables rests on `format3-contract3`, the reference app's backend as 0.40.0
 * built it (contract 3, 0.40.0's name for 1); without a booting format-3 fixture
 * the corpus says so and fails, rather than passing on refusals alone.
 *
 * Like `verify-selfhost.mts`, this imports runtime source BY PATH rather than by
 * package name: in a git worktree `@corabase/*` resolves through node_modules
 * into the primary checkout, so a package-name import would verify the wrong code.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import { createRequire } from "module";
import { randomUUID } from "crypto";
import { fileURLToPath } from "url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CORPUS_DIR = path.join(ROOT, "tests", "fixtures", "bundles");

const DATABASE_URL = process.env.CORPUS_DATABASE_URL
    ?? `postgres://${os.userInfo().username}@localhost:5432/rebase_corpus`;

interface CorpusEntry {
    /** Directory under fixtures/bundles. */
    dir: string;
    /** What this bundle is a specimen of — printed, so a failure names the era. */
    describe: string;
    kind: "backend" | "static";
    /** Marker text the bundle's index.html contains, when it serves one. */
    indexMarker?: string;
    /**
     * A bundle this runtime refuses at manifest read, and why — asserted to be
     * refused with its way out named, and never booted:
     *
     * - `"layout"`: formats 1 and 2, built from `config/collections`; the
     *   refusal names the codemod.
     * - `"contract"`: a format-3 bundle of runtime contract 2 (0.31 through
     *   0.39, before 0.40 moved the database side to `cora`); the refusal says
     *   to rebuild. On the managed tier such a bundle stays on an image of its
     *   own contract until it is.
     */
    refused?: "layout" | "contract";
    /**
     * The table a booted backend bundle is read from and written to: its slug
     * under `/api/data`, and a row the table accepts from a service key. Every
     * backend fixture that boots names one — the tables are the bundle's own.
     * `insert` is called once per write: the database outlives a run (a rerun
     * lands on what the last one wrote), so a row with a unique column has to
     * differ each time.
     */
    probe?: { table: string; insert: () => Record<string, unknown> };
}

const CORPUS: CorpusEntry[] = [
    {
        dir: "format1-cms",
        describe: "bundle format 1 — `mode: cms`, a bundled admin at entry.admin",
        kind: "backend",
        indexMarker: "CORPUS_FORMAT1_ADMIN_INDEX",
        refused: "layout"
    },
    {
        dir: "format2-backend",
        describe: "bundle format 2 — `kind: backend`, entry.static as a list",
        kind: "backend",
        indexMarker: "CORPUS_FORMAT2_SITE_INDEX",
        refused: "layout"
    },
    {
        dir: "format2-static",
        describe: "bundle format 2 — `kind: static`, no database at all",
        kind: "static",
        indexMarker: "CORPUS_STATIC_INDEX",
        refused: "layout"
    },
    {
        dir: "format3-tables",
        describe: "bundle format 3 — runtime contract 2, the reference app's backend as 0.31 builds it; " +
            "refused since 0.40, whose database side is `cora`",
        kind: "backend",
        refused: "contract"
    },
    {
        dir: "format3-contract3",
        describe: "bundle format 3 — runtime contract 3, `backend/schema` at entry.tables, entry.uiConfig; " +
            "the reference app's backend as 0.40.0 builds it; contract 3 is 0.40.0's name for 1, read as 1",
        kind: "backend",
        // No slug (NOT NULL, unique): the `beforeSave` hook frozen in the
        // bundle derives it from the title, so the write proves the bundle's
        // hooks run too.
        probe: {
            table: "posts",
            insert: () => ({ title: `Corpus write ${randomUUID()}`, excerpt: "written by verify-bundle-corpus" })
        }
    }
];

let failures = 0;
function check(label: string, ok: boolean, detail = ""): void {
    console.log(`${ok ? "  \x1b[32m✓\x1b[0m" : "  \x1b[31m✗\x1b[0m"} ${label}${detail ? ` \x1b[2m— ${detail}\x1b[0m` : ""}`);
    if (!ok) failures++;
}

const { bootFromBundle } = await import(`${ROOT}/packages/server/src/boot/boot.ts`);
const { readBundleManifest } = await import(`${ROOT}/packages/server/src/boot/bundle.ts`);
const { loadBackendSchema, compileLoadedSchema } = await import(`${ROOT}/packages/server/src/schema/load-schema.ts`);
const { computeSchemaVersion } = await import(`${ROOT}/packages/types/src/types/schema_version.ts`);
const { LEGACY_LAYOUT_REMEDY, RUNTIME_CONTRACT_VERSION } = await import(`${ROOT}/packages/types/src/index.ts`);

// One database, many bundles. Each fixture's schema owns distinct tables, so
// they can share it without colliding — and sharing is closer to the truth than
// a pristine database per bundle would be, because a runtime upgrade always
// lands on a database some earlier runtime already wrote to.
process.env.DATABASE_URL = DATABASE_URL;
process.env.JWT_SECRET ??= "bundle-corpus-jwt-secret-at-least-32-chars";
process.env.CORABASE_SERVICE_KEY ??= "bundle-corpus-service-key-at-least-32-chars";
process.env.NODE_ENV = "development";
process.env.CORABASE_SERVE_STATIC = "true";
process.env.PORT = "0";
// The managed path, stated rather than inherited: the runtime image's entrypoint
// defaults to `ensure`, and boot-time provisioning is precisely what a fleet
// upgrade relies on — an old bundle landing on a new runtime has to arrive at
// its own tables and policies without anyone running a migration.
process.env.CORABASE_MIGRATE_ON_BOOT = "ensure";

const asService = { authorization: `Bearer ${process.env.CORABASE_SERVICE_KEY}` };

/**
 * A deployable copy of a fixture.
 *
 * A checked-in bundle has no `node_modules`; a deployed one does, because the
 * container npm-installs the bundle's dependencies into it on first start and
 * `cora start` links already-installed ones in. Booting the fixture in place
 * would therefore be testing something no deployment ever looks like — and would
 * also mean writing symlinks into the corpus, which must stay pristine.
 *
 * So each fixture is copied to a scratch directory and given the modules a
 * deployment would have. `app/backend` is the borrowed tree: it is the reference
 * project, so it carries exactly the packages a real bundle's install produces.
 */
const DONOR_MODULES = [
    path.join(ROOT, "app", "backend", "node_modules"),
    path.join(ROOT, "app", "node_modules"),
    path.join(ROOT, "node_modules")
];

function stage(bundleDir: string, name: string): string {
    const staged = fs.mkdtempSync(path.join(os.tmpdir(), `corabase-corpus-${name}-`));
    fs.cpSync(bundleDir, staged, { recursive: true });

    const donor = DONOR_MODULES.find(d => fs.existsSync(path.join(d, "@corabase", "server-postgres")));
    if (!donor) {
        // Loudly, rather than booting without a driver and reporting the
        // resulting failure as if the BUNDLE were broken. A missing install is
        // an environment problem and has to read as one.
        throw new Error(
            "No node_modules containing @corabase/server-postgres was found to lend the staged bundle.\n" +
            `Looked in:\n${DONOR_MODULES.map(d => `  ${d}`).join("\n")}\n` +
            "Run an install first (and in a git worktree, symlink app/backend/node_modules from the primary checkout)."
        );
    }
    // The donor's packages, plus each `@corabase/*` again under `@rebasepro/*`:
    // a bundle built before the rename imports the old scope, and the runtime
    // image links it onto the new one (infra/docker/entrypoint.mjs, RUNTIME_LINKS).
    const modules = path.join(staged, "node_modules");
    fs.mkdirSync(modules);
    for (const entry of fs.readdirSync(donor)) {
        if (entry === LEGACY_SCOPE) continue;
        fs.symlinkSync(path.join(donor, entry), path.join(modules, entry));
    }
    linkLegacyScope(modules, path.join(donor, "@corabase"));
    return staged;
}

/** The package scope before the rename to Corabase (0.39). */
const LEGACY_SCOPE = "@rebasepro";

/** `<modules>/@rebasepro/<name>` → `<from>/<name>` for every package in `from`. */
function linkLegacyScope(modules: string, from: string): void {
    const legacy = path.join(modules, LEGACY_SCOPE);
    fs.mkdirSync(legacy, { recursive: true });
    for (const name of fs.readdirSync(from)) {
        const target = path.join(legacy, name);
        if (fs.existsSync(target)) continue;
        fs.symlinkSync(path.join(from, name), target, "dir");
    }
}

/** The driver's npm name at `version`: every release before 0.39 is `@rebasepro/server-postgres`. */
function driverPackage(version: string): string {
    const [major, minor] = version.split(".").map(Number);
    return major === 0 && minor < 39 ? "@rebasepro/server-postgres" : "@corabase/server-postgres";
}

const staged: string[] = [];

/**
 * Driver versions a deployed bundle this runtime ACCEPTS may still be carrying.
 *
 * Pinned, not discovered from npm: a corpus whose inputs move is not a corpus.
 * Add a version when one ships; remove one only when no deployed project can
 * still be on it, which is a decision about the fleet and not about this file.
 *
 * Starts at 0.31.0, and that is a measurement, not a gap. The driver travels
 * inside the bundle, and every driver published before it (0.10.0 through
 * 0.30.x) can only have been built into a format-1 or format-2 bundle — which
 * this runtime refuses at manifest read, as the format axis above asserts. So no
 * accepted bundle can carry one of them, and the pairing they used to test does
 * not exist in the fleet any more. (Run against the format-3 fixture they fail
 * on loading: they import `loadCollectionsFromDirectory`, which the runtime no
 * longer exports.) 0.31.0 is the first published driver that builds format 3.
 *
 * Restarted at 0.40.0 by the database side's move to `cora`, for the same
 * reason: 0.31.0 through 0.39.x build contract-2 bundles, which this runtime
 * refuses at manifest read (`format3-tables` asserts it), so no accepted bundle
 * carries one. Run here they would provision an empty `cora.users` beside a
 * database's real `rebase.users` — the reason for the refusal.
 *
 * The 0.40 and 0.41 drivers keep the tables in `cora` and never move them to
 * `corabase`: this runtime serves them there (`frameworkTableSchema`, set when
 * it loads the driver), so each run here proves the old driver boots on a
 * database of its own making, signs a user in and reads rows it wrote before —
 * and that nothing appears in `corabase` beside them.
 */
const DRIVER_SKEW: string[] = ["0.40.0", "0.41.0"];

/** Drivers that keep the tables in `cora`: every published one before `DRIVER_TABLE_SCHEMA`. */
const keepsTablesInCora = (driverVersion: string): boolean => !gte(driverVersion, "0.42.0");

/**
 * The fixture the skew pass exercises — current format, real tables, real
 * writes: the first backend fixture this runtime boots. `undefined` while the
 * corpus has none (see the header), which the pass reports as a failure.
 */
const SKEW_FIXTURE = CORPUS.find(e => e.kind === "backend" && !e.refused)?.dir;

/**
 * The oldest driver that can still build its own tables at boot.
 *
 * Two different things break with an old driver, and only one of them is what a
 * fleet rollout does. Serving tables that already exist is the rollout case —
 * that is what the pass below asserts. CREATING them is a different capability:
 * under the collections runtime, drivers before 0.13.0 did not expose it, and
 * every /api/data route 500'd on a missing relation the moment a project added
 * a collection or deployed fresh. Every driver that can build a format-3 bundle
 * provisions its tables, so the floor is the first of them.
 *
 * Pinned here so the number is measured rather than assumed. It is the value
 * `minimumFrameworkVersion` on a runtime release should carry — the column that
 * exists precisely to refuse a bundle whose driver is too old, and that is NULL
 * on every release ever registered. Nothing enforces it today, so this constant
 * is currently the only written-down statement of where the floor actually is.
 *
 * If a runtime change moves it, the assertion below fails in both directions:
 * a driver that could provision and now cannot, and a floor that quietly slid.
 */
const PROVISIONING_FLOOR = "0.40.0";

/** Numeric-segment compare, enough for the pinned `x.y.z` list above. */
function gte(a: string, b: string): boolean {
    const pa = a.split(".").map(Number);
    const pb = b.split(".").map(Number);
    for (let i = 0; i < 3; i++) {
        if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) > (pb[i] ?? 0);
    }
    return true;
}

/**
 * Stage a fixture carrying a SPECIFIC published driver, stitched the way a
 * deployed pod is stitched.
 *
 * This is the axis the corpus could not see. `stage()` above lends the whole
 * donor `node_modules`, so both halves come from this checkout and every run
 * boots current-driver + current-server — a pairing that exists on no tenant
 * anywhere. Production is the opposite: `infra/docker/entrypoint.mjs` collapses
 * the packages in its `RUNTIME_PROVIDED` list — the framework and `zod`, never
 * the driver — onto the image's copies, so a project runs today's runtime
 * against whatever driver it was built with, possibly years old.
 *
 * The list is mirrored here as `RUNTIME_PROVIDED` and held to the entrypoint's
 * by `tooling/scripts/test/runtime-provided.test.mjs`. It used to be
 * hand-written as "only `@corabase/server`", which was true once and then
 * silently wasn't: the driver's own `@corabase/types` stayed in place beside
 * the checkout's, two resource-kind registries met, and the corpus failed a
 * pairing production had stopped producing.
 *
 * That combination has already taken production down once — a driver too old to
 * have the `refresh_tokens` constraint the newer runtime assumed, which is why
 * `minimumFrameworkVersion` exists on a runtime release. It is NULL on every
 * release ever registered, so nothing has ever enforced it. This is the thing
 * that would have caught it.
 *
 * `npm install` rather than a donor symlink, because the point is to get the
 * driver's own dependency closure as npm would resolve it for a real project.
 */
function stageWithDriver(fixtureDir: string, name: string, driverVersion: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `corabase-corpus-${name}-d${driverVersion}-`));
    fs.cpSync(fixtureDir, dir, { recursive: true });

    // npm needs something to install into; the fixture has no package.json
    // because a bundle is not a package.
    fs.writeFileSync(
        path.join(dir, "package.json"),
        JSON.stringify({ name: `corpus-${name}`, version: "0.0.0", private: true, type: "module" }, null, 2)
    );

    execFileSync(
        "npm",
        ["install", "--no-save", "--no-audit", "--no-fund", "--loglevel=error",
            `${driverPackage(driverVersion)}@${driverVersion}`],
        { cwd: dir, stdio: "pipe", encoding: "utf8" }
    );

    // The entrypoint's RUNTIME_PROVIDED, reproduced: the image's copy of each
    // listed package wins over whatever the bundle installed, and nothing else
    // is touched — the driver in particular stays the version npm resolved, which
    // is the whole point of this axis. Framework packages come from this
    // checkout's `packages/`; `zod`, `hono` and the rest are whichever copy
    // `@corabase/server` itself resolves, because that is the one the image
    // ships beside it.
    for (const pkg of RUNTIME_PROVIDED) {
        const target = path.join(dir, "node_modules", pkg);
        const source = pkg.startsWith("@corabase/")
            ? path.join(ROOT, "packages", pkg.slice("@corabase/".length))
            : installedPackageDir(pkg, path.join(ROOT, "packages", "server"));
        if (!fs.existsSync(source)) {
            throw new Error(`RUNTIME_PROVIDED names ${pkg}, but this checkout has nothing at ${source} to stitch in.`);
        }
        fs.rmSync(target, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.symlinkSync(source, target, "dir");
        // The image links the old scope onto the same copy (RUNTIME_LINKS).
        if (pkg.startsWith("@corabase/")) {
            const legacyTarget = path.join(dir, "node_modules", LEGACY_SCOPE, pkg.slice("@corabase/".length));
            fs.rmSync(legacyTarget, { recursive: true, force: true });
            fs.mkdirSync(path.dirname(legacyTarget), { recursive: true });
            fs.symlinkSync(source, legacyTarget, "dir");
        }
    }

    return dir;
}

/**
 * The directory `pkg` is installed in, as seen from `fromDir` — found the way
 * Node walks `node_modules`, not through the package's `exports`.
 *
 * Resolving `${pkg}/package.json` only works for a package that exports that
 * subpath. `hono` does not, so stitching it in threw
 * ERR_PACKAGE_PATH_NOT_EXPORTED for every driver version on the axis.
 */
function installedPackageDir(pkg: string, fromDir: string): string {
    for (let at = fromDir; ; at = path.dirname(at)) {
        const candidate = path.join(at, "node_modules", pkg);
        if (fs.existsSync(path.join(candidate, "package.json"))) return fs.realpathSync(candidate);
        if (path.dirname(at) === at) return candidate;
    }
}

/**
 * What the image supplies on top of a bundle — the entrypoint's list, verbatim.
 * `runtime-provided.test.mjs` fails if this drifts from `infra/docker/entrypoint.mjs`.
 */
const RUNTIME_PROVIDED = [
    "@corabase/server",
    "@corabase/types",
    "@corabase/client",
    "@corabase/common",
    "@corabase/utils",
    "zod",
    "hono",
    "@hono/node-server"
];

/**
 * A connected `pg` client. Resolved from a package that actually depends on
 * `pg`, rather than from `tooling/scripts/` which does not — same reason the
 * runtime imports above go by path. `createRequire` rather than a directory
 * import, because `pg` is CJS and ESM will not read `main` out of a directory.
 */
async function skewClient(connectionString: string): Promise<any> {
    const anchors = [
        path.join(ROOT, "packages", "server-postgres", "package.json"),
        path.join(ROOT, "app", "backend", "package.json")
    ].filter(p => fs.existsSync(p));
    let pg: any;
    for (const anchor of anchors) {
        try {
            pg = createRequire(anchor)("pg");
            break;
        } catch { /* try the next anchor */ }
    }
    if (!pg) throw new Error("No `pg` package found to create the skew database with — run an install first.");
    const client = new pg.Client({ connectionString });
    await client.connect();
    return client;
}

/**
 * An empty database for one skew run, dropped and recreated so a rerun starts
 * where a fresh deployment starts: with nothing, and a driver that has to build
 * its own tables or fail trying.
 */
async function freshDatabase(baseUrl: string, driverVersion: string): Promise<string> {
    const name = `corabase_corpus_skew_${driverVersion.replace(/[^a-zA-Z0-9]/g, "_")}`;

    const admin = await skewClient(baseUrl);
    try {
        // Identifiers cannot be bind parameters; the name is built from a
        // version string this file pins, and non-alphanumerics are stripped above.
        await admin.query(`DROP DATABASE IF EXISTS "${name}"`);
        await admin.query(`CREATE DATABASE "${name}"`);
    } finally {
        await admin.end();
    }

    const url = new URL(baseUrl);
    url.pathname = `/${name}`;
    return url.toString();
}

/**
 * Boot a staged bundle against the empty database and report whether its
 * collection tables ended up there.
 *
 * Deliberately quiet: a driver that cannot provision is an expected outcome
 * below the floor, not a failure, so this returns a boolean instead of calling
 * `check`. The caller decides what the answer should have been.
 */
async function provisionsFromEmpty(bundleDir: string, table: string): Promise<boolean> {
    let booted: any;
    try {
        booted = await bootFromBundle({ bundleDir, listen: false, handleSignals: false });
        const res = await booted.app.fetch(
            new Request(`http://localhost/api/data/${table}?limit=1`, { headers: asService })
        );
        return res.status === 200;
    } catch {
        return false;
    } finally {
        await booted?.shutdown?.().catch(() => {});
    }
}

/** A user and a row a bundle's own driver wrote, before the runs that must read them back. */
interface Seeded {
    email: string;
    password: string;
    rowIds: string[];
}

/**
 * As the project would have had it before the image moved under it: a user
 * created and a row written through the bundle's own (old) driver.
 */
async function seedThroughDriver(bundleDir: string, entry: CorpusEntry): Promise<Seeded | undefined> {
    if (!entry.probe) return undefined;
    const seeded: Seeded = { email: `skew-${randomUUID().slice(0, 8)}@corpus.test`, password: "Corpus-Password-123!", rowIds: [] };
    const booted = await bootFromBundle({ bundleDir, listen: false, handleSignals: false });
    try {
        const user = await booted.app.fetch(new Request("http://localhost/api/admin/users", {
            method: "POST",
            headers: { ...asService, "content-type": "application/json" },
            body: JSON.stringify({ email: seeded.email, password: seeded.password, roles: ["admin"] })
        }));
        check("creates a user through the old driver", user.status === 200 || user.status === 201, String(user.status));
        const row = await booted.app.fetch(new Request(`http://localhost/api/data/${entry.probe.table}`, {
            method: "POST",
            headers: { ...asService, "content-type": "application/json" },
            body: JSON.stringify(entry.probe.insert())
        }));
        const body: unknown = await row.json().catch(() => undefined);
        const id = typeof body === "object" && body !== null && "id" in body ? String(body.id) : undefined;
        check("writes a row through the old driver", (row.status === 200 || row.status === 201) && id !== undefined, String(row.status));
        if (id !== undefined) seeded.rowIds.push(id);
    } finally {
        await booted.shutdown?.().catch(() => {});
    }
    return seeded;
}

/**
 * The old driver, booted again on this runtime, serves what it wrote: the user
 * signs in, and reads the row back — and nothing was created in `corabase`
 * beside its tables (no move, no second, empty set).
 */
async function verifyServesExisting(bundleDir: string, entry: CorpusEntry, seeded: Seeded): Promise<void> {
    if (!entry.probe) return;
    const booted = await bootFromBundle({ bundleDir, listen: false, handleSignals: false });
    try {
        const login = await booted.app.fetch(new Request("http://localhost/api/auth/login", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ email: seeded.email, password: seeded.password })
        }));
        const session: unknown = await login.json().catch(() => undefined);
        const tokens = typeof session === "object" && session !== null && "tokens" in session ? session.tokens : undefined;
        const token = typeof tokens === "object" && tokens !== null && "accessToken" in tokens && typeof tokens.accessToken === "string"
            ? tokens.accessToken
            : undefined;
        check("signs in a user the old driver created", login.status === 200 && token !== undefined, String(login.status));
        for (const id of seeded.rowIds) {
            const read = await booted.app.fetch(new Request(`http://localhost/api/data/${entry.probe.table}/${id}`, {
                headers: { authorization: `Bearer ${token ?? ""}` }
            }));
            check(`reads a ${entry.probe.table} row written before, as that user`, read.status === 200, String(read.status));
        }
    } finally {
        await booted.shutdown?.().catch(() => {});
    }
    const client = await skewClient(process.env.DATABASE_URL!);
    try {
        const { rows } = await client.query(
            "SELECT to_regnamespace('corabase') IS NULL AS no_corabase, (SELECT count(*)::int FROM pg_class WHERE relnamespace = to_regnamespace('cora') AND relkind IN ('r', 'p')) AS cora_tables"
        );
        check("its tables stay in cora, and nothing is made in corabase", rows[0]?.no_corabase === true && rows[0]?.cora_tables > 0,
            JSON.stringify(rows[0]));
    } finally {
        await client.end();
    }
}

/**
 * Boot the representative fixture once per historical driver.
 *
 * Needs the network. Skipped rather than failed when `CORPUS_SKIP_SKEW` is set,
 * so an offline local run still exercises the format axis — but it announces the
 * skip, because a silently narrowed gate is the failure mode this whole file
 * exists to prevent.
 */
async function runSkewPass(): Promise<void> {
    if (!SKEW_FIXTURE) {
        check("a format-3 backend fixture exists for the version-skew pass", false,
            "every backend fixture is a pre-tables bundle the runtime refuses — record a format-3 bundle " +
            "(backend/schema, entry.tables) under tests/fixtures/bundles/ and add it to CORPUS");
        return;
    }
    const fixtureDir = path.join(CORPUS_DIR, SKEW_FIXTURE);
    const entry = CORPUS.find(e => e.dir === SKEW_FIXTURE);
    if (!entry) throw new Error(`SKEW_FIXTURE ${SKEW_FIXTURE} is not in CORPUS`);
    if (!entry.probe) throw new Error(`SKEW_FIXTURE ${SKEW_FIXTURE} names no probe table in CORPUS`);

    const sharedUrl = process.env.DATABASE_URL!;

    if (process.env.CORPUS_SKIP_SKEW) {
        console.log(
            `\n\x1b[33m▸ version skew SKIPPED\x1b[0m \x1b[2m(CORPUS_SKIP_SKEW set) — ` +
            `${DRIVER_SKEW.length} driver version(s) not tested\x1b[0m`
        );
        return;
    }

    if (DRIVER_SKEW.length === 0) {
        // Announced, never silent: see DRIVER_SKEW for why the list is empty.
        console.log(
            `\n\x1b[33m▸ version skew: no driver version listed\x1b[0m \x1b[2m— ` +
            `add the published drivers a deployed bundle may still carry to DRIVER_SKEW\x1b[0m`
        );
        return;
    }

    for (const driverVersion of DRIVER_SKEW) {
        console.log(
            `\n\x1b[1m▸ ${SKEW_FIXTURE} on driver ${driverVersion}\x1b[0m ` +
            `\x1b[2mtoday's @corabase/server over a bundle built with server-postgres ${driverVersion}\x1b[0m`
        );
        let bundleDir: string;
        try {
            bundleDir = stageWithDriver(fixtureDir, SKEW_FIXTURE, driverVersion);
            staged.push(bundleDir);
        } catch (err) {
            check(`installs ${driverPackage(driverVersion)}@${driverVersion}`, false,
                err instanceof Error ? err.message.split("\n")[0] : String(err));
            continue;
        }

        // A database of this driver's own, and the reason is the whole point of
        // the pass. The format axis deliberately shares one database because a
        // runtime upgrade lands on a database an earlier runtime wrote to — true
        // there, and wrong here: sharing hands the old driver tables that only a
        // NEWER one could have created.
        //
        // That is not hypothetical. The first version of this pass shared, and
        // every driver went green while the 0.10.0 run was logging "Collection
        // tables will NOT be created, so every /api/data route will fail on a
        // missing relation" — it then read a row the current driver had inserted
        // minutes earlier, same id in all four runs. A gate that reports success
        // over a log line saying the opposite is worse than no gate.
        try {
            process.env.DATABASE_URL = await freshDatabase(sharedUrl, driverVersion);
        } catch (err) {
            check(`provisions a database for driver ${driverVersion}`, false,
                err instanceof Error ? err.message : String(err));
            continue;
        }

        try {
            // Give the database the tables a project of this era would already
            // have, by booting the current driver over it once and shutting it
            // down. Without this the pass answers the wrong question.
            //
            // Two different things can go wrong with an old driver, and only one
            // of them is what a fleet upgrade does:
            //
            //   * it cannot CREATE collection tables at boot — true of every
            //     driver before 0.13, and it matters when a project adds a
            //     collection, not when the platform moves it to a new image.
            //   * it cannot SERVE tables that already exist — this is the fleet
            //     case, because every project being moved has been running.
            //
            // Testing on an empty database only ever measures the first, and
            // reddens permanently for every historical driver, which is how a
            // gate gets switched off. The seed makes the assertions below
            // measure the second.
            const seedDir = stage(fixtureDir, `${SKEW_FIXTURE}-seed`);
            staged.push(seedDir);
            // Before seeding, while the database is still empty: can this driver
            // stand a project up from nothing? That is the capability
            // `minimumFrameworkVersion` is meant to gate, and asserting it here
            // turns "we noticed once" into a fact CI re-derives every run.
            const canProvision = await provisionsFromEmpty(bundleDir, entry.probe.table);
            const shouldProvision = gte(driverVersion, PROVISIONING_FLOOR);
            check(
                `self-provisions from an empty database: ${shouldProvision ? "yes" : "no"} (floor ${PROVISIONING_FLOOR})`,
                canProvision === shouldProvision,
                canProvision === shouldProvision
                    ? ""
                    : canProvision
                        ? `${driverVersion} provisioned but the floor says it cannot — the floor moved DOWN, lower PROVISIONING_FLOOR`
                        : `${driverVersion} did NOT provision though the floor says it should — a runtime change removed the capability`
            );

            // Seeded with the server-or-admin policies TO public, as every driver
            // before `rls.adminPolicies` wrote them. The current driver would
            // write them TO cora_admin and switch its admins into that role; a
            // driver of this era does neither, and one before the floor cannot
            // rewrite them either, so its admins would be refused by policies no
            // project of its era ever had.
            // A driver that keeps the tables in `cora` built them itself above,
            // as its project did: booting today's driver over the database
            // would move them to `corabase` — a database no such project has.
            const oldLayout = keepsTablesInCora(driverVersion) && canProvision;
            if (!oldLayout) {
                const adminPolicies = process.env.CORABASE_RLS_ADMIN_POLICIES;
                process.env.CORABASE_RLS_ADMIN_POLICIES = "public";
                try {
                    const seed = await bootFromBundle({ bundleDir: seedDir, listen: false, handleSignals: false });
                    await seed.shutdown?.().catch(() => {});
                } finally {
                    if (adminPolicies === undefined) delete process.env.CORABASE_RLS_ADMIN_POLICIES;
                    else process.env.CORABASE_RLS_ADMIN_POLICIES = adminPolicies;
                }
            }

            const seeded = oldLayout ? await seedThroughDriver(bundleDir, entry) : undefined;
            await verifyBundle(entry, bundleDir);
            if (seeded) await verifyServesExisting(bundleDir, entry, seeded);
        } catch (err) {
            check(`seeds a database for driver ${driverVersion}`, false,
                err instanceof Error ? err.message : String(err));
        } finally {
            process.env.DATABASE_URL = sharedUrl;
        }
    }
}

/**
 * Boot one staged bundle and assert everything a deployed project depends on.
 *
 * Factored out because the same assertions have to run twice over: once per
 * bundle *shape* (the format axis, below) and once per *driver version* the
 * bundle might be carrying (the skew axis, further down). Both are ways a
 * deployed project can stop working under a runtime it did not choose, and a
 * check that only proves one of them is a check that reads as coverage it does
 * not have.
 */
async function verifyBundle(entry: CorpusEntry, bundleDir: string): Promise<void> {
    if (entry.refused) {
        // Refused at manifest read, before anything boots, with the way out in
        // the hint. A refusal without its remedy is a tenant with no next step.
        const why = entry.refused === "layout" ? "built from config/collections" : "an earlier runtime contract";
        try {
            readBundleManifest(bundleDir);
            check(`refused at manifest read (${why})`, false, "the manifest was accepted");
        } catch (err) {
            const said = err instanceof Error ? `${err.message} ${"hint" in err ? String(err.hint) : ""}` : String(err);
            check(`refused at manifest read (${why})`, true);
            if (entry.refused === "layout") {
                check("the refusal names the codemod", said.includes(LEGACY_LAYOUT_REMEDY), said.slice(0, 160));
            } else {
                check("the refusal names the contract and says to rebuild",
                    /runtime contract v\d+/.test(said) && said.includes("cora build"), said.slice(0, 200));
            }
        }
        return;
    }

    // Read the manifest before booting: a format the runtime refuses is a
    // different (and much louder) failure than one that boots and misbehaves,
    // and the corpus should tell them apart.
    let manifest: Record<string, unknown>;
    try {
        manifest = readBundleManifest(bundleDir) as Record<string, unknown>;
        check("manifest reads on this runtime", true);
    } catch (err) {
        check("manifest reads on this runtime", false, err instanceof Error ? err.message : String(err));
        return;
    }

    // Format 1 said `mode`; format 2 says `kind`. An old bundle must arrive at
    // the same meaning, and this is the direction with no version gate behind it
    // — a renamed field simply reads as absent, and every gate keyed on it skips
    // in silence. Nothing else in the suite proves the normalisation ran.
    check(`normalises to kind: ${entry.kind}`, manifest.kind === entry.kind, String(manifest.kind));

    // One number downstream: a 0.40.0 bundle says 3, its name for contract 1,
    // and is read as 1 — what the boot log line and `GET /api/meta/contract` say.
    const runtimeBlock = manifest.runtime;
    const contract = typeof runtimeBlock === "object" && runtimeBlock !== null && "contract" in runtimeBlock
        ? runtimeBlock.contract
        : undefined;
    check(`reads as runtime contract v${RUNTIME_CONTRACT_VERSION}`, contract === RUNTIME_CONTRACT_VERSION, String(contract));

    let booted: any;
    try {
        booted = await bootFromBundle({ bundleDir, listen: false, handleSignals: false });
        check("boots", true);
    } catch (err) {
        check("boots", false, err instanceof Error ? err.message : String(err));
        return;
    }

    const get = async (url: string, headers: Record<string, string> = {}) => {
        const res = await booted.app.fetch(new Request(`http://localhost${url}`, { headers }));
        return { status: res.status, body: await res.text() };
    };

    try {
        // Liveness must never touch the database, on any bundle era — an
        // orchestrator killing healthy pods during a database blip is how one
        // slow query becomes a fleet outage.
        check("GET /livez", (await get("/livez")).status === 200);

        if (entry.kind === "backend") {
            check("GET /health", (await get("/health")).status === 200, "a real database round-trip");

            // The identity of a deployed project's schema must not drift under
            // it, and proving that takes an INDEPENDENT computation.
            //
            // `GET /api/meta/schema-version` cannot supply one: `schemaVersionOf`
            // returns the manifest's value verbatim whenever the bundle declares
            // it, and only computes from the tables when it does not. Comparing
            // the endpoint to the manifest therefore compares the manifest to
            // itself and passes on a bundle whose declared version is nonsense —
            // which is exactly what it did here until a deliberately corrupted
            // fixture still went green.
            //
            // So the hash is recomputed from the bundle's own tables with the
            // same function the CLI used at build time: loaded and compiled the
            // way boot loads them, hashed over the descriptors. The manifest's
            // value is the CLI's answer, frozen; this is the runtime's answer,
            // now. If they part company, every deployed bundle's declared
            // schemaVersion is wrong and SDK drift detection has quietly stopped
            // meaning anything.
            const declared = String(manifest.schemaVersion ?? "");
            // `manifest` is parsed JSON, so `entry` is `unknown`. A missing
            // entry must read as "the manifest never said where the tables
            // are", not as a directory named "undefined" holding none.
            const manifestEntry = manifest.entry;
            const tablesEntry = manifestEntry && typeof manifestEntry === "object" && "tables" in manifestEntry
                ? manifestEntry.tables
                : undefined;
            check("manifest names its tables directory", typeof tablesEntry === "string",
                typeof tablesEntry === "string" ? tablesEntry : "entry.tables missing");
            const tablesDir = path.join(bundleDir, typeof tablesEntry === "string" ? tablesEntry : "__no_tables_entry__");
            let descriptors: unknown[] = [];
            try {
                descriptors = compileLoadedSchema(await loadBackendSchema(tablesDir)).descriptors;
            } catch (err) {
                check("tables load from the bundle", false, err instanceof Error ? err.message.split("\n")[0] : String(err));
            }
            const recomputed = computeSchemaVersion(descriptors);
            check("tables load from the bundle", descriptors.length > 0, `${descriptors.length} table(s)`);
            check("schema-version recomputes to the frozen value", recomputed === declared,
                `manifest ${declared || "(none)"} vs recomputed ${recomputed}`);

            // And the endpoint still serves the stamp, which is what an SDK polls.
            const reported = (await get("/api/meta/schema-version")).body;
            check("schema-version endpoint serves it", reported.includes(declared), reported.slice(0, 60));

            // The tables actually loaded, and actually exist — boot creates them
            // additively. A bundle whose schema silently failed to load looks
            // perfectly healthy right up to the first query.
            if (!entry.probe) {
                check("CORPUS names a probe table for this backend fixture", false, entry.dir);
                return;
            }
            const slug = entry.probe.table;
            const authed = await get(`/api/data/${slug}?limit=1`, asService);
            check(`GET /api/data/${slug} as a service`, authed.status === 200,
                `${authed.status} ${authed.body.slice(0, 70)}`);

            // Writes go through the same policy path reads do; a read-only check
            // would miss an INSERT policy that boot failed to create.
            const created = await booted.app.fetch(new Request("http://localhost/api/data/" + slug, {
                method: "POST",
                headers: { ...asService, "content-type": "application/json" },
                body: JSON.stringify(entry.probe.insert())
            }));
            check(`POST /api/data/${slug} as a service`, created.status === 200 || created.status === 201,
                String(created.status));

            // RLS is on and callers are authenticated: an anonymous read is 401
            // regardless of how permissive the row policy is. If this ever
            // returns 200, a runtime upgrade has opened every deployed bundle.
            check(`GET /api/data/${slug} unauthenticated is refused`,
                (await get(`/api/data/${slug}?limit=1`)).status === 401);
        }

        if (entry.indexMarker) {
            const index = await get("/");
            check("serves its index.html", index.body.includes(entry.indexMarker), `${index.status}`);
            // A deep path falls back to the SPA index rather than 404ing, which
            // is what makes client-side routing work at all.
            check("SPA fallback on a deep path",
                (await get("/some/client/route")).body.includes(entry.indexMarker));
        }
    } finally {
        await booted.shutdown?.().catch(() => {});
    }
}

// ── Axis 1: bundle shape ─────────────────────────────────────────────────────
// Every format we have ever shipped, on the driver this checkout has.
for (const entry of CORPUS) {
    const fixtureDir = path.join(CORPUS_DIR, entry.dir);
    console.log(`\n\x1b[1m▸ ${entry.dir}\x1b[0m \x1b[2m${entry.describe}\x1b[0m`);

    if (!fs.existsSync(fixtureDir)) {
        check("fixture exists", false, fixtureDir);
        continue;
    }

    const bundleDir = stage(fixtureDir, entry.dir);
    staged.push(bundleDir);
    await verifyBundle(entry, bundleDir);
}

// ── Axis 2: version skew ─────────────────────────────────────────────────────
await runSkewPass();

for (const dir of staged) fs.rmSync(dir, { recursive: true, force: true });

console.log(failures === 0
    ? `\n\x1b[32m✓ Bundle corpus passed — every shipped bundle shape boots or is refused with the codemod, and ` +
      (DRIVER_SKEW.length > 0
          ? `today's runtime still serves a project carrying any of ${DRIVER_SKEW.join(", ")}.\x1b[0m\n`
          : `no published driver can be carried by a bundle this runtime accepts.\x1b[0m\n`)
    : `\n\x1b[31m✗ ${failures} check(s) failed.\x1b[0m\n`);
process.exit(failures === 0 ? 0 : 1);
