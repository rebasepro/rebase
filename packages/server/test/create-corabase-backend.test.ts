import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { createServer } from "node:http";
import { Hono } from "hono";
import { resetDeprecationWarningsForTests } from "@corabase/common";
import {
    bucket,
    declaredResources,
    resetDeclaredResources,
    type BackendBootstrapper,
    type DataDriver,
    type InitializedDriver
} from "@corabase/types";
import {
    type LegacyCollectionConfig
} from "@corabase/common/migrate";

import {
    createCorabaseBackend,
    defineCron,
    defineFunction,
    getDriver,
    getUser,
    realtimeSocketPath,
    type HonoEnv,
    type CorabaseBackend,
    type CorabaseBackendOptions
} from "../src/index";
import { CronScheduler } from "../src/cron/cron-scheduler";
import { configureJwt, generateAccessToken } from "../src/auth/jwt";
import { _resetCorabaseMock } from "../src/singleton";
import { rateLimit } from "../src/functions";
import { MemoryRateLimitStore } from "../src/auth/rate-limit-store";
import { inertRealtimeProvider } from "./helpers/server-a-g3-realtime";
import { tablesFrom } from "./helpers/tables";

/**
 * `createCorabaseBackend` and the public pieces `initializeCorabaseBackend` is made
 * of, used the way an application would: imported from the package entry, a
 * group mounted on a Hono app of its own, at a path of its own choosing.
 *
 * The contract: building a backend mounts nothing, starts nothing and listens
 * to nothing; every group answers wherever it is mounted, carrying its own auth
 * context; the instance is usable in-process with no HTTP server at all.
 */

const JWT_SECRET = "create-backend-test-secret-0123456789abcdef";

function collection(slug: string, extra: { dataSource?: string } = {}): LegacyCollectionConfig {
    return {
        name: slug,
        slug,
        table: slug,
        properties: { id: { name: "ID", type: "string", isId: "uuid" } },
        ...extra
    };
}

type Identity = { uid: string; roles?: string[] };

/** A driver clone that says who it was scoped for, and which source it came from. */
interface ScopedDriver extends DataDriver {
    source: string;
    scopedFor: string | null;
    countCollection: () => Promise<number>;
}

/** The unscoped driver: its SQL admin records every statement sent through it. */
interface ScopingDriver extends ScopedDriver {
    withAuth: (user: Identity) => Promise<ScopedDriver>;
    admin: { executeSql: jest.Mock<(sql: string) => Promise<Record<string, unknown>[]>> };
}

/** A driver whose scoped clones say who they were scoped for, and which source they came from. */
function scopingDriver(source: string): ScopingDriver {
    const scoped = (user: Identity | null): ScopedDriver => ({
        source,
        scopedFor: user?.uid ?? null,
        fetchCollection: jest.fn(async () => [{ id: "1", source, as: user?.uid ?? null }]),
        fetchOne: jest.fn(async () => undefined),
        save: jest.fn(async () => ({})),
        delete: jest.fn(async () => undefined),
        checkUniqueField: jest.fn(async () => true),
        countCollection: jest.fn(async () => 1)
    });
    return {
        ...scoped(null),
        withAuth: jest.fn(async (user: Identity) => scoped(user)),
        admin: { executeSql: jest.fn(async (_sql: string) => [{ ok: 1 }]) }
    };
}

interface Recorded {
    initConfigs: Record<string, unknown>[];
    schemaCalls: number;
    policyCalls: number;
    websockets: Array<{ path?: string }>;
}

function bootstrapper(rec: Recorded, options: { id?: string; isDefault?: boolean; driver?: DataDriver } = {}): BackendBootstrapper {
    const driver = options.driver ?? scopingDriver(options.id ?? "(default)");
    return {
        type: "postgres",
        id: options.id,
        isDefault: options.isDefault ?? true,
        async initializeDriver(config: unknown): Promise<InitializedDriver> {
            rec.initConfigs.push(config as Record<string, unknown>);
            return { driver, tables: undefined, internals: {}, realtimeProvider: inertRealtimeProvider() };
        },
        async initializeAuth() {
            // Roles are re-read per request, so the repository answers them.
            // The account roles the database holds: only "admin-1" is an administrator.
            const authRepository = { getUserRoleIds: async (uid: string) => (uid === "admin-1" ? ["admin"] : []) };
            return { userService: authRepository, authRepository };
        },
        async ensureTableSchema() {
            rec.schemaCalls++;
            return { applied: 0 };
        },
        async ensureTablePolicies() {
            rec.policyCalls++;
            return { applied: 0 };
        },
        getAdmin: () => ({ executeSql: async () => [] }),
        async initializeWebsockets(_server: unknown, _rt: unknown, _driver: unknown, _config: unknown, _adapter: unknown, limits?: { path?: string }) {
            rec.websockets.push({ path: limits?.path });
        }
    };
}

