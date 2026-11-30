import { describe, expect, it, beforeEach, afterEach, jest } from "@jest/globals";
import { Hono } from "hono";
import fs from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import type { BackendBootstrapper, DataDriver, InitializedDriver } from "@corabase/types";
import type { LegacyCollectionConfig } from "@corabase/common/migrate";

import { initializeCorabaseBackend, type CorabaseBackendConfig } from "../src/init";
import type { HonoEnv } from "../src/api/types";
import { configureJwt, generateAccessToken } from "../src/auth/jwt";
import { _resetCorabaseMock } from "../src/singleton";
import { defineFunction } from "../src/functions/define-function";
import { getSignal } from "../src/functions/context";
import { tablesFrom } from "./helpers/tables";

/**
 * The operational contract of the `/api/functions` mount, asserted through the
 * real `initializeCorabaseBackend` wiring rather than through the shapes of the
 * middleware list.
 *
 * `test/fixtures` is used as the functions directory on purpose: it holds no
 * top-level `.ts`/`.js` file, so it is what a directory of functions looks like
 * when every one of them fails to import — the case that used to unmount the
 * whole router.
 */

function collection(slug: string): LegacyCollectionConfig {
    return {
        name: slug,
        slug,
        table: slug,
        properties: { id: { name: "ID", type: "string", isId: "uuid" } }
    };
}

/** The unscoped driver: it answers a health check and hands out RLS-scoped clones. */
interface ScopingDriver extends DataDriver {
    healthCheck: () => Promise<{ healthy: boolean; latencyMs: number }>;
    withAuth: (user: { uid: string }) => Promise<DataDriver>;
}

/** @param withAuth how RLS scoping behaves — resolving, or wedged. */
function stubDriver(withAuth: "resolves" | "hangs"): ScopingDriver {
    const scoped: DataDriver = {
        fetchCollection: jest.fn(async () => [] as Record<string, unknown>[]),
        fetchOne: jest.fn(async () => undefined),
        save: jest.fn(async () => ({})),
        delete: jest.fn(async () => undefined),
        checkUniqueField: jest.fn(async () => true)
    };
    return {
        ...scoped,
        healthCheck: jest.fn(async () => ({ healthy: true, latencyMs: 1 })),
        // Wedged only for request-time scoping: boot scopes the admin data
        // plane as `service` before any request exists, and a driver that
        // hangs there never finishes booting at all.
        withAuth: jest.fn(async (user: { uid: string }) => {
            if (withAuth === "hangs" && user.uid !== "service") {
                await new Promise(() => { /* a wedged connection never answers */ });
            }
            return scoped;
        })
    };
}

function fakeBootstrapper(driver: DataDriver): BackendBootstrapper {
    return {
        type: "fake",
        isDefault: true,
        async initializeDriver(): Promise<InitializedDriver> {
            return { driver, tables: undefined, internals: {} };
        }
    };
}

/** A directory with no loadable function files — only subdirectories. */
const EMPTY_FUNCTIONS_DIR = path.join(__dirname, "fixtures");
// The listing at GET /api/functions requires a resolved identity. This fixture
// has no auth repository to hang a service key on, and configures no JWT of
// its own, so configure one here and mint a token the middleware will verify.
const asUser = async () => {
    configureJwt({ secret: "functions-mount-test-secret-key-that-is-32-chars!", accessExpiresIn: "1h" });
    return { headers: { authorization: `Bearer ${await generateAccessToken("u1", [])}` } };
};

async function boot(extra: Partial<CorabaseBackendConfig> = {}, mode: "resolves" | "hangs" = "resolves") {
    const app = new Hono<HonoEnv>();
    await initializeCorabaseBackend({
        app,
        server: createServer(),
        ...tablesFrom([collection("widgets")]),
        functionsDir: EMPTY_FUNCTIONS_DIR,
        bootstrappers: [fakeBootstrapper(stubDriver(mode))],
        ...extra
    });
    return app;
}

const originalNodeEnv = process.env.NODE_ENV;
let warn: ReturnType<typeof jest.spyOn>;

beforeEach(() => {
    process.env.NODE_ENV = "test";
    warn = jest.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
    _resetCorabaseMock();
    process.env.NODE_ENV = originalNodeEnv;
    jest.restoreAllMocks();
});

