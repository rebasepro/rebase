import { Hono } from "hono";
import { loadOpenApiGenerator, mountOpenApiDocs } from "./docs";
import type { LegacyCollectionConfig } from "@corabase/common/migrate";
import type { HonoEnv } from "../api/types";
import { tablesFromCollections } from "../../test/helpers/tables";
import { createRequireAuth, requireAdmin } from "../auth/middleware";

/**
 * Whether the OpenAPI spec is REACHABLE — not whether it is published.
 *
 * `resolveEnableSwagger` used to return false in production whenever
 * CORABASE_ENABLE_SWAGGER was unset, which is every managed tenant. The mount then
 * returned early and `/api/docs` did not exist, so Corabase Cloud's console — whose
 * API Explorer fetches exactly that path — answered 404 for every project on the
 * platform, permanently. Nothing distinguished that from a project with no API.
 */
const collections: LegacyCollectionConfig[] = [
    { name: "posts", slug: "posts", properties: {} }
];

/** An admin gate as the runtime builds one, minus the database it reads roles from. */
const adminGate = [createRequireAuth({}), requireAdmin];

function app(enableSwagger: boolean | undefined) {
    const a = new Hono<HonoEnv>();
    return loadOpenApiGenerator().then((generate) => {
        mountOpenApiDocs(a, "/api", { enableSwagger, serverTables: tablesFromCollections(collections).descriptors, requireAuth: false, adminGate, generate });
        return a;
    });
}

describe("mountOpenApiDocs", () => {
    it("publishes the spec when swagger is on", async () => {
        const a = await app(true);
        const res = await a.request("/api/docs");
        expect(res.status).toBe(200);
        expect((await res.json() as { openapi?: string }).openapi).toBeDefined();
    });

    it("still ROUTES the spec in production, rather than 404ing", async () => {
        // The bug, stated as a property: `false` means "do not publish this",
        // not "do not have it". A 404 here is indistinguishable, to the caller,
        // from a project that has no API at all.
        const a = await app(false);
        const res = await a.request("/api/docs");
        expect(res.status).not.toBe(404);
    });

    it("refuses the unauthenticated caller when swagger is off", async () => {
        const a = await app(false);
        const res = await a.request("/api/docs");
        expect([401, 403]).toContain(res.status);
    });

    it("answers both paths with NO_TABLES when there are none to document", async () => {
        // A spec of zero paths is not useful and a Try-It button next to
        // nothing is worse than an absent tab — so still a 404. But a *bare*
        // 404 is indistinguishable from a wrong URL or a dead server, and the
        // generated headless README points every new project at `/api/swagger`.
        // Same code and remedy `/api/data` gives, so the two cannot drift.
        const a = new Hono<HonoEnv>();
        mountOpenApiDocs(a, "/api", { enableSwagger: true, serverTables: [], requireAuth: false, adminGate, generate: undefined });

        for (const path of ["/api/docs", "/api/swagger"]) {
            const res = await a.request(path);
            expect(res.status).toBe(404);
            const body = await res.json() as { error?: { code?: string; message?: string } };
            expect(body.error?.code).toBe("NO_TABLES");
            expect(body.error?.message).toContain("db push");
        }
    });

    it("never serves the Swagger UI in production", async () => {
        // The asymmetry is deliberate: the spec is data, the UI loads scripts
        // from a CDN. Only the spec is reachable with a token.
        const prev = process.env.NODE_ENV;
        process.env.NODE_ENV = "production";
        try {
            const a = await app(true);
            expect((await a.request("/api/swagger")).status).toBe(404);
        } finally {
            process.env.NODE_ENV = prev;
        }
    });

    it("does not serve the Swagger UI when swagger is off, in development too", async () => {
        // `enableSwagger: false` hides the API explorer everywhere. The UI was
        // gated on NODE_ENV alone, so in development it still loaded — and
        // fetched a spec that, with swagger off, only an admin may read.
        const prev = process.env.NODE_ENV;
        process.env.NODE_ENV = "development";
        try {
            const off = await app(false);
            expect((await off.request("/api/swagger")).status).toBe(404);
            const on = await app(true);
            expect((await on.request("/api/swagger")).status).toBe(200);
        } finally {
            process.env.NODE_ENV = prev;
        }
    });
});
