import { describe, expect, it, afterEach, beforeEach, jest } from "@jest/globals";
import { Hono } from "hono";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import type { BackendBootstrapper, DataDriver, InitializedDriver } from "@corabase/types";
import type { LegacyCollectionConfig } from "@corabase/common/migrate";
import type { HonoEnv } from "../src/api/types";
import type { CorabaseAuthConfig } from "../src/backend/options";
import { fakeDataDriver } from "./helpers/server-a-fakes";

import { initializeCorabaseBackend } from "../src/init";
import { generateAccessToken } from "../src/auth/jwt";
import { tablesFrom } from "./helpers/tables";

/**
 * Who may reach cron, logs and backups on a backend whose DATA is public.
 *
 * `auth.requireAuth: false` is the documented setting for a public website
 * reading its own backend — it hands row-level authorization to Postgres RLS
 * and stops demanding a token on `/api/data`. It used to also decide whether
 * the admin surfaces were gated at all, so taking that advice quietly mounted
 * the cron trigger, the log reader and the backup routes for anyone who could
 * reach the service. Only a `warn` at boot said so.
 *
 * These tests pin the two halves apart: a public data plane stays public, and
 * the admin surfaces are gated whenever authentication exists to gate them
 * with — including for the `rk_` admin keys that schedulers call cron with.
 */

/** The roles each account a test mints a token for holds in the account store. */
const TEST_ACCOUNT_ROLES: Record<string, string[]> = { "admin-1": ["admin"], "editor-1": ["editor"] };

const JWT_SECRET = "admin-surfaces-gate-test-secret-1234567890";
const CRONS_DIR = path.join(__dirname, "fixtures", "crons");

const ADMIN_API_KEY = "rk_admin_key_used_by_the_scheduler";
const SERVICE_API_KEY = "rk_non_admin_service_key";

