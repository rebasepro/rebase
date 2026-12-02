/**
 * One Corabase server for `corabase-table-move-drill.mts`: a small project
 * served over HTTP until SIGTERM, from a release installed from npm or from
 * this tree's sources.
 *
 *     node tooling/scripts/table-move-drill-runtime.mjs --database-url <url> --port <n> \
 *         --schema <cora|rebase|corabase> [--packages <dir with node_modules/@corabase/server>]
 *
 * Without `--packages` it imports this tree's sources, so run it under tsx
 * (`node --import tsx`). The project: a users table and a `notes` table in the
 * framework's schema (`--schema`, as each release spells it — what an app like
 * Dadaki declares), and a `posts` table in `public`.
 *
 * Prints `[drill-runtime] listening <port>` once it serves, or
 * `[drill-runtime] refused: <message>` and exits 1.
 */
import { createRequire } from "node:module";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const args = process.argv.slice(2);
const flag = (name) => {
    const index = args.indexOf(name);
    return index === -1 ? undefined : args[index + 1];
};
const url = flag("--database-url");
const port = Number(flag("--port"));
const schema = flag("--schema") ?? "corabase";
const packagesDir = flag("--packages");
if (!url || !port) {
    console.error("usage: table-move-drill-runtime.mjs --database-url <url> --port <n> --schema <name> [--packages <dir>]");
    process.exit(2);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const load = async (name, source) => {
    if (packagesDir) return import(pathToFileURL(createRequire(path.join(packagesDir, "package.json")).resolve(name)).href);
    if (source) return import(pathToFileURL(path.join(ROOT, source)).href);
    return import(pathToFileURL(createRequire(path.join(ROOT, "packages/server/package.json")).resolve(name)).href);
};

const server = await load("@corabase/server", "packages/server/src/index.ts");
const schemaApi = await load("@corabase/server/schema", "packages/server/src/schema/index.ts");
const driver = await load("@corabase/server-postgres", "packages/server-postgres/src/index.ts");
const { Hono } = await load("hono");
const { getRequestListener } = await load("@hono/node-server");
const { defineAuthTable, defineTable, col } = schemaApi;

const users = defineAuthTable("users", {
    schema,
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        email: col.text().notNull().unique(),
        displayName: col.text(),
        roles: col.text().array(),
        passwordHash: col.text().private(),
        emailVerified: col.boolean().default(false),
        createdAt: col.timestamp({ withTimezone: true }),
        updatedAt: col.timestamp({ withTimezone: true }).onUpdateNow()
    },
    rls: [
        { name: "users_read_policy", operation: "select", using: `${schema === "rebase" ? "rebase" : "cora"}.uid() IS NULL OR id::text = ${schema === "rebase" ? "rebase" : "cora"}.uid() OR string_to_array(${schema === "rebase" ? "rebase" : "cora"}.roles(), ',') && ARRAY['admin']` },
        { name: "users_write_policy", operations: ["insert", "update", "delete"], roles: ["admin"] }
    ]
});
const notes = defineTable("notes", {
    schema,
    columns: {
        id: col.serial().primaryKey(),
        ownerId: col.text().notNull(),
        body: col.text().notNull()
    },
    rls: [
        { operation: "select", ownerField: "owner_id" },
        { operations: ["insert", "update", "delete"], ownerField: "owner_id" }
    ]
});
const posts = defineTable("posts", {
    columns: {
        id: col.serial().primaryKey(),
        title: col.text().notNull()
    },
    rls: [
        { operation: "select", access: "public" },
        { operations: ["insert", "update", "delete"], roles: ["admin"] }
    ]
});

const app = new Hono();
const http = createServer(getRequestListener(app.fetch));
const connection = driver.createPostgresDatabaseConnection(url);
try {
    const backend = await server.initializeCorabaseBackend({
        app,
        server: http,
        tables: [users, notes, posts],
        database: driver.createPostgresAdapter({ connection: connection.db, connectionString: url }),
        auth: {
            jwtSecret: "table-move-drill-jwt-secret-table-move-drill",
            serviceKey: "table-move-drill-service-key-table-move-drill",
            allowRegistration: true,
            defaultRole: "user"
        },
        cronPersistence: false
    });
    await new Promise((resolve) => http.listen(port, "127.0.0.1", resolve));
    console.log(`[drill-runtime] listening ${port}`);
    const stop = async () => {
        await backend.shutdown(1_000).catch(() => undefined);
        await connection.pool.end().catch(() => undefined);
        process.exit(0);
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
} catch (err) {
    console.log(`[drill-runtime] refused: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
    await connection.pool.end().catch(() => undefined);
    process.exit(1);
}
