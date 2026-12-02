import { describe, it, expect } from "@jest/globals";
/**
 * That live schema editing is actually reachable from a booted backend.
 *
 * The routes are unit-tested elsewhere; what this pins is the wiring, which is
 * the half that silently does not exist. A feature mounted behind a condition
 * nobody re-checks is how the schema editor ended up dev-only in the first
 * place.
 *
 * Two things worth asserting here and nowhere else:
 *
 * - it is mounted **outside** the `NODE_ENV=production` gate that the
 *   source-only editor sits behind, because the question is whether a
 *   repository exists, not whether this is production;
 * - it is behind the admin gate, like every other admin surface. A route that
 *   rewrites a schema and commits to a repository is not one to leave open.
 *
 * Both are asserted through the gate's own 401 rather than by reaching past it:
 * getting a 401 instead of a 404 proves the route exists and is protected, and
 * that is precisely the pair this file is for.
 */
import { Hono } from "hono";
import { createServer } from "node:http";
import type { BackendBootstrapper } from "@corabase/types";
import type { LegacyCollectionConfig } from "@corabase/common/migrate";
import type { HonoEnv } from "../src/api/types";
import { fakeDataDriver } from "./helpers/server-a-fakes";
import * as os from "os";
import * as path from "path";
import * as fs from "fs";
import { initializeCorabaseBackend } from "../src/init";
import { tablesFrom } from "./helpers/tables";

const JWT_SECRET = "live-schema-mount-test-secret-1234567890";

function collection(slug: string): LegacyCollectionConfig {
    return {
        name: slug,
        slug,
        table: slug,
        properties: { id: { name: "ID", type: "string", isId: "uuid" } }
    };
}

/**
 * A driver that answers enough for a boot and **cannot plan schema changes** —
 * which is the point: it stands in for a custom driver, and proves the
 * capability is detected structurally rather than assumed.
 */
const bootstrapper: BackendBootstrapper = {
    type: "fake",
    isDefault: true,
    async initializeDriver() {
        return {
            // `type` and `registry` are not `DataDriver` members; the backend
            // looks for a registry structurally, so it is carried alongside.
            driver: Object.assign(fakeDataDriver({
                fetchCollection: async () => [],
                admin: { executeSql: async () => [] }
            }), { type: "fake", registry: { get: () => undefined, getCollections: () => [] } }),
            tables: [],
            internals: {}
        };
    },
    // Enough for the built-in auth adapter to be constructed; nothing here
    // logs in.
    async initializeAuth() {
        return { userService: {}, authRepository: {} };
    }
};

/** Long enough for the boot-time length check, and constant so tests can send it. */
const SERVICE_KEY = "test-service-key-for-live-schema-mounting-0123456789";

async function boot(collectionsDir: string | undefined) {
    const app = new Hono<HonoEnv>();
    const backend = await initializeCorabaseBackend({
        app,
        server: createServer(),
        ...tablesFrom([collection("posts")]),
        cronPersistence: false,
        bootstrappers: [bootstrapper],
        ...(collectionsDir ? { schemaDir: collectionsDir } : {}),
        auth: { requireAuth: false, jwtSecret: JWT_SECRET, serviceKey: SERVICE_KEY }
    });
    return {
        app,
        stop: () => backend.cronScheduler?.stop()
    };
}

/**
 * These boot a whole backend, and jest's default 5s is not a timeout for that —
 * it is a coin flip once the suites run in parallel. See the same constant in
 * `schema-editor-availability.test.ts`.
 */
const BOOTS_A_BACKEND = 30_000;

const post = (app: Hono<HonoEnv>, body: unknown) =>
    app.fetch(new Request("http://localhost/api/admin/schema/plan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
    }));

describe("live schema editing, as mounted", () => {
    it("is reachable when a schemaDir is configured", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-live-schema-"));
        const { app, stop } = await boot(dir);
        try {
            const res = await post(app, { patches: [{ op: "setOption", table: "posts", option: "description", value: "Posts" }] });

            // 401, not 404: the route exists *and* the admin gate is in front
            // of it. Those are the two things worth pinning here — a route that
            // rewrites a schema and commits to a repository must not be open,
            // and a feature nobody can reach may as well not be built.
            //
            // What it answers once past the gate — the capability refusal, the
            // plan itself — is covered in `live-schema-routes.test.ts`, where
            // the driver can be varied without booting a backend per case.
            expect(res.status).toBe(401);
            expect(await res.json()).toMatchObject({ error: { code: "UNAUTHORIZED" } });
        } finally {
            stop();
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, BOOTS_A_BACKEND);

    it("says why, rather than 401ing, when there is no schemaDir to edit", async () => {
        // The surface lives under `/api/admin`, and the gate in front of that
        // answers 401 to anything unmounted below it. An operator who forgot
        // `collectionsDir` would read that as a credential problem and go and
        // check their token. So the surface mounts either way and refuses in
        // its own words — the same posture the schema editor beside it takes.
        const { app, stop } = await boot(undefined);
        try {
            const res = await post(app, { patches: [{ op: "setOption", table: "posts", option: "description", value: "Posts" }] });
            expect(res.status).toBe(401);

            // Past the gate, the refusal names the actual obstacle.
            const authed = await app.fetch(new Request(
                "http://localhost/api/admin/schema/status",
                { headers: { authorization: `Bearer ${SERVICE_KEY}` } }
            ));
            expect(authed.status).toBe(501);
            expect(await authed.json()).toMatchObject({
                error: { code: "SCHEMA_EDITING_NO_COLLECTIONS_DIR" }
            });
        } finally {
            stop();
        }
    }, BOOTS_A_BACKEND);

    it("stays mounted under NODE_ENV=production, unlike the source-only editor", async () => {
        const previous = process.env.NODE_ENV;
        process.env.NODE_ENV = "production";
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-live-schema-prod-"));
        try {
            const { app, stop } = await boot(dir);
            try {
                const res = await post(app, { patches: [{ op: "setOption", table: "posts", option: "description", value: "Posts" }] });
                // The source-only editor answers 501 SCHEMA_EDITOR_PRODUCTION
                // here, because it edits files a deploy would overwrite. This
                // one is gated on having a repository, not on the environment,
                // so production reaches the same admin gate as anywhere else.
                expect(res.status).toBe(401);
                const body = await res.json() as { error?: { code?: string } };
                expect(body.error?.code).not.toBe("SCHEMA_EDITOR_PRODUCTION");
            } finally {
                stop();
            }
        } finally {
            if (previous === undefined) delete process.env.NODE_ENV;
            else process.env.NODE_ENV = previous;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    }, BOOTS_A_BACKEND);
});