const recorder = (): Recorded => ({ initConfigs: [], schemaCalls: 0, policyCalls: 0, websockets: [] });

const whoami = defineFunction((app) => {
    app.get("/", (c) => {
        const driver = getDriver(c);
        const scopedFor = driver ? ("scopedFor" in driver ? driver.scopedFor : undefined) : "no driver";
        return c.json({ user: getUser(c)?.uid ?? null, driverScopedFor: scopedFor });
    });
});

const built: CorabaseBackend[] = [];

async function create(extra: Partial<CorabaseBackendOptions> = {}, rec: Recorded = recorder()) {
    const backend = await createCorabaseBackend({
        ...tablesFrom([collection("widgets")]),
        bootstrappers: [bootstrapper(rec)],
        auth: { jwtSecret: JWT_SECRET },
        functions: { whoami },
        cronPersistence: false,
        provision: true,
        ...extra
    });
    built.push(backend);
    return backend;
}

const bearer = async (uid: string, roles: string[] = []) => {
    configureJwt({ secret: JWT_SECRET, accessExpiresIn: "1h" });
    return { headers: { authorization: `Bearer ${await generateAccessToken(uid, roles)}` } };
};

afterEach(async () => {
    while (built.length) await built.pop()!.shutdown(0);
    _resetCorabaseMock();
    jest.restoreAllMocks();
});

describe("one group, mounted alone, at a path of the application's choosing", () => {
    it("functions: getUser and getDriver work inside, scoped to the caller", async () => {
        const backend = await create();
        const app = new Hono<HonoEnv>();
        app.route("/hooks", backend.routes.functions());

        const signedIn = await app.request("/hooks/whoami", await bearer("u-42"));
        expect(signedIn.status).toBe(200);
        expect(await signedIn.json()).toEqual({ user: "u-42", driverScopedFor: "u-42" });

        // Functions are public by default (webhooks), and still get a driver —
        // scoped as an anonymous caller, never the owner's.
        const anonymous = await app.request("/hooks/whoami");
        expect(await anonymous.json()).toMatchObject({ user: null });
    });

    it("functions: the listing names the paths the group is actually mounted at", async () => {
        const backend = await create();
        const app = new Hono<HonoEnv>();
        app.route("/v2/hooks", backend.routes.functions());

        const listed = await (await app.request("/v2/hooks", await bearer("u-1"))).json() as { functions: unknown[] };
        expect(listed.functions).toEqual([{ name: "whoami", endpoint: "/v2/hooks/whoami" }]);
    });

    it("data: authenticates, scopes the driver to the caller, and refuses an anonymous one", async () => {
        const backend = await create();
        const app = new Hono<HonoEnv>();
        app.route("/v2/data", backend.routes.data());

        expect((await app.request("/v2/data/widgets")).status).toBe(401);

        const res = await app.request("/v2/data/widgets", await bearer("u-7"));
        expect(res.status).toBe(200);
        const body = await res.json() as { data: Array<{ as: string }> };
        expect(body.data[0].as).toBe("u-7");
    });

    it("data: routes each collection to its own data source under a parameterised mount", async () => {
        const rec = recorder();
        const backend = await createCorabaseBackend({
            ...tablesFrom([collection("widgets"), collection("events", { dataSource: "analytics" })]),
            bootstrappers: [
                bootstrapper(rec, { id: "(default)", isDefault: true, driver: scopingDriver("main") }),
                bootstrapper(rec, { id: "analytics", isDefault: false, driver: scopingDriver("analytics") })
            ],
            auth: { jwtSecret: JWT_SECRET },
            provision: true
        });
        built.push(backend);
        const app = new Hono<HonoEnv>();
        app.route("/:tenant/data", backend.routes.data());

        const auth = await bearer("u-1");
        const events = await (await app.request("/acme/data/events", auth)).json() as { data: Array<{ source: string }> };
        const widgets = await (await app.request("/acme/data/widgets", auth)).json() as { data: Array<{ source: string }> };

        // The collection path is read from where the group is mounted, so a
        // prefix the group was never told about still routes by collection.
        expect(events.data[0].source).toBe("analytics");
        expect(widgets.data[0].source).toBe("main");
    });

    it("schema: serves the table descriptors, mounted on its own", async () => {
        const backend = await create();
        const app = new Hono<HonoEnv>();
        app.route("/v2/schema", backend.routes.schema());

        expect((await app.request("/v2/schema/tables")).status).toBe(401);
        // An administrator: a person without `schema:read` is described only
        // the tables their roles reach, and "widgets" is admin-only.
        const res = await app.request("/v2/schema/tables", await bearer("admin-1", ["admin"]));
        expect(res.status).toBe(200);
        expect(res.headers.get("etag")).toBeTruthy();
        expect((await res.json() as { slug: string }[]).map(table => table.slug)).toContain("widgets");
    });

    it("refuses a group whose surface is off, by name", async () => {
        const backend = await create({ surfaces: { data: false } });
        expect(() => backend.routes.data()).toThrow(/surfaces: \{ data: false \}/);
    });
});

