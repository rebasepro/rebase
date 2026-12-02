/**
 * The owner's first proof of an address ends every credential somebody else
 * could have minted on the account before it — not only its password, its
 * unvouched identities and its sessions (`unproven-credentials.test.ts`).
 *
 * Registration does not prove the address, and an unverified account is
 * signed in by default. So an attacker registers `owner@corp.com` and, from
 * that session, mints what outlives a session:
 *
 *  - a **personal API key**, which acts as the account with whatever roles it
 *    holds next — through the platform door, `admin`;
 *  - a verified **MFA factor**, which only the attacker can answer, so every
 *    sign-in the owner tries answers `MFA_REQUIRED`;
 *  - a **change of address** to their own inbox, whose confirm link moves the
 *    account there once the owner has proven it.
 *
 * Each door that proves the address (`confirmAddressOwnership`) is held to
 * all three here.
 */

import { describe, it, expect, beforeAll, jest } from "@jest/globals";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import { Hono } from "hono";
import type { HonoEnv } from "../src/api/types";
import type { BackendServices } from "../src/backend/services";
import { errorHandler } from "../src/api/errors";
import { createAuthRoutes } from "../src/auth/routes";
import type { AuthHooks } from "../src/auth/auth-hooks";
import type { OAuthProviderProfile } from "../src/auth/interfaces";
import { hashToken } from "../src/auth/admin-user-ops";
import { otpTokenMaterial } from "../src/auth/otp-routes";
import { configureJwt, defaultJwtService, generateAccessToken } from "../src/auth/jwt";
import { signJwt } from "../src/auth/jwt-crypto";
import { oauthCodeFlowSchema } from "../src/auth/oauth-code-flow";
import { MemoryRateLimitStore } from "../src/auth/rate-limit-store";
import { createAuthLimiters } from "../src/auth/rate-limiter";
import { keyOwnerResolverFor, processAccessControl } from "../src/auth/access";
import { identityOfKey } from "../src/auth/api-keys/api-key-middleware";
import type { ApiKeyMasked } from "../src/auth/api-keys/api-key-types";
import { MemoryAuthStore } from "./helpers/memory-auth-store";
import { fakeApiKeyStore, maskedApiKey } from "./helpers/server-a-g1-fakes";

jest.mock("../src/utils/logger", () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), child: jest.fn().mockReturnThis() }
}));

const OWNER = "owner@corp.com";
const PROJECT = "proj-1";
const OWNER_PASSWORD = "Own3r-Chosen-Passw0rd";

const HOOKS: AuthHooks = {
    hashPassword: async (password: string) => `hashed:${password}`,
    verifyPassword: async (password: string, stored: string) => stored === `hashed:${password}`
};

const PROFILES: Record<string, OAuthProviderProfile> = {
    google: { providerId: "owner-google", email: OWNER, emailVerified: true }
};

let platformKey: KeyObject;
let platformPublicPem: string;
beforeAll(() => {
    configureJwt({ secret: "address-proof-revokes-credentials-secret-32", accessExpiresIn: "1h" });
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    platformKey = pair.privateKey;
    platformPublicPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
});

/** The backend's personal keys, as `corabase.api_keys` keeps them. */
function keyTable() {
    const keys: ApiKeyMasked[] = [];
    const store = fakeApiKeyStore({
        listApiKeys: async (filter) => keys
            .filter(key => filter.kind === "personal" ? key.kind === "personal" && key.owner_uid === filter.owner_uid : key.kind === "service")
            .map(key => ({ ...key })),
        revokeApiKey: async (id, owner_uid) => {
            const key = keys.find(k => k.id === id && !k.revoked_at
                && (owner_uid === undefined ? k.kind === "service" : k.kind === "personal" && k.owner_uid === owner_uid));
            if (!key) return false;
            key.revoked_at = new Date().toISOString();
            return true;
        }
    });
    return { keys, store };
}

