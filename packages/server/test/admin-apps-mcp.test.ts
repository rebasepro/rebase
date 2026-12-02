/**
 * The admin panel's MCP endpoint (`mcp/admin-apps-mcp.ts`), experimental.
 *
 * - It answers the session the auth adapter verifies, and nothing else: no
 *   token, an unverified one, an anonymous session, no adapter.
 * - The person's live roles are the caller's, with the `data:*` scopes, so
 *   the data tools and the saved-app tools are offered.
 * - A saved app's own calls (the frame names it in `x-corabase-saved-app`)
 *   reach the tables the app declared and no other, and none of the tools
 *   that manage saved apps; an app the viewer may not open opens no session.
 */
import { describe, expect, it } from "@jest/globals";
import { Hono } from "hono";
import type { AuthAdapter, AuthenticatedUser } from "@corabase/types";
import { createAdminAppsMcpRoutes, LEGACY_SAVED_APP_HEADER, SAVED_APP_HEADER, savedAppScopes } from "../src/mcp/admin-apps-mcp";
import { COLLECTIONS, stubDriver, tablesOf } from "./helpers/mcp-harness";
import type { LegacyCollectionConfig } from "@corabase/common/migrate";

function adapter(users: Record<string, { uid: string; roles: string[]; isAnonymous?: boolean }>): AuthAdapter {
    return {
        id: "test",
        verifyRequest: async (request: Request): Promise<AuthenticatedUser | null> => {
            const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
            const user = users[token];
            return user ? { ...user, email: "", isAdmin: user.roles.includes("admin") } : null;
        },
        getCapabilities: () => ({
            hasBuiltInAuthRoutes: false, emailPasswordLogin: false, registrationEnabled: false,
            passwordReset: false, adminPasswordReset: false, sessionManagement: false, profileUpdate: false,
            emailVerification: false, magicLink: false, anonymousLogin: false, enabledProviders: []
        })
    };
}

function app(auth?: AuthAdapter, driver = stubDriver().driver) {
    const router = new Hono();
    router.route("/api/admin/apps/mcp", createAdminAppsMcpRoutes({
        publicUrl: "http://localhost",
        mcpPath: "/api/admin/apps/mcp",
        oauthBasePath: "/api/oauth",
        getDriver: () => driver,
        getTables: () => tablesOf([...COLLECTIONS, SECRETS]),
        getAuthAdapter: () => auth,
        serverInfo: { name: "corabase", version: "test" }
    }));
    return router;
}

const SECRETS: LegacyCollectionConfig = { slug: "secrets", name: "Secrets", properties: { value: { type: "string", name: "Value" } } };

async function call(router: Hono, token: string | undefined, method: string, params: Record<string, unknown> = {}, savedApp?: string, header: string = SAVED_APP_HEADER) {
    const res = await router.request("/api/admin/apps/mcp", {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            ...(token && { Authorization: `Bearer ${token}` }),
            ...(savedApp !== undefined && { [header]: savedApp })
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
    });
    return {
        status: res.status,
        body: await res.json().catch(() => undefined) as {
            result?: { tools?: { name: string }[]; isError?: boolean; content?: { text: string }[] }
        } | undefined
    };
}

const APP_ID = "0b6f3c1e-8a52-4d1f-9a0e-2f4b7c9d1e3a";

/**
 * A driver whose database holds one saved app, `u1`'s, reading `candidates`:
 * the store's DDL answers nothing, and its one-app read answers the app to its
 * owner alone, as `corabase.saved_apps`' visibility filter would.
 */
function withSavedApp() {
    const stub = stubDriver();
    stub.driver.admin = {
        async executeSql(sql: string, options?: { params?: unknown[] }) {
            const params = options?.params ?? [];
            if (/FROM corabase\.saved_apps WHERE id = \$3/.test(sql) && params[0] === "u1" && params[2] === APP_ID) {
                return [{
                    id: APP_ID, title: "Pipeline", code: "export default () => null;", collections: ["candidates"],
                    visibility: "personal", roles: [], owner_id: "u1",
                    created_at: "2026-11-01T00:00:00Z", updated_at: "2026-11-01T00:00:00Z"
                }];
            }
            return [];
        }
    };
    return stub;
}

