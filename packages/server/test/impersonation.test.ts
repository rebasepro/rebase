import { describe, it, expect, beforeAll, afterEach } from "@jest/globals";
import { Hono } from "hono";
import {
    EMPTY_ACCESS_MODEL,
    IMPERSONATE_HEADER,
    LEGACY_IMPERSONATE_HEADER,
    LEGACY_SIMULATE_ROLE_HEADER,
    SIMULATE_ROLE_HEADER,
    type AuthAdapter,
    type AuthenticatedUser,
    type DataDriver
} from "@corabase/types";
import type { UserData } from "../src/auth/interfaces";
import { fakeApiKeyStore } from "./helpers/server-a-g1-fakes";
import { partialAuthRepository } from "./helpers/server-a-g3-auth-repository";
import { fakeDataDriver } from "./helpers/server-a-fakes";
import type { ApiKey } from "../src/auth/api-keys/api-key-types";
import { configureJwt, generateAccessToken } from "../src/auth/jwt";
import { createAuthMiddleware } from "../src/auth/middleware";
import { createAdapterAuthMiddleware } from "../src/auth/adapter-middleware";
import { createBuiltinAuthAdapter } from "../src/auth/builtin-auth-adapter";
import { refuseUnhonouredImpersonation } from "../src/auth/impersonation";
import { configureAccess } from "../src/auth/access";
import { sha256Hex } from "../src/utils/portable-crypto";
import type { HonoEnv } from "../src/api/types";

/**
 * The branches of `x-corabase-impersonate` the Postgres e2e
 * (`server-postgres/test/e2e/impersonation-e2e.test.ts`) cannot reach: a key
 * that acts as an administrator *person*, a backend that has no way to read
 * another user, and the claims an impersonated request carries.
 *
 * Each runs under both spellings of the header — `x-corabase-impersonate` and
 * the `x-rebase-impersonate` a client from before the rename sends — since a
 * guard that knew only one would be passed by sending the other.
 */

function recordingDriver() {
    const scopedAs: Record<string, unknown>[] = [];
    // `withAuth` is not a `DataDriver` member; the middleware looks for it
    // structurally, so it is carried alongside.
    const driver: DataDriver = Object.assign(fakeDataDriver({ key: "recording", initialised: true }), {
        withAuth: async (user: Record<string, unknown>) => {
            scopedAs.push(user);
            return driver;
        }
    });
    return { driver, scopedAs };
}

/** An app whose one route reports who it ran as — and records that it ran. */
function appWith(middleware: ReturnType<typeof createAuthMiddleware>) {
    const app = new Hono<HonoEnv>();
    const handled: unknown[] = [];
    app.use("/*", middleware);
    app.get("/data", (c) => {
        handled.push(c.get("user"));
        return c.json({ user: c.get("user"), impersonator: c.get("impersonator") ?? null });
    });
    return { app, handled };
}

const ADMIN = "admin-1";
const MEMBER = "member-1";

const accounts: Record<string, { user: UserData; roles: string[] }> = {
    [ADMIN]: { user: account(ADMIN), roles: ["admin"] },
    [MEMBER]: { user: account(MEMBER), roles: ["editor"] }
};

function account(id: string): UserData {
    return { id, email: `${id}@example.test`, emailVerified: true, createdAt: new Date(0), updatedAt: new Date(0) };
}

const repo = partialAuthRepository({
    getUserById: async (id: string) => accounts[id]?.user ?? null,
    getUserRoleIds: async (id: string) => accounts[id]?.roles ?? [],
    getUserWithRoles: async (id: string) => accounts[id] ?? null
});

async function errorCode(res: Response): Promise<unknown> {
    const body = await res.json() as { error?: { code?: unknown } };
    return body.error?.code;
}