function world() {
    const auth = new MemoryAuthStore();
    // The bootstrap admin, so the accounts below are ordinary registrations.
    auth.seedUser("admin@app.test");
    const { keys, store: apiKeyStore } = keyTable();
    const services: BackendServices = {
        jwt: defaultJwtService(),
        access: processAccessControl,
        authLimiters: createAuthLimiters(),
        tables: () => [],
        apiKeyStore
    };
    const app = new Hono<HonoEnv>();
    app.onError(errorHandler);
    // As `provideServices` does on every route group of a backend.
    app.use("/*", async (c, next) => {
        c.set("services", services);
        await next();
    });
    app.route("/auth", createAuthRoutes({
        authRepo: auth.repo(),
        authHooks: HOOKS,
        allowRegistration: true,
        enableMagicLink: true,
        enableEmailOtp: true,
        oauthProviders: Object.keys(PROFILES).map(id => ({
            id,
            schema: oauthCodeFlowSchema(),
            verify: async () => PROFILES[id]
        })),
        platformSignIn: { tokens: { publicKeys: [platformPublicPem], audience: PROJECT }, usedTokens: new MemoryRateLimitStore() }
    }));

    async function call(method: string, path: string, body?: Record<string, unknown>, accessToken?: string) {
        const res = await app.request(path, {
            method,
            headers: { "Content-Type": "application/json", ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}) },
            body: body === undefined ? undefined : JSON.stringify(body)
        });
        const json = await res.json() as { error?: { code?: string } };
        return { status: res.status, code: json.error?.code };
    }

    /** The account the attacker registered, and what they minted on it from its session. */
    async function squat() {
        const account = await auth.repo().createUser({ email: OWNER, passwordHash: "hashed:Att4cker-Passw0rd", emailVerified: false });
        await mintCredentials(account.id);
        return account;
    }

    /** A personal key, a verified factor with recovery codes, and a pending change of address. */
    async function mintCredentials(uid: string) {
        const account = { id: uid };
        await auth.repo().setUserRoles(account.id, ["user"]);
        keys.push(maskedApiKey({ id: "squatter-key", kind: "personal", owner_uid: account.id, scopes: ["data:read", "data:write"] }));
        const factor = await auth.repo().createMfaFactor(account.id, "totp", "encrypted-secret", "attacker's phone");
        await auth.repo().verifyMfaFactor(factor.id);
        await auth.repo().createRecoveryCodes(account.id, ["code-a", "code-b"]);
        await auth.repo().setPendingEmailChange?.(account.id, { email: "attacker@evil.example", tokenHash: hashToken("attacker-confirm") });
    }

    /** Would the attacker's key still authenticate, as whom? */
    async function squatterKey() {
        const key = keys.find(k => k.id === "squatter-key");
        if (!key) throw new Error("no squatter key");
        return identityOfKey(key, { model: processAccessControl.model, resolveKeyOwner: keyOwnerResolverFor(auth.repo()) });
    }

    const doors = {
        magicLink: async (uid: string) => {
            await auth.repo().createMagicLinkToken(uid, hashToken("mailed-link"), new Date(Date.now() + 60_000));
            return call("POST", "/auth/magic-link/verify", { token: "mailed-link" });
        },
        emailCode: async (uid: string) => {
            await auth.repo().createMagicLinkToken(uid, hashToken(otpTokenMaterial(OWNER, "424242")), new Date(Date.now() + 60_000));
            return call("POST", "/auth/otp/verify", { email: OWNER, code: "424242" });
        },
        reset: async (uid: string) => {
            await auth.repo().createPasswordResetToken(uid, hashToken("mailed-reset"), new Date(Date.now() + 60_000));
            return call("POST", "/auth/reset-password", { token: "mailed-reset", password: OWNER_PASSWORD });
        },
        google: async () => call("POST", "/auth/google", { code: "c", redirectUri: "https://app.test/cb" }),
        verifyLink: async (uid: string) => {
            await auth.repo().setVerificationToken(uid, hashToken("mailed-verification"));
            return call("GET", "/auth/verify-email?token=mailed-verification");
        },
        verifyLinkRemovingUnproven: async (uid: string) => {
            await auth.repo().setVerificationToken(uid, hashToken("mailed-verification"));
            return call("POST", "/auth/verify-email", { token: "mailed-verification", removeUnproven: true });
        },
        platform: async () => {
            const now = Math.floor(Date.now() / 1000);
            const token = await signJwt({
                iss: "corabase-cloud", aud: PROJECT, sub: "cloud-user-1", scope: "auth:admin-signin",
                email: OWNER, jti: `jti-${now}`, iat: now, exp: now + 60
            }, platformKey, { algorithm: "ES256" });
            return call("POST", "/auth/platform-signin", { token: `rpt_${token}` });
        }
    };

    return { auth, call, squat, mintCredentials, squatterKey, doors };
}

type Door = keyof ReturnType<typeof world>["doors"];

describe.each<[string, Door]>([
    ["a magic link", "magicLink"],
    ["an email code", "emailCode"],
    ["a password reset", "reset"],
    ["a provider that vouches for the address", "google"],
    ["a verification link followed signed out", "verifyLink"],
    ["a verification link that removes what nobody proved", "verifyLinkRemovingUnproven"],
    ["the platform's sign-in door", "platform"]
])("the owner proving the address by %s", (_how, door) => {
    it("revokes the attacker's personal key, MFA factor, recovery codes and pending address change", async () => {
        const w = world();
        const account = await w.squat();
        expect(await w.squatterKey()).toMatchObject({ uid: account.id });

        const proof = await w.doors[door](account.id);

        // The attacker's factor no longer stands between the owner and a sign-in.
        expect(proof.code).toBeUndefined();
        expect(proof.status).toBe(200);
        expect(w.auth.users.get(account.id)?.emailVerified).toBe(true);
        expect(await w.squatterKey()).toEqual({ message: "API key has been revoked" });
        expect(await w.auth.repo().getMfaFactors(account.id)).toEqual([]);
        expect(await w.auth.repo().getUnusedRecoveryCodeCount(account.id)).toBe(0);
        expect(await w.auth.repo().getPendingEmailChange?.(account.id)).toBeNull();
        // The attacker's confirm link moves the account nowhere.
        expect((await w.call("POST", "/auth/confirm-email-change", { token: "attacker-confirm" })).status).not.toBe(200);
        expect(w.auth.users.get(account.id)?.email).toBe(OWNER);
    });
});

describe("a verification link followed by the account's own live session", () => {
    it("removes nothing: everything on the account was put there by whoever now holds the inbox", async () => {
        const w = world();
        const account = await w.auth.repo().createUser({ email: OWNER, passwordHash: `hashed:${OWNER_PASSWORD}`, emailVerified: false });
        await w.mintCredentials(account.id);
        await w.auth.repo().setVerificationToken(account.id, hashToken("mailed-verification"));
        const session = await generateAccessToken(account.id, ["user"]);

        const followed = await w.call("GET", "/auth/verify-email?token=mailed-verification", undefined, session);

        expect(followed.status).toBe(200);
        expect(w.auth.users.get(account.id)?.emailVerified).toBe(true);
        expect(w.auth.users.get(account.id)?.passwordHash).toBe(`hashed:${OWNER_PASSWORD}`);
        expect(await w.squatterKey()).toMatchObject({ uid: account.id });
        expect(await w.auth.repo().hasVerifiedMfaFactors(account.id)).toBe(true);
        expect(await w.auth.repo().getPendingEmailChange?.(account.id)).not.toBeNull();
    });
});