describe("the admin panel's MCP endpoint", () => {
    const users = adapter({ good: { uid: "u1", roles: ["editor"] }, anon: { uid: "a1", roles: [], isAnonymous: true } });

    it("refuses a request with no session, an unverified one, or an anonymous one", async () => {
        expect((await call(app(users), undefined, "tools/list")).status).toBe(401);
        expect((await call(app(users), "forged", "tools/list")).status).toBe(401);
        expect((await call(app(users), "anon", "tools/list")).status).toBe(401);
        expect((await call(app(undefined), "good", "tools/list")).status).toBe(401);
    });

    it("offers the signed-in person the data tools and the saved-app tools", async () => {
        const { status, body } = await call(app(users), "good", "tools/list");
        expect(status).toBe(200);
        const names = body?.result?.tools?.map(tool => tool.name) ?? [];
        expect(names).toEqual(expect.arrayContaining(["query_table", "create_row", "delete_row"]));
        // Offered only where the view is served; this test serves none.
        expect(names).not.toContain("open_app");
    });

    it("confines a saved app's session to the tables the app declared", async () => {
        const { driver, calls } = withSavedApp();
        const router = app(users, driver);
        const tool = (name: string, args: Record<string, unknown>) =>
            call(router, "good", "tools/call", { name, arguments: args }, APP_ID);

        const own = await tool("query_table", { table: "candidates" });
        expect(own.status).toBe(200);
        expect(own.body?.result?.isError).toBeUndefined();

        // The panel's session reaches secrets; the app's does not, nor knows it exists.
        const before = calls.length;
        const other = await tool("query_table", { table: "secrets" });
        expect(other.body?.result?.isError).toBe(true);
        expect(other.body?.result?.content?.[0].text).toContain('Unknown table "secrets"');
        expect(calls.length).toBe(before);
        expect((await call(router, "good", "tools/call", { name: "query_table", arguments: { table: "secrets" } })).body?.result?.isError)
            .toBeUndefined();

        // Nor may it save or delete apps of the viewer's.
        const names = (await call(router, "good", "tools/list", {}, APP_ID)).body?.result?.tools?.map(entry => entry.name) ?? [];
        expect(names).toEqual(expect.arrayContaining(["query_table", "create_row", "delete_row"]));
        expect(names).not.toContain("save_app");
        expect(names).not.toContain("delete_app");
    });

    it("confines the app just the same when an admin panel from before the rename names it with x-rebase-saved-app", async () => {
        const { driver } = withSavedApp();
        const router = app(users, driver);
        const legacy = (method: string, params: Record<string, unknown> = {}) =>
            call(router, "good", method, params, APP_ID, LEGACY_SAVED_APP_HEADER);

        const other = await legacy("tools/call", { name: "query_table", arguments: { table: "secrets" } });
        expect(other.body?.result?.isError).toBe(true);
        const names = (await legacy("tools/list")).body?.result?.tools?.map(entry => entry.name) ?? [];
        expect(names).not.toContain("save_app");
        expect((await call(router, "good", "tools/list", {}, "not-an-app", LEGACY_SAVED_APP_HEADER)).status).toBe(401);
    });

    it("opens no session for an app the viewer may not open, or that does not exist", async () => {
        const { driver } = withSavedApp();
        const router = app(adapter({ other: { uid: "u2", roles: ["editor"] } }), driver);
        expect((await call(router, "other", "tools/list", {}, APP_ID)).status).toBe(401);
        expect((await call(app(users, driver), "good", "tools/list", {}, "not-an-app")).status).toBe(401);
    });

    it("scopes an app to read, write and delete on each declared table, nothing unqualified", () => {
        expect(savedAppScopes(["a", "b", "a"])).toEqual([
            "data:read:a", "data:write:a", "data:delete:a", "data:read:b", "data:write:b", "data:delete:b"
        ]);
    });
});