describe.each([IMPERSONATE_HEADER, LEGACY_IMPERSONATE_HEADER])("%s", (impersonateHeader) => {
    let adminToken: string;

    beforeAll(async () => {
        configureJwt({ secret: "impersonation-unit-secret-0123456789abcdef", accessExpiresIn: "1h" });
        // The admin's own session carries a claim of its own. It must not
        // survive into the impersonated request.
        adminToken = await generateAccessToken(ADMIN, ["admin"], "aal1", { org_id: "admin-org" });
    });

    afterEach(() => {
        configureAccess({ model: EMPTY_ACCESS_MODEL });
    });

    it("scopes as the target with the claims a token minted for them now would carry, and none of the admin's", async () => {
        const adapter = createBuiltinAuthAdapter({
            authRepository: repo,
            authHooks: {
                // An identity claim from the hook is dropped, as on a real token.
                customizeAccessToken: async (claims, user) => ({ ...claims, org_id: `${user.id}-org`, roles: ["admin"] })
            }
        });
        const { driver, scopedAs } = recordingDriver();
        const { app } = appWith(createAdapterAuthMiddleware({ adapter, driver }));

        const res = await app.request("/data", {
            headers: { Authorization: `Bearer ${adminToken}`, [impersonateHeader]: MEMBER }
        });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({
            user: expect.objectContaining({ uid: MEMBER, roles: ["editor"] }),
            impersonator: { uid: ADMIN }
        });
        // The caller's own scoping, then the target's — which is the one the
        // request runs with.
        expect(scopedAs.at(-1)).toEqual({
            uid: MEMBER,
            roles: ["editor"],
            isAnonymous: false,
            claims: { org_id: `${MEMBER}-org` }
        });
    });

    it("refuses a key that acts as an administrator person — the credential decides, not the roles", async () => {
        const plaintext = "rk_test_personal_key_of_an_administrator";
        const stored: ApiKey = {
            id: "key-1",
            name: "admin's key",
            kind: "personal",
            key_prefix: plaintext.slice(0, 12),
            key_hash: await sha256Hex(plaintext),
            scopes: ["data:read"],
            roles: [],
            owner_uid: ADMIN,
            rate_limit: null,
            created_by: ADMIN,
            created_at: new Date(0).toISOString(),
            updated_at: new Date(0).toISOString(),
            last_used_at: null,
            expires_at: null,
            revoked_at: null
        };
        const store = fakeApiKeyStore({
            findByKeyHash: async (hash: string) => (hash === stored.key_hash ? stored : null),
            updateLastUsed: async () => undefined
        });
        configureAccess({ model: EMPTY_ACCESS_MODEL, resolveKeyOwner: async (uid) => (uid === ADMIN ? { roles: ["admin"] } : null) });

        const adapter = createBuiltinAuthAdapter({ authRepository: repo });
        const { app, handled } = appWith(createAdapterAuthMiddleware({ adapter, driver: recordingDriver().driver, apiKeyStore: store }));

        const plain = await app.request("/data", { headers: { Authorization: `Bearer ${plaintext}` } });
        expect(plain.status).toBe(200);

        const res = await app.request("/data", {
            headers: { Authorization: `Bearer ${plaintext}`, [impersonateHeader]: MEMBER }
        });
        expect(res.status).toBe(403);
        expect(await errorCode(res)).toBe("IMPERSONATION_FORBIDDEN");
        expect(handled).toHaveLength(1);
    });

    it("refuses an administrator with 501 where the auth cannot read another user, and never runs as them", async () => {
        const external: AuthAdapter = {
            id: "external",
            verifyRequest: async (): Promise<AuthenticatedUser> => ({ uid: ADMIN, email: "", roles: ["admin"], isAdmin: true }),
            getCapabilities: () => ({
                hasBuiltInAuthRoutes: false, emailPasswordLogin: false, registrationEnabled: false,
                passwordReset: false, adminPasswordReset: false, sessionManagement: false, profileUpdate: false,
                emailVerification: false, magicLink: false, anonymousLogin: false, enabledProviders: []
            })
        };
        const viaAdapter = appWith(createAdapterAuthMiddleware({ adapter: external, driver: recordingDriver().driver }));
        const viaJwt = appWith(createAuthMiddleware({ driver: recordingDriver().driver }));

        for (const { app, handled } of [viaAdapter, viaJwt]) {
            const res = await app.request("/data", {
                headers: { Authorization: `Bearer ${adminToken}`, [impersonateHeader]: MEMBER }
            });
            expect(res.status).toBe(501);
            expect(await errorCode(res)).toBe("IMPERSONATION_UNAVAILABLE");
            expect(handled).toHaveLength(0);
        }
    });

    it("refuses a non-administrator before looking the target up", async () => {
        let lookups = 0;
        const counting = partialAuthRepository({
            getUserById: async (id: string) => {
                lookups++;
                return accounts[id]?.user ?? null;
            },
            getUserRoleIds: async (id: string) => accounts[id]?.roles ?? [],
            getUserWithRoles: async (id: string) => accounts[id] ?? null
        });
        const adapter = createBuiltinAuthAdapter({ authRepository: counting });
        const { app } = appWith(createAdapterAuthMiddleware({ adapter, driver: recordingDriver().driver }));
        const memberToken = await generateAccessToken(MEMBER, ["admin"]);

        const res = await app.request("/data", {
            headers: { Authorization: `Bearer ${memberToken}`, [impersonateHeader]: "whoever" }
        });
        expect(res.status).toBe(403);
        expect(await errorCode(res)).toBe("IMPERSONATION_FORBIDDEN");
        expect(lookups).toBe(0);
    });

    it("lets the header through to the data and functions mounts only, and refuses it everywhere else", async () => {
        const app = new Hono<HonoEnv>();
        app.use("/api/*", refuseUnhonouredImpersonation(["/api/data", "/api/functions"]));
        app.all("/api/*", (c) => c.json({ reached: true }));
        const ask = async (path: string, impersonating = true) => {
            const res = await app.request(path, impersonating ? { headers: { [impersonateHeader]: MEMBER } } : undefined);
            return { status: res.status, code: res.status === 200 ? undefined : await errorCode(res) };
        };

        for (const honoured of ["/api/data/posts", "/api/data/posts/1", "/api/functions", "/api/functions/sync"]) {
            expect({ path: honoured, ...(await ask(honoured)) }).toEqual({ path: honoured, status: 200, code: undefined });
        }
        for (const refused of ["/api/storage/file/a.png", "/api/admin/users", "/api/auth/me", "/api/functions-admin", "/api/datastore"]) {
            expect({ path: refused, ...(await ask(refused)) }).toEqual({ path: refused, status: 400, code: "IMPERSONATION_UNSUPPORTED" });
        }
        expect((await ask("/api/admin/users", false)).status).toBe(200);
    });

    it("answers a uid the id column cannot hold as nobody, not as a failure", async () => {
        const uuidKeyed = partialAuthRepository({
            getUserById: async () => {
                throw Object.assign(new Error("Failed query"), {
                    cause: Object.assign(new Error('invalid input syntax for type uuid: "abc"'), { code: "22P02" })
                });
            },
            getUserRoleIds: async () => []
        });
        const unreachable = partialAuthRepository({
            getUserById: async () => {
                throw new Error("connection refused");
            },
            getUserRoleIds: async () => []
        });

        expect(await createBuiltinAuthAdapter({ authRepository: uuidKeyed }).resolveUser!("abc")).toBeNull();
        await expect(createBuiltinAuthAdapter({ authRepository: unreachable }).resolveUser!("abc")).rejects.toThrow("connection refused");
    });
});

describe("the RLS simulator's headers on a route that does not honour them", () => {
    it.each([SIMULATE_ROLE_HEADER, LEGACY_SIMULATE_ROLE_HEADER])("refuses %s outside the data and functions mounts", async (header) => {
        const app = new Hono<HonoEnv>();
        app.use("/api/*", refuseUnhonouredImpersonation(["/api/data", "/api/functions"]));
        app.all("/api/*", (c) => c.json({ reached: true }));

        const honoured = await app.request("/api/data/posts", { headers: { [header]: "customer" } });
        expect(honoured.status).toBe(200);
        const refused = await app.request("/api/admin/users", { headers: { [header]: "customer" } });
        expect(refused.status).toBe(400);
        expect(await errorCode(refused)).toBe("SIMULATION_UNSUPPORTED");
    });
});