describe("a function's rateLimit counts in the backend's shared store", () => {
    const invite = defineFunction((app) => {
        app.post("/", rateLimit({ name: "invite", limit: 2, windowMs: 60_000 }), (c) => c.json({ ok: true }));
    });

    it("two replicas sharing a store grant one allowance between them", async () => {
        // What CORABASE_RATE_LIMIT_STORE=sql gives every replica: one store.
        // Counted, because both replicas share this process, and with it the
        // memory a limit falls back to: only the hits prove the store was used.
        const inner = new MemoryRateLimitStore(60_000);
        const hits: string[] = [];
        const store = { hit: (key: string, windowMs: number, limit: number) => { hits.push(key); return inner.hit(key, windowMs, limit); } };
        const replicaA = await create({ functions: { invite }, rateLimit: { store } });
        const replicaB = await create({ functions: { invite }, rateLimit: { store } });
        const post = (backend: CorabaseBackend) => {
            const app = new Hono<HonoEnv>();
            app.route("/hooks", backend.routes.functions());
            return app.request("/hooks/invite", { method: "POST" });
        };

        expect((await post(replicaA)).status).toBe(200);
        expect((await post(replicaB)).status).toBe(200);
        const third = await post(replicaA);
        expect(third.status).toBe(429);
        expect(await third.json()).toMatchObject({ error: { code: "RATE_LIMITED" } });
        expect(hits.filter((k) => k.startsWith("fn:invite:"))).toHaveLength(3);
    });
});

describe("a group mounted alone answers the impersonation and simulation headers itself", () => {
    // `mount()` refused the headers on every route but data, functions and
    // rpc at its base path; a group mounted on its own carried no such guard,
    // so a custom server's storage or admin group answered
    // `x-corabase-impersonate` as the administrator who sent it, under the
    // other user's label. The RPC group runs its calls through the same auth
    // middleware as data, which applies them.
    const HONOURED = new Set(["data", "functions", "rpc"]);
    const ATTEMPTS: Array<[Record<string, string>, string]> = [
        [{ "x-corabase-impersonate": "u-2" }, "IMPERSONATION_UNSUPPORTED"],
        [{ "x-corabase-simulate-role": "customer" }, "SIMULATION_UNSUPPORTED"]
    ];

    it("every group but data, functions and rpc refuses them, wherever it is mounted", async () => {
        const backend = await create({ surfaces: { cron: true, meta: true }, push: true });
        const auth = await bearer("admin-1", ["admin"]);
        let checked = 0;
        for (const name of Object.keys(backend.routes) as Array<keyof typeof backend.routes>) {
            const app = new Hono<HonoEnv>();
            app.route(`/v2/${name}`, backend.routes[name]());
            for (const [header, code] of ATTEMPTS) {
                const res = await app.request(`/v2/${name}/anything`, { headers: { ...auth.headers, ...header } });
                const body = await res.json().catch(() => ({})) as { error?: { code?: string } };
                if (HONOURED.has(name)) {
                    expect([name, body.error?.code]).not.toEqual([name, code]);
                } else {
                    expect([name, res.status, body.error?.code]).toEqual([name, 400, code]);
                }
            }
            checked++;
        }
        expect(checked).toBe(Object.keys(backend.routes).length);
    });
});

