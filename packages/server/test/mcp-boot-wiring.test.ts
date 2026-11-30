/**
 * Booting the real server with the MCP surface on.
 *
 * Every other MCP suite mounts the routers directly, which tests the routers
 * and says nothing about `init.ts` — the ninety lines that decide whether they
 * are mounted at all, at which paths, against which driver, and with which
 * public URL. That block has four ways to decline and one way to proceed, and
 * until this file existed none of them ran.
 *
 * It is written as a set of refusals plus one success, because the refusals are
 * where the risk is: a surface that mounts when it should have declined is an
 * OAuth authorization server nobody decided to run.
 */
import { Hono } from "hono";
import type { BackendBootstrapper, DataDriver } from "@corabase/types";
import type { LegacyCollectionConfig } from "@corabase/common/migrate";
import { initializeRebaseBackend } from "../src/init";
import type { HonoEnv } from "../src/api/types";
import type { ScopeIdentity } from "../src/auth/rls-scope";
import { fakeBootstrapper, fakeDataDriver, idleServer } from "./helpers/server-b-fakes";
import { generateMcpAccessToken } from "../src/auth/jwt";
import { logger } from "../src/utils/logger";
import { tablesFrom } from "./helpers/tables";

const JWT_SECRET = "mcp-boot-wiring-test-secret-0123456789";
const PUBLIC_URL = "https://talent.sustentalent.com";

/** What `ensureTables` reads back: a database in which the CREATEs succeeded. */
async function tablesPresent(sql: string): Promise<Record<string, unknown>[]> {
    // `ensureTables` verifies its work with `to_regclass`.
    if (sql.includes("to_regclass")) return [{ present: "rebase.oauth_clients" }];
    return [];
}

/** A driver that can scope by user (Postgres' `withAuth`, not on `DataDriver` itself). */
type ScopableDriver = DataDriver & { withAuth(user: ScopeIdentity): Promise<DataDriver> };

/** A driver that can scope by user and run SQL — everything the surface needs. */
function capableDriver(executeSql: (sql: string) => Promise<Record<string, unknown>[]> = tablesPresent): ScopableDriver {
    const driver: ScopableDriver = {
        key: "postgres",
        async withAuth() { return fakeDataDriver({ key: "postgres" }); },
        async fetchCollection() { return []; },
        async fetchOne() { return undefined; },
        async save() { return {}; },
        async delete() { /* ok */ },
        async checkUniqueField() { return true; },
        admin: { executeSql }
    };
    return driver;
}

/** A custom driver that cannot scope: no `withAuth`, no SQL. */
function unscopableDriver(): DataDriver {
    return fakeDataDriver({ key: "custom" });
}

function bootstrapperFor(driver: DataDriver, authRepository: object = {}): BackendBootstrapper {
    return fakeBootstrapper({ driver }, {
        async initializeAuth() { return { userService: {}, authRepository }; }
    });
}

const COLLECTION: LegacyCollectionConfig = {
    slug: "candidates",
    name: "Candidates",
    properties: { name: { type: "string", name: "Name" } }
};

async function boot(options: {
    mcp?: boolean;
    publicUrl?: string | undefined;
    driver?: DataDriver;
    collections?: LegacyCollectionConfig[];
    authRepository?: object;
} = {}): Promise<Hono<HonoEnv>> {
    const app = new Hono<HonoEnv>();
    const previous = process.env.CORABASE_PUBLIC_URL;
    if (options.publicUrl === undefined) delete process.env.CORABASE_PUBLIC_URL;
    else process.env.CORABASE_PUBLIC_URL = options.publicUrl;

    try {
        await initializeRebaseBackend({
            app,
            server: idleServer(),
            ...tablesFrom(options.collections ?? [COLLECTION]),
            bootstrappers: [bootstrapperFor(options.driver ?? capableDriver(), options.authRepository)],
            auth: { jwtSecret: JWT_SECRET },
            cronPersistence: false,
            surfaces: options.mcp === undefined ? undefined : { mcp: options.mcp }
        });
    } finally {
        if (previous === undefined) delete process.env.CORABASE_PUBLIC_URL;
        else process.env.CORABASE_PUBLIC_URL = previous;
    }
    return app;
}