function hash(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

function apiKeyRow(token: string, admin: boolean): Record<string, unknown> {
    return {
        id: admin ? "key-admin" : "key-service",
        name: admin ? "scheduler" : "service",
        key_prefix: token.slice(0, 11),
        key_hash: hash(token),
        permissions: [],
        admin,
        rate_limit: null,
        created_by: "test",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
        last_used_at: null,
        expires_at: null,
        revoked_at: null
    };
}

function collection(slug: string): LegacyCollectionConfig {
    return {
        name: slug,
        slug,
        table: slug,
        properties: {
            id: { name: "ID", type: "string", isId: "uuid" }
        }
    };
}

/**
 * A driver that answers just enough SQL for the API key store: the lookup by
 * key hash. Everything else (DDL, cron bookkeeping) answers no rows.
 */
function stubDriver(): DataDriver {
    const keys = new Map<string, Record<string, unknown>>([
        [hash(ADMIN_API_KEY), apiKeyRow(ADMIN_API_KEY, true)],
        [hash(SERVICE_API_KEY), apiKeyRow(SERVICE_API_KEY, false)]
    ]);

    return fakeDataDriver({
        fetchCollection: async () => [],
        count: async () => 0,
        checkUniqueField: async () => true,
        admin: {
            executeSql: async (sql: string, options?: { params?: unknown[] }) => {
                if (sql.includes("corabase.api_keys") && sql.includes("key_hash = $1")) {
                    const row = keys.get(String(options?.params?.[0]));
                    return row ? [row] : [];
                }
                return [];
            }
        }
    });
}

const bootstrapper: BackendBootstrapper = {
    type: "fake",
    isDefault: true,
    async initializeDriver(): Promise<InitializedDriver> {
        return { driver: stubDriver(), tables: [], internals: {} };
    },
    // Enough for the built-in auth adapter to be constructed. Nothing in these
    // tests logs in — the JWTs are minted directly.
    async initializeAuth() {
        // The live roles the built-in adapter reads per request, as the
        // data routes do: each test account holds the role its token names.
        const authRepository = { getUserRoleIds: async (uid: string) => TEST_ACCOUNT_ROLES[uid] ?? [] };
        return { userService: authRepository, authRepository };
    }
};

type Boot = { app: Hono<HonoEnv>; stop: () => void };

async function boot(auth: CorabaseAuthConfig | undefined): Promise<Boot> {
    const app = new Hono<HonoEnv>();
    const backend = await initializeCorabaseBackend({
        app,
        // Never listened on: the backend only attaches its websocket to it.
        server: createServer(),
        ...tablesFrom([collection("jobs")]),
        cronsDir: CRONS_DIR,
        cronPersistence: false,
        bootstrappers: [bootstrapper],
        ...(auth ? { auth } : {})
    });
    return {
        app,
        // The scheduler holds timers; jest would otherwise not exit.
        stop: () => backend.cronScheduler?.stop()
    };
}

/** The configuration this is all about: public data, real auth. */
const publicDataPlane: CorabaseAuthConfig = {
    requireAuth: false,
    jwtSecret: JWT_SECRET
};

const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

const started: Boot[] = [];
async function bootTracked(auth: CorabaseAuthConfig | undefined): Promise<Hono<HonoEnv>> {
    const b = await boot(auth);
    started.push(b);
    return b.app;
}

afterEach(() => {
    while (started.length) started.pop()!.stop();
    jest.restoreAllMocks();
});

describe("admin surfaces on a backend with a public data plane", () => {
    it.each([
        ["cron", "/api/cron"],
        ["logs", "/api/logs?limit=1"],
        ["backups", "/api/admin/backups"]
    ])("answers 401 to an unauthenticated %s request", async (_surface, url) => {
        const app = await bootTracked(publicDataPlane);

        expect((await app.request(url)).status).toBe(401);
    });

    it("still lets an admin JWT through", async () => {
        const app = await bootTracked(publicDataPlane);
        const token = await generateAccessToken("admin-1", ["admin"]);

        expect((await app.request("/api/cron", bearer(token))).status).toBe(200);
    });

    it("refuses a signed-in non-admin with 403, not 401", async () => {
        const app = await bootTracked(publicDataPlane);
        const token = await generateAccessToken("editor-1", ["editor"]);

        expect((await app.request("/api/cron", bearer(token))).status).toBe(403);
    });

    it("lets an `rk_` admin API key through — the path schedulers call cron with", async () => {
        // The gate registers the API-key pre-auth ahead of the JWT check. Get
        // that order wrong and an `rk_` token is parsed as a JWT, fails, and
        // every scheduled job stops firing with a 401 nobody is watching for.
        const app = await bootTracked(publicDataPlane);

        expect((await app.request("/api/cron", bearer(ADMIN_API_KEY))).status).toBe(200);
    });

    it("refuses a non-admin `rk_` key with 403", async () => {
        const app = await bootTracked(publicDataPlane);

        expect((await app.request("/api/cron", bearer(SERVICE_API_KEY))).status).toBe(403);
    });

    it("leaves the data plane anonymous — that is what requireAuth: false buys", async () => {
        const app = await bootTracked(publicDataPlane);

        expect((await app.request("/api/data/jobs")).status).toBe(200);
    });

    it("serves the project contract, gated, instead of 404ing it", async () => {
        // `/contract` is only mounted when there is a gate to put on it, so it
        // used to disappear on exactly these deployments — taking typed client
        // generation with it.
        const app = await bootTracked(publicDataPlane);
        const token = await generateAccessToken("admin-1", ["admin"]);

        expect((await app.request("/api/meta/contract")).status).toBe(401);
        expect((await app.request("/api/meta/contract", bearer(token))).status).toBe(200);
    });
});

describe("admin surfaces when there is no authentication at all", () => {
    it.each([
        ["cron", "/api/cron"],
        ["logs", "/api/logs?limit=1"],
        ["backups", "/api/admin/backups"]
    ])("refuses %s with 501 rather than serving it open", async (_surface, url) => {
        // Nothing to check a caller against, so there is no request this server
        // can honour here. It used to serve them to anyone with a `warn` at boot
        // as the only defence.
        const app = await bootTracked(undefined);

        const res = await app.request(url);

        expect(res.status).toBe(501);
        expect((await res.json() as { error: { code: string } }).error.code)
            .toBe("ADMIN_SURFACE_UNAVAILABLE");
    });

    it("refuses a caller holding a token just the same — there is nothing to verify it against", async () => {
        const app = await bootTracked(undefined);

        const res = await app.request("/api/cron", bearer("anything-at-all"));

        expect(res.status).toBe(501);
    });

    it("names the fix, in the response and at boot", async () => {
        // A bare 404 or 401 here reads as a broken route or a bad token, and
        // gets debugged as one. Both messages say which switch is missing.
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {});

        const app = await bootTracked(undefined);
        const body = await (await app.request("/api/logs?limit=1")).json();

        expect((body as { error: { message: string } }).error.message).toMatch(/auth\.jwtSecret/);
        expect(warn.mock.calls.flat().join(" ")).toMatch(/mounted but DISABLED/);
    });

    it("is a different answer from the data plane's", async () => {
        // With no auth config at all, `requireAuth` defaults to true and the
        // data API answers 401 — "show me a token". The admin surfaces cannot
        // say that honestly, because no token would help, so they say 501.
        const app = await bootTracked(undefined);

        expect((await app.request("/api/data/jobs")).status).toBe(401);
        expect((await app.request("/api/cron")).status).toBe(501);
    });
});

/**
 * The contract and the private API docs are admin surfaces, and "admin" is read
 * off the database, not off the token — as every other admin surface reads it.
 *
 * Both were gated by `createRequireAuth` without the live checks, so a demoted
 * admin, or one who had signed out everywhere, kept reading "a full map of the
 * schema, including tables no security rule would ever expose" for the rest of
 * the token's hour, while cron, logs and backups refused them.
 */