describe("building a backend does nothing on its own", () => {
    it("mounts nothing, starts no timer, and adds no process listener", async () => {
        const listeners = process.listenerCount("unhandledRejection");
        const startCron = jest.spyOn(CronScheduler.prototype, "start");
        const rec = recorder();

        const backend = await create({ crons: { nightly: defineCron({ schedule: "0 3 * * *", handler: async () => undefined }) } }, rec);

        expect(process.listenerCount("unhandledRejection")).toBe(listeners);
        expect(startCron).not.toHaveBeenCalled();
        expect(rec.websockets).toEqual([]);

        backend.start();
        backend.start();
        expect(startCron).toHaveBeenCalledTimes(1);
    });

    it("is usable in-process with no HTTP server: fetch, and the client's native planes", async () => {
        const backend = await create();

        const res = await backend.fetch(new Request("http://local/api/functions/whoami"));
        expect(res.status).toBe(200);

        expect(typeof backend.corabase.dataAsAdmin.table).toBe("function");
        expect(typeof backend.corabase.sql).toBe("function");
        expect(backend.corabase.email.isConfigured()).toBe(false);
        // The control plane reaches this backend's own routes in-process.
        const invoked = await backend.corabase.functions?.invoke<{ user: string | null }>("whoami", undefined, { method: "GET" });
        expect(invoked).toMatchObject({ user: "service" });
    });
});

describe("mount", () => {
    it("lays every group out under the base path, as initializeCorabaseBackend does", async () => {
        const backend = await create();
        const app = new Hono<HonoEnv>();
        backend.mount(app, { basePath: "/x/api" });

        expect((await app.request("/x/api/functions/whoami")).status).toBe(200);
        expect((await app.request("/x/api/data/widgets")).status).toBe(401);
        expect((await app.request("/x/api/auth/config")).status).toBe(200);
        // The legacy alias, with its deprecation header.
        const legacy = await app.request("/x/api/cron");
        expect(legacy.headers.get("Deprecation")).toBe("true");
        // An unmatched path under the base answers the JSON envelope.
        const unmatched = await app.request("/x/api/nope");
        expect(unmatched.status).toBe(404);
        expect((await unmatched.json() as { error: { code: string } }).error.code).toBe("NOT_FOUND");
    });
});

describe("attachRealtime", () => {
    it("opens the socket where the SDK dials for the mounted base path", async () => {
        const rec = recorder();
        const backend = await create({}, rec);
        backend.mount(new Hono<HonoEnv>(), { basePath: "/x/api" });

        await backend.attachRealtime(createServer());

        expect(rec.websockets).toEqual([{ path: "/x" }]);
    });

    it("takes an explicit path, and refuses a second attachment", async () => {
        const rec = recorder();
        const backend = await create({}, rec);

        await backend.attachRealtime(createServer(), { path: "/live" });

        expect(rec.websockets).toEqual([{ path: "/live" }]);
        await expect(backend.attachRealtime(createServer())).rejects.toThrow(/already attached/);
    });

    it.each([
        [undefined, "/"],
        ["/api", "/"],
        ["/api/", "/"],
        ["/x/api", "/x"],
        ["/v1", "/"]
    ])("derives the socket path for base path %s as %s", (basePath, expected) => {
        expect(realtimeSocketPath(basePath)).toBe(expected);
    });
});