/** Whether the three MCP entry points answer at all. */
async function mounted(app: Hono<HonoEnv>): Promise<boolean> {
    const res = await app.request("/.well-known/oauth-protected-resource/mcp");
    return res.status !== 404;
}

describe("the surface is off unless asked for", () => {
    it("does not mount by default", async () => {
        expect(await mounted(await boot({ publicUrl: PUBLIC_URL }))).toBe(false);
    });

    it("does not mount when explicitly disabled", async () => {
        expect(await mounted(await boot({ mcp: false, publicUrl: PUBLIC_URL }))).toBe(false);
    });
});

describe("it declines rather than degrades", () => {
    /** Capture what the boot said, so a refusal is not silent. */
    function captureErrors() {
        const said: string[] = [];
        const spyError = jest.spyOn(logger, "error").mockImplementation((msg: unknown) => { said.push(String(msg)); });
        const spyWarn = jest.spyOn(logger, "warn").mockImplementation((msg: unknown) => { said.push(String(msg)); });
        return { said, restore: () => { spyError.mockRestore(); spyWarn.mockRestore(); } };
    }

    it("refuses without CORABASE_PUBLIC_URL, and says why", async () => {
        // It cannot name itself, so it cannot check a token's audience. Deriving
        // the origin from the Host header would make the audience a value the
        // caller supplies.
        const { said, restore } = captureErrors();
        const app = await boot({ mcp: true, publicUrl: undefined });
        restore();

        expect(await mounted(app)).toBe(false);
        expect(said.join("\n")).toMatch(/CORABASE_PUBLIC_URL/);
    });

    it("refuses a driver that cannot scope by user, and says why", async () => {
        // `scopeDataDriver` returns the driver UNSCOPED for such a driver, which
        // would silently turn "acts as you" into "acts as the database owner".
        const { said, restore } = captureErrors();
        const app = await boot({ mcp: true, publicUrl: PUBLIC_URL, driver: unscopableDriver() });
        restore();

        expect(await mounted(app)).toBe(false);
        expect(said.join("\n")).toMatch(/row-level security|cannot scope/i);
    });

    it("refuses when the OAuth tables could not be created", async () => {
        // `ensureTables` verifies its own work because the DDL bootstrapper
        // logs failures instead of throwing. A driver that reports the tables
        // absent must not produce a mounted authorization server.
        const driver = capableDriver(
            async (sql: string) => (sql.includes("to_regclass") ? [{ present: null }] : []));

        const { said, restore } = captureErrors();
        const app = await boot({ mcp: true, publicUrl: PUBLIC_URL, driver });
        restore();

        expect(await mounted(app)).toBe(false);
        expect(said.join("\n")).toMatch(/OAuth tables/i);
    });

    it("still boots everything else when MCP declines", async () => {
        // One opt-in surface failing must not take the rest of the server with
        // it. The MCP block guards its mount rather than returning early.
        const app = await boot({ mcp: true, publicUrl: undefined });
        expect((await app.request("/.well-known/jwks.json")).status).not.toBe(404);
    });
});