describe("the contract and the private docs read admin live", () => {
    const liveBootstrapper: BackendBootstrapper = {
        ...bootstrapper,
        async initializeAuth() {
            const authRepository = {
                getUserRoleIds: async (uid: string) => (uid === "admin-1" || uid === "signed-out-1" ? ["admin"] : ["editor"]),
                getTokensValidAfter: async (uid: string) => (uid === "signed-out-1" ? new Date(Date.now() + 60_000) : null)
            };
            return { userService: authRepository, authRepository };
        }
    };

    async function bootLive(): Promise<Hono<HonoEnv>> {
        const app = new Hono<HonoEnv>();
        const backend = await initializeCorabaseBackend({
            app,
            server: createServer(),
            ...tablesFrom([collection("jobs")]),
            cronsDir: CRONS_DIR,
            cronPersistence: false,
            bootstrappers: [liveBootstrapper],
            enableSwagger: false,
            auth: publicDataPlane
        });
        started.push({ app, stop: () => backend.cronScheduler?.stop() });
        return app;
    }

    it.each([
        ["the contract", "/api/meta/contract"],
        ["the private docs", "/api/docs"],
        ["cron, for comparison", "/api/cron"]
    ])("refuses %s to a token that still claims admin for a user who no longer is", async (_surface, url) => {
        const app = await bootLive();
        const token = await generateAccessToken("demoted-1", ["admin"]);

        expect((await app.request(url, bearer(token))).status).toBe(403);
    });

    it.each([
        ["the contract", "/api/meta/contract"],
        ["the private docs", "/api/docs"]
    ])("refuses %s to a token issued before its user signed out everywhere", async (_surface, url) => {
        const app = await bootLive();
        const token = await generateAccessToken("signed-out-1", ["admin"]);

        const res = await app.request(url, bearer(token));

        expect(res.status).toBe(401);
        expect((await res.json() as { error: { code: string } }).error.code).toBe("SESSION_REVOKED");
    });

    it.each([
        ["the contract", "/api/meta/contract"],
        ["the private docs", "/api/docs"]
    ])("serves %s to a current admin", async (_surface, url) => {
        const app = await bootLive();
        const token = await generateAccessToken("admin-1", ["admin"]);

        expect((await app.request(url, bearer(token))).status).toBe(200);
    });
});

describe("a backup download link, through the real admin gates", () => {
    // The link stands in for the admin's header on one request, so it has to
    // be answered ahead of every gate on `/api/admin/*` — the auth adapter's
    // own admin routers authenticate everything under that prefix before the
    // backups surface's gate is reached. A unit test of the backup routes
    // alone mounts neither.
    const DUMP = "rebase-app-20260714T030000Z.dump";
    let dir: string;
    const previous = process.env.BACKUP_DESTINATION;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), "admin-gate-backup-"));
        fs.writeFileSync(path.join(dir, DUMP), "PGDMP-bytes");
        process.env.BACKUP_DESTINATION = dir;
    });
    afterEach(() => {
        fs.rmSync(dir, { recursive: true, force: true });
        if (previous === undefined) delete process.env.BACKUP_DESTINATION;
        else process.env.BACKUP_DESTINATION = previous;
    });

    /** Roles read live, as the admin gates read them: `admin-1` is an admin. */
    async function bootWithBackups(): Promise<Hono<HonoEnv>> {
        const app = new Hono<HonoEnv>();
        const backend = await initializeCorabaseBackend({
            app,
            server: createServer(),
            ...tablesFrom([collection("jobs")]),
            cronsDir: CRONS_DIR,
            cronPersistence: false,
            bootstrappers: [{
                ...bootstrapper,
                async initializeAuth() {
                    const authRepository = {
                        getUserRoleIds: async (uid: string) => (uid === "admin-1" ? ["admin"] : ["editor"]),
                        getTokensValidAfter: async () => null
                    };
                    return { userService: authRepository, authRepository };
                }
            }],
            enableSwagger: false,
            auth: publicDataPlane
        });
        started.push({ app, stop: () => backend.cronScheduler?.stop() });
        return app;
    }

    it("opens the one backup without a header, and nothing else", async () => {
        const app = await bootWithBackups();
        const token = await generateAccessToken("admin-1", ["admin"]);
        const key = path.join(dir, DUMP);

        expect((await app.request("/api/admin/backups/download-url", {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ key })
        })).status).toBe(401);

        const minted = await app.request("/api/admin/backups/download-url", {
            method: "POST",
            headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
            body: JSON.stringify({ key })
        });
        expect(minted.status).toBe(200);
        const link = await minted.json() as { url: string; token: string };
        expect(link.url.startsWith("/api/admin/backups/download?")).toBe(true);

        const res = await app.request(link.url);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("PGDMP-bytes");

        // The link is not a credential anywhere else under /api/admin.
        expect((await app.request(`/api/admin/backups?token=${encodeURIComponent(link.token)}`)).status).toBe(401);
        expect((await app.request("/api/admin/backups", bearer(link.token))).status).toBe(401);
        expect((await app.request("/api/cron", bearer(link.token))).status).toBe(401);
    });
});
