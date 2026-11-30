/**
 * Boot THIS tree's whole server once against a database, over the baseline
 * project (`boot-baseline-fixture.mts`), and exit: 0 when the boot came up,
 * 1 with the error when it refused.
 *
 *     TSX_TSCONFIG_PATH=tsconfig.typecheck.json node --import tsx \
 *         tooling/scripts/boot-against.mts --database-url <url>
 *
 * Copied into an older tree (a detached worktree of a release commit), it is
 * how `cora-schema-drill.mts` runs that release's boot against a database the
 * current one moved, and back.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const urlIndex = args.indexOf("--database-url");
const url = urlIndex === -1 ? undefined : args[urlIndex + 1];
if (!url) {
    console.error("usage: boot-against.mts --database-url <url>");
    process.exit(2);
}

const { createPostgresAdapter, createPostgresDatabaseConnection } = await import(`${ROOT}/packages/server-postgres/src/index.ts`);
const { initializeCorabaseBackend } = await import(`${ROOT}/packages/server/src/index.ts`);
const { Hono } = await import(pathToFileURL(createRequire(path.join(ROOT, "packages/server/package.json")).resolve("hono")).href);
const { createServer } = await import("node:http");
const { BASELINE_TABLES } = await import(`${ROOT}/tooling/scripts/boot-baseline-fixture.mts`);

const connection = createPostgresDatabaseConnection(url);
try {
    const backend = await initializeCorabaseBackend({
        app: new Hono(),
        server: createServer(),
        tables: BASELINE_TABLES,
        database: createPostgresAdapter({ connection: connection.db, connectionString: url }),
        auth: { jwtSecret: "boot-against-jwt-secret-boot-against-jwt", serviceKey: "boot-against-service-key-boot-against-k" },
        cronPersistence: false
    });
    await backend.shutdown(1_000).catch(() => undefined);
    console.log("[boot-against] booted");
    process.exitCode = 0;
} catch (err) {
    console.error(`[boot-against] refused: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
} finally {
    await connection.pool.end().catch(() => undefined);
}
setTimeout(() => process.exit(), 500).unref();