describe("when it does mount", () => {
    it("serves discovery, the endpoint and the OAuth routes", async () => {
        const app = await boot({ mcp: true, publicUrl: PUBLIC_URL });

        const resource = await app.request("/.well-known/oauth-protected-resource/mcp");
        expect(resource.status).toBe(200);
        expect(await resource.json()).toMatchObject({
            resource: `${PUBLIC_URL}/mcp`,
            authorization_servers: [PUBLIC_URL]
        });

        const as = await app.request("/.well-known/oauth-authorization-server");
        expect(await as.json()).toMatchObject({
            issuer: PUBLIC_URL,
            // Mounted under the default basePath, which is what the metadata
            // must advertise — a mismatch here is a client that cannot register.
            registration_endpoint: `${PUBLIC_URL}/api/oauth/register`,
            token_endpoint: `${PUBLIC_URL}/api/oauth/token`
        });

        // The endpoint itself answers, and answers with the challenge.
        const mcp = await app.request("/mcp", { method: "POST", body: "{}" });
        expect(mcp.status).toBe(401);
        expect(mcp.headers.get("WWW-Authenticate")).toContain("resource_metadata=");
    });

    it("registers a client through the real boot", async () => {
        // End to end through `init.ts`: if the store were wired to the wrong
        // driver, or the routes to the wrong path, this is where it shows.
        const app = await boot({ mcp: true, publicUrl: PUBLIC_URL });
        const res = await app.request("/api/oauth/register", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                client_name: "Claude",
                redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
                token_endpoint_auth_method: "none"
            })
        });
        expect(res.status).toBe(201);
        expect((await res.json() as { client_id: string }).client_id).toMatch(/^mcp_/);
    });

    it.each(["false", "0", "no", "off"])("closes registration on CORABASE_MCP_OPEN_REGISTRATION=%s", async (value) => {
        // Any spelling of no. The check was `!== "false"`, so `=0` — the way
        // most people write "off" — left an authorization server handing out
        // client IDs to anyone who asked.
        const previous = process.env.CORABASE_MCP_OPEN_REGISTRATION;
        process.env.CORABASE_MCP_OPEN_REGISTRATION = value;
        try {
            const app = await boot({ mcp: true, publicUrl: PUBLIC_URL });
            const res = await app.request("/api/oauth/register", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    client_name: "Claude",
                    redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
                    token_endpoint_auth_method: "none"
                })
            });
            expect(res.status).toBe(403);
        } finally {
            if (previous === undefined) delete process.env.CORABASE_MCP_OPEN_REGISTRATION;
            else process.env.CORABASE_MCP_OPEN_REGISTRATION = previous;
        }
    });

    it("hands a write to the users collection to the auth adapter", async () => {
        // The write tools answer to the adapter's user administration only if
        // the boot hands them the adapter. Without it, deleting the last
        // administrator through `delete_row` succeeded.
        const deleted: unknown[] = [];
        const driver = capableDriver();
        driver.withAuth = async () => driver;
        // The row exists: the tool reads it before deleting, as REST does.
        driver.fetchOne = async () => ({ id: "admin-1" });
        driver.delete = async (props: unknown) => { deleted.push(props); };
        const users: LegacyCollectionConfig = {
            slug: "users",
            name: "Users",
            auth: { enabled: true },
            properties: { email: { type: "string", name: "Email" } }
        };
        const app = await boot({
            mcp: true,
            publicUrl: PUBLIC_URL,
            driver,
            collections: [COLLECTION, users],
            authRepository: {
                getUserRoleIds: async () => ["admin"],
                listUsersPaginated: async () => ({ users: [], total: 1, limit: 1, offset: 0 })
            }
        });
        const token = await generateMcpAccessToken({
            uid: "admin-1", roles: ["admin"], scope: "data:read data:write data:delete", clientId: "mcp_test",
            aud: `${PUBLIC_URL}/mcp`, iss: PUBLIC_URL
        }, 3600);

        const res = await app.request("/mcp", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
            body: JSON.stringify({
                jsonrpc: "2.0", id: 1, method: "tools/call",
                params: { name: "delete_row", arguments: { table: "users", id: "admin-1" } }
            })
        });
        const body = await res.json() as { result: { isError?: boolean; content: { text: string }[] } };
        expect(body.result.isError).toBe(true);
        expect(body.result.content[0].text).toBe("Cannot delete the last administrator");
        expect(deleted).toHaveLength(0);
    });

    it("changes nothing about any other path", async () => {
        // `/mcp` and the two `.well-known` documents mount at the ROOT, beside
        // the JWKS, so a greedy mount would swallow paths belonging to other
        // surfaces.
        //
        // Asserted DIFFERENTIALLY — the same requests against a boot with the
        // surface off and one with it on — rather than against expected status
        // codes. An absolute assertion here tests the fixture as much as the
        // code: the first draft expected `/api/data/candidates` not to be 401
        // and `/health` not to be 404, and was wrong about both for reasons
        // that had nothing to do with MCP.
        const off = await boot({ mcp: false, publicUrl: PUBLIC_URL });
        const on = await boot({ mcp: true, publicUrl: PUBLIC_URL });

        const paths = [
            "/api/data/candidates",
            "/api/auth/login",
            "/api/admin/users",
            "/.well-known/jwks.json",
            "/health",
            "/api/meta"
        ];
        for (const path of paths) {
            expect({ path, status: (await on.request(path)).status })
                .toEqual({ path, status: (await off.request(path)).status });
        }
    });
});