describe("the functions router is mounted for the directory, not for the functions in it", () => {
    it("still answers when nothing loaded, and says how many files were skipped", async () => {
        const app = await boot();

        // Mounting on `loadedFunctions.length > 0` meant three files sharing
        // one import that throws on a missing env var took the entire surface
        // with them: /api/functions 404ed, and `cora cloud debug` read that
        // 404 as "this build shipped no functions". An empty list is the
        // honest answer, and it is a debuggable one.
        const res = await app.request("/api/functions", await asUser());
        expect(res.status).toBe(200);

        const body = await res.json() as { functions: unknown[]; skipped?: number; note?: string };
        expect(body.functions).toEqual([]);
        // Every subdirectory of `test/fixtures` is reported rather than silently
        // dropped. Counted from the directory rather than written as a literal:
        // it was `2`, and adding one unrelated fixture directory elsewhere in the
        // suite failed this test with a number that said nothing about the
        // behaviour it is guarding.
        const subdirectories = fs.readdirSync(EMPTY_FUNCTIONS_DIR, { withFileTypes: true })
            .filter(entry => entry.isDirectory() && !entry.name.startsWith(".")).length;
        expect(subdirectories).toBeGreaterThan(0);
        expect(body.skipped).toBe(subdirectories);
        expect(body.note).toMatch(/see the server log/);

        expect(warn.mock.calls.flat().join(" ")).toMatch(/no functions loaded/);
    });

    it("installs the unhandled-rejection guard while booting", async () => {
        // Wiring only — the handler's own behaviour is pinned in
        // `process-safety.test.ts`. Without this call, one fire-and-forget
        // promise in a function file ends a process shared by other tenants.
        await boot();
        expect(process.listenerCount("unhandledRejection")).toBeGreaterThan(0);
    });
});

describe("anonymous rate limiting on the functions router", () => {
    it("bounds anonymous callers, and honours `rateLimit.anonymousFunctions`", async () => {
        const app = await boot({ rateLimit: { windowMs: 60_000, anonymousFunctions: 2 } });

        // The bucket sits in front of the router, so it answers before the
        // listing's own identity guard does: two anonymous calls reach the
        // guard (401), the third never gets that far.
        expect((await app.request("/api/functions")).status).toBe(401);
        expect((await app.request("/api/functions")).status).toBe(401);

        // The bucket used to be hardcoded off (`anonymous: null`) with no
        // override — so the one router that is public by default was also the
        // one with no ceiling on anonymous work.
        expect((await app.request("/api/functions")).status).toBe(429);
    });

    it("leaves the bucket off when asked explicitly", async () => {
        const app = await boot({ rateLimit: { windowMs: 60_000, anonymousFunctions: null } });

        for (let i = 0; i < 5; i++) {
            expect((await app.request("/api/functions")).status).toBe(401);
        }
    });
});

describe("request timeout on the functions router", () => {
    it("answers 504 instead of holding the socket forever", async () => {
        // A wedged driver hangs RLS scoping inside the auth middleware — the
        // same shape as a handler awaiting a fetch that never settles, and the
        // reason the timeout sits in FRONT of auth rather than behind it.
        const app = await boot({ functionsTimeoutMs: 50 }, "hangs");

        const res = await app.request("/api/functions");
        expect(res.status).toBe(504);
        const error = (await res.json() as { error: { code: string; message: string } }).error;
        expect(error.code).toBe("FUNCTION_TIMEOUT");
        // The caller learns which setting to raise, not only that it timed out.
        expect(error.message).toContain("CORABASE_FUNCTIONS_TIMEOUT_MS");
    });

    it("holds a function to the timeout it declares, with the server-wide one switched off", async () => {
        // Mounted whatever the server-wide setting: `0` once meant no
        // timeout middleware at all, and a function's own would have had
        // nothing to declare itself to.
        const slow = defineFunction((fn) => {
            fn.get("/", async (c) => {
                await new Promise(resolve => setTimeout(resolve, 2_000).unref());
                return c.json({ ok: true, aborted: getSignal(c).aborted });
            });
        }, { timeoutMs: 40 });
        const app = await boot({ functionsDir: undefined, functions: { slow }, functionsTimeoutMs: 0 });

        const res = await app.request("/api/functions/slow");
        expect(res.status).toBe(504);
        const error = (await res.json() as { error: { code: string; details: Record<string, unknown> } }).error;
        expect(error.code).toBe("FUNCTION_TIMEOUT");
        expect(error.details).toMatchObject({ timeoutMs: 40, source: "function", declaredMs: 40 });
    });
});