describe("provision", () => {
    it("`true` creates the collection schema and tells the driver it may change the database", async () => {
        const rec = recorder();
        await create({ provision: true }, rec);

        expect(rec.schemaCalls).toBe(1);
        expect(rec.policyCalls).toBe(1);
        expect(rec.initConfigs[0]).toMatchObject({ provision: true, realtime: { provision: true } });
    });

    it("`false` changes nothing: no collection DDL, and the driver opens without provisioning", async () => {
        const rec = recorder();
        await create({ provision: false }, rec);

        expect(rec.schemaCalls).toBe(0);
        expect(rec.policyCalls).toBe(0);
        expect(rec.initConfigs[0]).toMatchObject({ provision: false, realtime: { provision: false } });
    });

    /** Every statement the backend sent through its driver's SQL admin, in order. */
    const sqlSentThrough = (driver: ScopingDriver): string[] =>
        driver.admin.executeSql.mock.calls.map(call => String(call[0]));
    const SCHEMA_CHANGE = /^\s*(CREATE|ALTER|DROP|GRANT|REVOKE|COMMENT|DO)\b/i;

    /**
     * The framework's own tables, a write that carries an Idempotency-Key (whose
     * table is made on first use), the job queue and its function, and the
     * hourly token sweep, whose claims table is made on its first tick:
     * everything that used to run DDL whatever `provision` said.
     */
    async function bootAndWrite(provision: boolean): Promise<string[]> {
        const driver = scopingDriver("(default)");
        const withSweep: BackendBootstrapper = {
            ...bootstrapper(recorder(), { driver }),
            async initializeAuth() {
                const authRepository = { getUserRoleIds: async () => [], deleteExpiredTokens: async () => 0 };
                return { userService: authRepository, authRepository };
            }
        };
        const backend = await create({
            provision,
            bootstrappers: [withSweep],
            cronPersistence: true,
            jobs: { enabled: true, tasks: {} }
        });
        backend.start();
        const app = new Hono<HonoEnv>();
        app.route("/data", backend.routes.data());
        const headers = { ...(await bearer("u-1")).headers, "content-type": "application/json", "idempotency-key": "k-1" };
        const res = await app.request("/data/widgets", { method: "POST", headers, body: JSON.stringify({}) });
        expect(res.status).toBe(201);
        // The sweep's first tick is started, not awaited, by `start()`.
        await new Promise(resolve => setTimeout(resolve, 50));
        return sqlSentThrough(driver);
    }

    it("`false` sends no schema change anywhere — the framework's own tables and a first-use table included", async () => {
        const sent = await bootAndWrite(false);

        expect(sent.filter(statement => SCHEMA_CHANGE.test(statement))).toEqual([]);
        // It still reads: what is missing is found out at boot, not at the first request.
        expect(sent.some(statement => /corabase\.api_keys|"corabase"\."idempotency_keys"/.test(statement))).toBe(true);
    });

    it("`true` makes them — the observation point above is not blind", async () => {
        const sent = await bootAndWrite(true);

        expect(sent.some(statement => /CREATE TABLE IF NOT EXISTS corabase\.api_keys/.test(statement))).toBe(true);
        expect(sent.some(statement => /CREATE TABLE IF NOT EXISTS "corabase"\."idempotency_keys"/.test(statement))).toBe(true);
        expect(sent.some(statement => /CREATE TABLE IF NOT EXISTS corabase\.jobs/.test(statement))).toBe(true);
        expect(sent.some(statement => /CREATE TABLE IF NOT EXISTS corabase\.cron_claims/.test(statement))).toBe(true);
    });

    it("a part can be left to another process", async () => {
        const rec = recorder();
        await create({ provision: { tables: false, realtime: false } }, rec);

        expect(rec.schemaCalls).toBe(0);
        expect(rec.initConfigs[0]).toMatchObject({ provision: true, realtime: { provision: false } });
    });

    it("is a decision the caller has to make", async () => {
        // Deliberately invalid: a JavaScript caller can leave out the required `provision`, and the guard must refuse it.
        const withoutProvision = { bootstrappers: [bootstrapper(recorder())] } as CorabaseBackendOptions;
        await expect(createCorabaseBackend(withoutProvision))
            .rejects.toThrow(/needs `provision`/);
    });
});

describe("a bucket's deprecated `prefix`", () => {
    afterEach(() => resetDeclaredResources());

    it("is still accepted, and the backend warns once per bucket that sets it, naming the replacement", async () => {
        resetDeprecationWarningsForTests();
        const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
        bucket("media", { engine: "s3", prefix: "tenant-a/" });
        bucket("avatars", { engine: "s3" });

        await create();
        await create();

        // Carried into the graph as before: the control plane records it.
        expect(declaredResources("bucket").find(r => r.key === "media")?.options.prefix).toBe("tenant-a/");
        const lines = warn.mock.calls.map(call => String(call[0])).filter(line => line.includes("Deprecated"));
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('bucket("media") sets `prefix`');
        expect(lines[0]).toContain("S3_BUCKET__<KEY>");
        expect(lines[0]).toContain("`storagePath`");
    });
});