describe("a server `corabase dev` started names its own loopback address", () => {
    // `corabase dev` switches the surface on (`CORABASE_MCP_ENABLED`) and states
    // `CORABASE_DEV_PORT_EXPLICIT` on every backend it spawns. With no
    // CORABASE_PUBLIC_URL, the server's own address is the public URL: never the
    // request's Host header, which would make the audience caller-supplied.
    const saved: Record<string, string | undefined> = {};
    const set = (vars: Record<string, string | undefined>) => {
        for (const [key, value] of Object.entries(vars)) {
            if (!(key in saved)) saved[key] = process.env[key];
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    };
    afterEach(() => {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
            delete saved[key];
        }
    });

    it("mounts on http://localhost:<PORT> before the server has bound", async () => {
        set({ CORABASE_DEV_PORT_EXPLICIT: "false", PORT: "3914" });
        const app = await boot({ mcp: true, publicUrl: undefined });

        const res = await app.request("/.well-known/oauth-protected-resource/mcp");
        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({
            resource: "http://localhost:3914/mcp",
            authorization_servers: ["http://localhost:3914"]
        });
        // The challenge names the same server, so a client follows it home.
        const mcp = await app.request("/mcp", { method: "POST", body: "{}" });
        expect(mcp.headers.get("WWW-Authenticate")).toContain("http://localhost:3914/.well-known/oauth-protected-resource/mcp");
    });

    it("never derives one in production", async () => {
        set({ CORABASE_DEV_PORT_EXPLICIT: "false", PORT: "3914", NODE_ENV: "production" });
        const app = await boot({ mcp: true, publicUrl: undefined });
        expect(await mounted(app)).toBe(false);
    });

    it("prefers a configured CORABASE_PUBLIC_URL", async () => {
        set({ CORABASE_DEV_PORT_EXPLICIT: "false", PORT: "3914" });
        const app = await boot({ mcp: true, publicUrl: PUBLIC_URL });
        const res = await app.request("/.well-known/oauth-protected-resource/mcp");
        expect(await res.json()).toMatchObject({ resource: `${PUBLIC_URL}/mcp` });
    });

    // Last: the bound port is process state, and outranks PORT from here on.
    it("follows the port the server actually bound, which moves after the routes are built", async () => {
        set({ CORABASE_DEV_PORT_EXPLICIT: "false", PORT: "3914" });
        const app = await boot({ mcp: true, publicUrl: undefined });

        // The routes exist; now the server binds somewhere other than PORT —
        // a walk past a port in use, or the affinity file after a restart.
        const { createServer } = await import("http");
        const { listenWithPortRetry } = await import("../src/utils/dev-port");
        const server = createServer();
        const bound = await listenWithPortRetry(server, 0);
        try {
            expect(bound).not.toBe(3914);
            const res = await app.request("/.well-known/oauth-protected-resource/mcp");
            expect(await res.json()).toMatchObject({ resource: `http://localhost:${bound}/mcp` });
            const as = await app.request("/.well-known/oauth-authorization-server");
            expect(await as.json()).toMatchObject({ issuer: `http://localhost:${bound}` });
        } finally {
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });
});
