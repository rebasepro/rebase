/**
 * EXPERIMENTAL. The admin panel's MCP endpoint: `POST /api/admin/apps/mcp`,
 * for the person signed in to the admin panel.
 *
 * The admin panel opens a saved app (`apps/saved-apps.ts`) the way Claude
 * opens one: the MCP App view in a sandboxed frame, its tool calls relayed
 * here. So an app runs in the admin panel exactly as in the conversation —
 * the same compiled code, the same view, the same data tools as the same
 * person under their RLS — and the frame holds no session: it has no network
 * of its own, and the page relays its calls.
 *
 * What it accepts: the backend's own session, through the auth adapter as
 * every data request is authenticated, with the roles the database holds now.
 * Not an anonymous session. A caller gets the `data:*` scopes, which reach no
 * further than the REST data API does for the same person: every call still
 * runs under their RLS.
 *
 * A saved app's own session is narrower. The page relays the app's calls with
 * the {@link SAVED_APP_HEADER} naming it, and the session then reaches only
 * the tables the app declared (its `collections`), each with `data:read`,
 * `data:write` and `data:delete` and nothing unqualified: the app is loaded
 * as the viewer, so one they may not open opens no session at all. Without
 * this, code saved by a token narrowed to one table ran, as whoever opened
 * it, on every table they reach — and could save or delete apps of theirs.
 *
 * Independent of `CORABASE_MCP_ENABLED`: no credential leaves the backend.
 *
 * @module
 */
import type { Hono } from "hono";
import type { HonoEnv } from "../api/types.js";
import { createMcpRoutes, type McpRoutesConfig } from "./mcp-routes.js";
import type { McpCaller } from "./mcp-tools.js";
import { savedAppStore, SavedAppError } from "../apps/saved-apps.js";

/** Where it is mounted, under `basePath`. */
export const ADMIN_APPS_MCP_PATH = "/admin/apps/mcp";

/** What the admin panel's session may do through it: what the REST data API lets the same person do. */
const ADMIN_PANEL_SCOPES = ["data:read", "data:write", "data:delete"];

/** The header naming the saved app a request is relayed for: its session reaches that app's tables alone. */
export const SAVED_APP_HEADER = "x-corabase-saved-app";

/**
 * {@link SAVED_APP_HEADER} before the rename to Corabase. Read the same way:
 * an admin panel from before the rename names its app with it, and ignoring
 * it would open that app's session on every table the viewer reaches.
 */
export const LEGACY_SAVED_APP_HEADER = "x-rebase-saved-app";

/** What a saved app's session may do: the panel's scopes, on each table the app declared and no other. */
export function savedAppScopes(tables: readonly string[]): string[] {
    return [...new Set(tables)].flatMap(table => ADMIN_PANEL_SCOPES.map(scope => `${scope}:${table}`));
}

export type AdminAppsMcpConfig = Omit<McpRoutesConfig, "authenticate" | "resolveApiKey" | "identity" | "jwt" | "vocabulary">;

export function createAdminAppsMcpRoutes(config: AdminAppsMcpConfig): Hono<HonoEnv> {
    return createMcpRoutes({
        ...config,
        async authenticate(request): Promise<McpCaller | { refusal: string }> {
            const adapter = config.getAuthAdapter?.();
            if (!adapter) return { refusal: "This backend has no sign-in." };
            const user = await adapter.verifyRequest(request.raw).catch(() => null);
            if (!user) return { refusal: "Sign in to the admin panel to open saved apps." };
            if (user.isAnonymous) return { refusal: "An anonymous session cannot open saved apps." };
            const roles = [...(user.roles ?? [])];
            const appId = request.header(SAVED_APP_HEADER) ?? request.header(LEGACY_SAVED_APP_HEADER);
            if (appId === undefined) {
                return { uid: user.uid, roles, scopes: ADMIN_PANEL_SCOPES, clientId: "admin-panel" };
            }
            // A saved app's calls: the app as this viewer may open it, and its tables alone.
            const driver = config.getDriver();
            const store = driver ? savedAppStore(driver) : undefined;
            if (!store) return { refusal: "Saved apps need a SQL database, and this project's has none." };
            const app = await store.get(appId, { uid: user.uid, roles }).catch((error: unknown) => {
                if (error instanceof SavedAppError) return undefined;
                throw error;
            });
            if (!app) return { refusal: `No saved app with id "${appId}" that you may open.` };
            return { uid: user.uid, roles, scopes: savedAppScopes(app.collections), clientId: `saved-app:${app.id}` };
        }
    });
}
