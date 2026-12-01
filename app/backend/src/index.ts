import { Hono } from "hono";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import { getRequestListener } from "@hono/node-server";
import { createServer } from "http";
import path from "path";
import { fileURLToPath } from "url";
import {
    cleanupDevPortFile,
    HonoEnv,
    initializeCorabaseBackend,
    installShutdownHandlers,
    listenWithPortRetry,
    logger,
    overridableSecurityHeaders,
    serveSPA
} from "@corabase/server";
import { createPostgresAdapter, createPostgresDatabaseConnection } from "@corabase/server-postgres";
import { enums, relations, tables } from "./schema.generated.js";
import { env } from "./env.js";
import * as schema from "../schema/index.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ─── App ─────────────────────────────────────────────────────────────
const app = new Hono<HonoEnv>();

const isProduction = env.NODE_ENV === "production";

const allowedOrigins = isProduction
    ? (env.CORS_ORIGINS || env.FRONTEND_URL || "").split(",").map((s: string) => s.trim()).filter(Boolean)
    : [];

app.use("/*", cors({
    origin: (origin) => {
        if (!isProduction) return origin || "*";
        return allowedOrigins.includes(origin) ? origin : null;
    },
    credentials: true
}));

app.use("/*", secureHeaders({
    crossOriginResourcePolicy: "cross-origin",
    crossOriginOpenerPolicy: "same-origin-allow-popups",
    // Sent below, leaving a route's own alone: `no-referrer` would hide the
    // origin Google sign-in checks, and the MCP consent page sends `DENY`.
    referrerPolicy: false,
    xFrameOptions: false
}));
app.use("/*", overridableSecurityHeaders());

// ─── Database ────────────────────────────────────────────────────────
const postgresResources = createPostgresDatabaseConnection(env.DATABASE_URL, undefined, {
    max: env.DB_POOL_MAX,
    idleTimeoutMillis: env.DB_POOL_IDLE_TIMEOUT,
    connectionTimeoutMillis: env.DB_POOL_CONNECT_TIMEOUT
});

