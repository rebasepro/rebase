/**
 * Record a database exactly as THIS tree's boot provisions it, Cloud-shaped,
 * as an aged-database baseline for the next release's upgrade test.
 *
 *     TSX_TSCONFIG_PATH=tsconfig.typecheck.json node --import tsx \
 *         tooling/scripts/record-boot-baseline.mts --out <dir>
 *
 * Why a recorder of its own beside `record-project-snapshot.mts`: that one
 * runs the DDL generator, not the boot, as a superuser. The rename from the
 * `cora` schema and roles to `cora` (0.40) is a boot-time migration whose
 * hazards are all about who may do what — a non-superuser owner, roles a
 * control plane created ahead of time, the request and admin roles — so the
 * baseline has to come from that shape:
 *
 * - a superuser makes the owner `app` (LOGIN, no CREATEROLE) and the database,
 *   and pre-creates the framework roles, as Corabase Cloud does at initdb;
 * - `app` then runs this tree's real boot chain (`initializeDriver`,
 *   `ensureTableSchema`, `ensureRlsRuntime`, `ensureTablePolicies`,
 *   `finalizeSecurityPosture`) over a small project: an auth users table with
 *   raw-SQL policies, an owner-scoped table and a public one;
 * - rows are seeded, and so are the things a user writes by hand against the
 *   framework's names: a string-bodied function and a hand-written policy that
 *   call the RLS helpers, and a trigger on the framework's `set_updated_at()`.
 *
 * Writes `roles.sql` (the superuser's part, replayable before the dump),
 * `database.sql` (pg_dump of the database, schema and rows) and
 * `manifest.json`. Run it from the tree whose shape you want to record — a
 * detached worktree of the release commit for an older release.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
// Third-party packages resolve from the server-postgres package, which depends
// on all of them; the repo root does not.
const fromPackage = createRequire(path.join(ROOT, "packages/server-postgres/package.json"));
const load = async (name: string) => import(pathToFileURL(fromPackage.resolve(name)).href);
const { execa } = await load("execa");
const pg = (await load("pg")).default;
const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
const outDir = outIndex === -1 ? undefined : path.resolve(args[outIndex + 1]);
if (!outDir) {
    console.error("usage: record-boot-baseline.mts --out <dir>");
    process.exit(2);
}

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "packages/server-postgres/package.json"), "utf8")) as { version: string };
const { AUTH_SCHEMA_VERSION } = await import(`${ROOT}/packages/server-postgres/src/auth/schema-version.ts`) as { AUTH_SCHEMA_VERSION: number };
const { startPgContainer, stopPgContainer } = await import(`${ROOT}/packages/server-postgres/test/e2e/pg-setup.ts`);
const { createPostgresAdapter, createPostgresDatabaseConnection } = await import(`${ROOT}/packages/server-postgres/src/index.ts`);
const { initializeCorabaseBackend } = await import(`${ROOT}/packages/server/src/index.ts`);
const { Hono } = await import(pathToFileURL(createRequire(path.join(ROOT, "packages/server/package.json")).resolve("hono")).href);
const { createServer } = await import("node:http");
const { BASELINE_TABLES, BASELINE_ROLES_SQL, BASELINE_HANDWRITTEN_SQL, BASELINE_SEED_SQL } =
    await import(`${ROOT}/tooling/scripts/boot-baseline-fixture.mts`);

const container = await startPgContainer();
try {
    const superUrl = new URL(container.connectionString);
    const admin = new pg.Client({ connectionString: superUrl.toString() });
    await admin.connect();
    await admin.query("CREATE ROLE app LOGIN PASSWORD 'app' NOSUPERUSER NOCREATEROLE NOCREATEDB");
    await admin.query("CREATE DATABASE tenant OWNER app");
    await admin.end();

    const tenantSuper = new URL(superUrl.toString());
    tenantSuper.pathname = "/tenant";
    const sup = new pg.Client({ connectionString: tenantSuper.toString() });
    await sup.connect();
    for (const statement of BASELINE_ROLES_SQL) await sup.query(statement);
    await sup.end();

    const appUrl = new URL(tenantSuper.toString());
    appUrl.username = "app";
    appUrl.password = "app";
    const url = appUrl.toString();

    // The whole server boot, not the driver alone: auth, API keys, cron and the
    // other stores create their own internal tables.
    const conn = createPostgresDatabaseConnection(url);
    const backend = await initializeCorabaseBackend({
        app: new Hono(),
        server: createServer(),
        tables: BASELINE_TABLES,
        database: createPostgresAdapter({ connection: conn.db, connectionString: url }),
        auth: { jwtSecret: "baseline-jwt-secret-baseline-jwt-secret", serviceKey: "baseline-service-key-baseline-service-key" }
    });
    await backend.shutdown(1_000).catch(() => undefined);
    await conn.pool.end().catch(() => undefined);

    const app = new pg.Client({ connectionString: url });
    await app.connect();
    for (const statement of BASELINE_SEED_SQL) await app.query(statement);
    for (const statement of BASELINE_HANDWRITTEN_SQL) await app.query(statement);
    await app.end();

    const { stdout } = await execa("docker", [
        "exec", container.containerName, "pg_dump", "-U", "rebase", "-d", "tenant", "--quote-all-identifiers"
    ], { maxBuffer: 64 * 1024 * 1024 });
    // pg_dump 18 brackets the dump with `\restrict <random key>` / `\unrestrict`,
    // which only psql understands and which change on every run.
    const dump = stdout.split("\n").filter(line => !/^\\(un)?restrict /.test(line)).join("\n");

    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "roles.sql"), `${BASELINE_ROLES_SQL.join(";\n\n")};\n`);
    fs.writeFileSync(path.join(outDir, "database.sql"),
        `-- Recorded by tooling/scripts/record-boot-baseline.mts from @corabase/server-postgres v${pkg.version}\n` +
        `-- (auth schema version ${AUTH_SCHEMA_VERSION}). A record of what that release's boot left behind:\n` +
        "-- do not hand-edit.\n\n" + dump);
    fs.writeFileSync(path.join(outDir, "manifest.json"), `${JSON.stringify({
        release: pkg.version,
        authSchemaVersion: AUTH_SCHEMA_VERSION,
        owner: "app",
        database: "tenant",
        recordedWith: "tooling/scripts/record-boot-baseline.mts"
    }, null, 2)}\n`);
    console.log(`[baseline] wrote ${path.relative(process.cwd(), outDir)}`);
} finally {
    await stopPgContainer(container.containerName);
}