// ─── Start ───────────────────────────────────────────────────────────
async function startServer() {
    // 64 KB of request line plus headers, as the Corabase runtime takes, not
    // Node's 16 KB: a vector search's embedding travels in `?vector=`, and
    // 768 dimensions of it are already 17 KB of URL. (The SDK sends a vector
    // search in a POST body; this is for a URL built by hand.)
    const server = createServer({ maxHeaderSize: 64 * 1024 }, getRequestListener(app.fetch));

    // Local disk is what `storage` below falls back to for anything but s3.
    if (isProduction && env.STORAGE_TYPE !== "s3" && !env.FORCE_LOCAL_STORAGE) {
        logger.warn("Using local file storage in production! Uploaded files will be lost if the container restarts. Set FORCE_LOCAL_STORAGE=true to suppress this warning, or set STORAGE_TYPE=s3.");
    }

    // The tables this backend serves, from backend/schema: `index.ts` exports
    // each table and the `defaultRls` its `rls: "inherit"` tables take. They
    // are imported here, not loaded from the directory, so the compiled image
    // serves exactly what `tsc` built; `schemaDir` still tells the schema
    // editor which files an edit in Studio rewrites.
    const { defaultRls, ...servedTables } = schema;
    const backend = await initializeCorabaseBackend({
        tables: Object.values(servedTables),
        defaultRls,
        schemaDir: path.resolve(__dirname, "../schema"),
        functionsDir: path.resolve(__dirname, "../functions"),
        cronsDir: path.resolve(__dirname, "../crons"),
        server,
        app,
        database: createPostgresAdapter({
            connection: postgresResources.db,
            schema: { tables,
enums,
relations },
            adminConnectionString: env.ADMIN_CONNECTION_STRING || env.DATABASE_URL,
            connectionString: postgresResources.connectionString
        }),
        // Users live in the table `backend/schema/users.ts` defines with
        // `defineAuthTable`; nothing here names it.
        auth: {
            jwtSecret: env.JWT_SECRET,
            accessExpiresIn: env.JWT_ACCESS_EXPIRES_IN,
            refreshExpiresIn: env.JWT_REFRESH_EXPIRES_IN,
            google: env.GOOGLE_CLIENT_ID
                ? {
                    clientId: env.GOOGLE_CLIENT_ID,
                    clientSecret: env.GOOGLE_CLIENT_SECRET
                }
                : undefined,
            // Every demo visitor signs in as themselves, with their own email
            // (DemoLoginView), and should be able to change the demo data — the
            // hourly reset puts it back. `editor`, not `admin`: an admin reads
            // the whole users table, which is every other visitor's address.
            defaultRole: "editor",
            allowRegistration: env.ALLOW_REGISTRATION,
            // The refresh token in an HttpOnly cookie, which is where a browser
            // client keeps it by default (`authFlowMode: "cookie"`). Without it
            // the demo app, a browser client, held no session across a reload.
            // CORS above sends `credentials: true`.
            cookieAuth: { sameSite: "Lax" },
            serviceKey: env.CORABASE_SERVICE_KEY,
            email: env.SMTP_HOST
                ? {
                    from: env.SMTP_FROM || `${env.APP_NAME} <noreply@corabase.dev>`,
                    smtp: {
                        host: env.SMTP_HOST,
                        port: env.SMTP_PORT,
                        secure: env.SMTP_SECURE,
                        auth: env.SMTP_USER
                            ? { user: env.SMTP_USER,
pass: env.SMTP_PASS! }
                            : undefined,
                        name: env.SMTP_NAME
                    },
                    appName: env.APP_NAME,
                    resetPasswordUrl: env.FRONTEND_URL
                }
                : undefined
        },
        storage: env.STORAGE_TYPE === "s3"
            ? {
                type: "s3",
                bucket: env.S3_BUCKET!,
                region: env.S3_REGION || "auto",
                accessKeyId: env.S3_ACCESS_KEY_ID || "",
                secretAccessKey: env.S3_SECRET_ACCESS_KEY || "",
                endpoint: env.S3_ENDPOINT,
                forcePathStyle: env.S3_FORCE_PATH_STYLE
            }
            : {
                type: "local",
                basePath: env.STORAGE_PATH || path.resolve(__dirname, "../../uploads")
            },
        // This is the public demo: every visitor edits the same seeded rows, so
        // there is no tenant boundary for a `storageAuthorize` hook to enforce —
        // signed-in users already share all the seeded rows. Storage is ephemeral local disk holding demo images.
        // Real apps should scope access per user instead of setting this.
        storageInsecureAllowAnyAuthenticated: true,
        history: true,
        csrf: isProduction
            ? { origin: allowedOrigins }
            : undefined // dev defaults are applied by server
    });

    // ─── Health check ─────────────────────────────────────────────
    app.get("/health", async (c) => {
        const result = await backend.healthCheck();
        const status = result.healthy ? 200 : 503;
        return c.json({
            status: result.healthy ? "ok" : "degraded",
            latencyMs: result.latencyMs,
            ...(result.details ? { details: result.details } : {})
        }, status);
    });

    // Serve the frontend in production
    if (isProduction) {
        serveSPA(app, { frontendPath: path.resolve(process.cwd(), "../frontend/dist") });
    }

    if (!isProduction) {
        // Dev mode: retry the next port if the current one is in use
        const projectRoot = path.resolve(__dirname, "../..");
        const actualPort = await listenWithPortRetry(server, env.PORT, { portFileDir: projectRoot, serviceKey: env.CORABASE_SERVICE_KEY });

        // Clean up port file on exit (covers all exit paths including graceful shutdown)
        process.on("exit", () => cleanupDevPortFile(projectRoot));

        logger.info(`Server running at http://localhost:${actualPort}`);
    } else {
        server.listen(env.PORT, () => {
            logger.info(`Server running at http://localhost:${env.PORT}`);
        });
    }

    // ─── Graceful Shutdown ───────────────────────────────────────────────
    // Drains HTTP, stops crons, tears down realtime, then closes the pool.
    installShutdownHandlers(backend, {
        onCleanup: () => postgresResources.pool.end()
    });
}

startServer().catch(err => {
    logger.error("Failed to start server", { error: err instanceof Error ? err : new Error(String(err)) });
    process.exit(1);
});

export { app };
