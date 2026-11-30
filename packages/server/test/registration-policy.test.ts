/**
 * Registration policy — the advertise/enforce agreement.
 *
 * The empty-database dead end was not a bug in either endpoint. Both were
 * individually reasonable; they simply computed the same predicate in three
 * places and one of them fell behind. `GET /auth/config` said registration was
 * open, `POST /auth/register` said it was closed, and the login UI dutifully
 * rendered a form that could only ever 403.
 *
 * So these tests are not "does registration work". They are:
 *
 *   1. the predicate itself, as a truth table, and
 *   2. **agreement** — for every combination of flags and table state, what
 *      `/auth/config` advertises is what `/auth/register` actually does.
 *
 * (2) is the one that matters. Any future term added to the rule is covered by
 * it automatically, which a test written against either endpoint alone is not.
 *
 * Everything here is driven through `createBuiltinAuthAdapter`, deliberately.
 * The previous tests built `createAuthRoutes` directly and passed
 * `disableSelfRegistration` straight into it — so they went green while the
 * adapter, which is the only path a real backend takes, never plumbed the flag
 * at all and the "hard kill switch" did nothing whatsoever in production. A
 * test that bypasses the wiring cannot see a wiring bug.
 */

import { Hono } from "hono";
import type { HonoEnv } from "../src/api/types";
import { errorHandler } from "../src/api/errors";
import { createBuiltinAuthAdapter } from "../src/auth/builtin-auth-adapter";
import { isBootstrapWindowOpen, isRegistrationOpen, isSteadyStateRegistrationOpen } from "../src/auth/registration-policy";
import type { OAuthProvider } from "../src/auth/interfaces";
import { mockAuthRepository } from "./helpers/server-b-fakes";
import { z } from "zod";
import { configureJwt } from "../src/auth/jwt";

jest.mock("../src/auth/password");

jest.mock("../src/utils/logger", () => ({
    logger: {
        info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(),
        child: jest.fn().mockReturnThis()
    }
}));

jest.mock("../src/auth/rate-limiter", () => {
    const passthrough = async (_c: unknown, next: () => Promise<void>) => next();
    return { // The address a session records; a header fixture is all these need.
        requestClientAddress: () => "127.0.0.1",
        createRateLimiter: () => passthrough, defaultAuthLimiter: passthrough, strictAuthLimiter: passthrough };
});

import { hashPassword, verifyPassword, validatePasswordStrength } from "../src/auth/password";
import { honoRouter } from "./helpers/hono-router";

const TEST_SECRET = "registration-policy-secret-key-that-is-definitely-32-chars!!";

// ── The predicate ───────────────────────────────────────────────────────────

describe("isRegistrationOpen", () => {
    it("admits the first user on an empty table even when registration is off", () => {
        // The bootstrap exception. Without it a backend deployed with
        // allowRegistration: false can never create its own admin.
        expect(isRegistrationOpen({ allowRegistration: false, needsSetup: true })).toBe(true);
    });

    it("closes again the moment a user exists", () => {
        expect(isRegistrationOpen({ allowRegistration: false, needsSetup: false })).toBe(false);
    });

    it("honours allowRegistration in steady state", () => {
        expect(isRegistrationOpen({ allowRegistration: true, needsSetup: false })).toBe(true);
    });

    it("lets disableSelfRegistration override everything, including bootstrap", () => {
        const outcomes = [true, false].flatMap(allowRegistration =>
            [true, false].map(needsSetup => ({
                allowRegistration,
                needsSetup,
                open: isRegistrationOpen({ disableSelfRegistration: true, allowRegistration, needsSetup })
            }))
        );
        // Compared as a whole so a failure names the combination that leaked.
        expect(outcomes.filter(o => o.open)).toEqual([]);
    });

    it("treats the steady-state form as the full form with an occupied table", () => {
        // The register route uses the steady-state form to avoid counting rows
        // on every anonymous request. If the two ever disagree, that
        // optimisation silently changes the rule.
        for (const disableSelfRegistration of [true, false]) {
            for (const allowRegistration of [true, false]) {
                expect(
                    isSteadyStateRegistrationOpen({ disableSelfRegistration, allowRegistration })
                ).toBe(
                    isRegistrationOpen({ disableSelfRegistration, allowRegistration, needsSetup: false })
                );
            }
        }
    });
});

// ── The wiring ──────────────────────────────────────────────────────────────

/**
 * A stateful repository, so "empty table" and "first user just registered" are
 * the same object at two points in time rather than two unrelated mocks. The
 * register route's own first-user check reads back what it just wrote, and a
 * stateless mock makes that path untestable.
 */
function createRepo(seedUsers: number) {
    const users: Array<{ id: string; email: string; passwordHash: string | null }> = [];
    for (let i = 0; i < seedUsers; i++) {
        users.push({ id: `seed-${i}`, email: `seed-${i}@test.dev`, passwordHash: "salt:hash" });
    }
    let next = 0;

    const full = (u: { id: string; email: string; passwordHash: string | null }) => ({
        ...u,
        displayName: "Test",
        photoUrl: null,
        emailVerified: false,
        emailVerificationToken: null,
        emailVerificationSentAt: null,
        isAnonymous: false,
        metadata: {},
        createdAt: new Date(),
        updatedAt: new Date()
    });

    const repo = mockAuthRepository({
        markRefreshTokenRotated: async () => undefined,
        revokeRefreshTokenSession: async () => undefined,
        pruneRefreshTokens: async () => undefined,
        getTokensValidAfter: async () => null,
        setTokensValidAfter: async () => undefined
    });
    repo.listUsers.mockImplementation(async () => users.map(full));
    repo.listUsersPaginated.mockImplementation(async () => ({
        users: users.map(full), total: users.length, limit: 1, offset: 0
    }));
    repo.getUserByEmail.mockImplementation(async (email: string) => {
        const found = users.find(u => u.email === email);
        return found ? full(found) : null;
    });
    repo.createUser.mockImplementation(async (data) => {
        const user = { id: `created-${next++}`, email: data.email, passwordHash: data.passwordHash ?? null };
        users.push(user);
        return full(user);
    });
    repo.deleteUser.mockImplementation(async (id: string) => {
        const index = users.findIndex(u => u.id === id);
        if (index >= 0) users.splice(index, 1);
    });
    repo.getUserById.mockImplementation(async (id: string) => {
        const found = users.find(u => u.id === id);
        return found ? full(found) : null;
    });
    // Every uid is a live account here, the ones this store never held
    // included: a session minted by another `build()` must reach the route
    // under test, not be refused as a deleted account first.
    repo.getUserWithRoles.mockImplementation(async (uid: string) => ({
        user: full(users.find(u => u.id === uid) ?? { id: uid, email: `${uid}@test.dev`, passwordHash: null }),
        roles: []
    }));
    repo.getUserRoleIds.mockResolvedValue([]);
    repo.setUserRoles.mockResolvedValue(undefined);
    repo.assignDefaultRole.mockResolvedValue(undefined);
    repo.getUserByIdentity.mockResolvedValue(null);
    repo.linkUserIdentity.mockResolvedValue(undefined);
    repo.getUserIdentities.mockResolvedValue([]);
    repo.updateUser.mockResolvedValue(null);
    repo.updatePassword.mockResolvedValue(undefined);
    repo.setEmailVerified.mockResolvedValue(undefined);
    repo.setVerificationToken.mockResolvedValue(undefined);
    repo.getUserByVerificationToken.mockResolvedValue(null);
    repo.createRefreshToken.mockResolvedValue(undefined);
    repo.findRefreshTokenByHash.mockResolvedValue(null);
    repo.deleteRefreshToken.mockResolvedValue(undefined);
    repo.deleteAllRefreshTokensForUser.mockResolvedValue(undefined);
    repo.listRefreshTokensForUser.mockResolvedValue([]);
    repo.deleteRefreshTokenById.mockResolvedValue(undefined);
    repo.createPasswordResetToken.mockResolvedValue(undefined);
    repo.findValidPasswordResetToken.mockResolvedValue(null);
    repo.markPasswordResetTokenUsed.mockResolvedValue(undefined);
    // No second factor: what a repository without MFA answers.
    repo.hasVerifiedMfaFactors.mockResolvedValue(false);

    return { users, repo };
}

interface Scenario {
    disableSelfRegistration: boolean;
    allowRegistration: boolean;
    /** Users already in the table. 0 is the bootstrap window. */
    existingUsers: number;
    /** Opt-in anonymous sign-in. Absent means the default, which is off. */
    allowAnonymous?: boolean;
}

function build(scenario: Scenario) {
    configureJwt({ secret: TEST_SECRET, accessExpiresIn: "15m", refreshExpiresIn: "7d" });
    (validatePasswordStrength as jest.Mock).mockReturnValue({ valid: true, errors: [] });
    (hashPassword as jest.Mock).mockResolvedValue("hashed-pw");
    (verifyPassword as jest.Mock).mockResolvedValue(true);

    const { repo } = createRepo(scenario.existingUsers);
    const adapter = createBuiltinAuthAdapter({
        authRepository: repo,
        allowRegistration: scenario.allowRegistration,
        disableSelfRegistration: scenario.disableSelfRegistration,
        allowAnonymous: scenario.allowAnonymous
    });

    const app = new Hono<HonoEnv>();
    app.onError(errorHandler);
    // Mounted exactly as init.ts mounts it.
    app.route("/auth", honoRouter(adapter.createAuthRoutes?.()));

    return { adapter, app, repo };
}

const SCENARIOS: Scenario[] = [false, true].flatMap(disableSelfRegistration =>
    [false, true].flatMap(allowRegistration =>
        [0, 1].map(existingUsers => ({ disableSelfRegistration, allowRegistration, existingUsers }))
    )
);

const label = (s: Scenario) =>
    `disableSelfRegistration=${s.disableSelfRegistration} allowRegistration=${s.allowRegistration} ` +
    `${s.existingUsers === 0 ? "empty table" : "table has a user"}`;

describe("what /auth/config advertises is what /auth/register does", () => {
    it.each(SCENARIOS.map(s => [label(s), s] as const))("%s", async (_label, scenario) => {
        const { adapter, app } = build(scenario);

        // What the login UI is told. This is the value `GET /auth/config`
        // returns on a real backend — init.ts answers that path from
        // getCapabilities(), before the auth router is ever consulted.
        const capabilities = await adapter.getCapabilities();

        // What actually happens when the user submits the form it rendered.
        const response = await app.request("/auth/register", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
                email: "newcomer@test.dev",
                password: "a-sufficiently-long-password",
                displayName: "Newcomer"
            })
        });
        const accepted = response.status < 400;

        // Compared as an object so a failure shows which side said what,
        // rather than just "expected true, got false".
        expect({
            advertisedByConfigEndpoint: capabilities.registrationEnabled,
            acceptedByRegisterRoute: accepted
        }).toEqual({
            advertisedByConfigEndpoint: accepted,
            acceptedByRegisterRoute: accepted
        });

        // And it must equal the shared rule, so the two did not drift together
        // in the same wrong direction.
        expect(accepted).toBe(isRegistrationOpen({
            disableSelfRegistration: scenario.disableSelfRegistration,
            allowRegistration: scenario.allowRegistration,
            needsSetup: scenario.existingUsers === 0
        }));
    });
});

describe("the bootstrap window", () => {
    it("is open everywhere but production", () => {
        expect(isBootstrapWindowOpen({})).toBe(true);
        expect(isBootstrapWindowOpen({ NODE_ENV: "development" })).toBe(true);
        expect(isBootstrapWindowOpen({ NODE_ENV: "test" })).toBe(true);
        expect(isBootstrapWindowOpen({ NODE_ENV: "production" })).toBe(false);
    });

    it("once shut, an empty table no longer admits anyone registration would not", () => {
        expect(isRegistrationOpen({ allowRegistration: false, needsSetup: true, bootstrapWindowOpen: false })).toBe(false);
        expect(isRegistrationOpen({ allowRegistration: true, needsSetup: true, bootstrapWindowOpen: false })).toBe(true);
        expect(isRegistrationOpen({ allowRegistration: false, needsSetup: true, bootstrapWindowOpen: true })).toBe(true);
    });
});

describe("in production, an empty table is not a prize", () => {
    const previous = process.env.NODE_ENV;
    beforeEach(() => { process.env.NODE_ENV = "production"; });
    afterEach(() => { process.env.NODE_ENV = previous; });

    const register = (app: Hono<HonoEnv>) => app.request("/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "stranger@test.dev", password: "a-sufficiently-long-password", displayName: "Stranger" })
    });

    it("refuses the bootstrap registration, says what to do, and advertises no setup", async () => {
        const { adapter, app, repo } = build({ disableSelfRegistration: false, allowRegistration: false, existingUsers: 0 });
        const capabilities = await adapter.getCapabilities();
        expect(capabilities.needsSetup).toBe(false);
        expect(capabilities.registrationEnabled).toBe(false);

        const res = await register(app);
        expect(res.status).toBe(403);
        const body = await res.json() as { error: { code: string; message: string } };
        expect(body.error.code).toBe("SETUP_REQUIRED");
        expect(body.error.message).toContain("CORABASE_ADMIN_EMAIL");
        expect(repo.setUserRoles).not.toHaveBeenCalled();
    });

    it("creates an ordinary account, never an admin, when registration is open", async () => {
        const { adapter, app, repo } = build({ disableSelfRegistration: false, allowRegistration: true, existingUsers: 0 });
        expect((await adapter.getCapabilities()).registrationEnabled).toBe(true);

        const res = await register(app);
        expect(res.status).toBeLessThan(400);
        expect(repo.setUserRoles).not.toHaveBeenCalled();
    });

    it("still promotes the first user outside production", async () => {
        process.env.NODE_ENV = "development";
        const { app, repo } = build({ disableSelfRegistration: false, allowRegistration: false, existingUsers: 0 });
        const res = await register(app);
        expect(res.status).toBeLessThan(400);
        expect(repo.setUserRoles).toHaveBeenCalledWith(expect.any(String), ["admin"]);
    });
});

describe("the kill switch reaches the adapter", () => {
    // The regression that motivated this file: disableSelfRegistration was
    // declared on the route module and read by both config endpoints, but
    // BuiltinAuthAdapterConfig never carried it, so nothing a user of the
    // framework wrote could ever set it.
    it("closes the bootstrap window that allowRegistration: false leaves open", async () => {
        const open = build({ disableSelfRegistration: false, allowRegistration: false, existingUsers: 0 });
        expect((await open.adapter.getCapabilities()).registrationEnabled).toBe(true);

        const shut = build({ disableSelfRegistration: true, allowRegistration: false, existingUsers: 0 });
        const capabilities = await shut.adapter.getCapabilities();
        expect(capabilities.registrationEnabled).toBe(false);
        // needsSetup stays true: the database really is empty, and the admin UI
        // uses it to explain why there is nothing to sign in to. What must not
        // happen is offering a registration form alongside it.
        expect(capabilities.needsSetup).toBe(true);
    });
});

// ── Anonymous sign-in ───────────────────────────────────────────────────────

/**
 * Anonymous sign-in is registration that never asked.
 *
 * `POST /auth/anonymous` inserts a `users` row and assigns `defaultRole`
 * exactly as `POST /auth/register` does. It was mounted unconditionally and
 * consulted none of the gates above, and there was no key to turn it off — so
 * the "hard kill switch" closed the front door while this stayed open. Two
 * unauthenticated requests then produced a permanent email/password account:
 * `/auth/anonymous` for the row and the session, `/auth/anonymous/link` to put
 * credentials on it.
 *
 * These drive the adapter rather than `createAuthRoutes`, for the reason at the
 * top of this file: the wiring is where the flag went missing last time.
 */
describe("anonymous sign-in obeys the registration gates", () => {
    const post = (app: ReturnType<typeof build>["app"], path: string, body?: unknown) =>
        app.request(path, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body ?? {})
        });

    it("is off by default, so an untouched config does not hand out accounts", async () => {
        const { app } = build({
            disableSelfRegistration: false,
            allowRegistration: true,
            existingUsers: 1
        });

        const res = await post(app, "/auth/anonymous");

        expect(res.status).toBe(403);
        expect((await res.json() as { error: { code: string } }).error.code).toBe("ANONYMOUS_AUTH_DISABLED");
    });

    it("works once the deployment opts in", async () => {
        const { app } = build({
            disableSelfRegistration: false,
            allowRegistration: true,
            existingUsers: 1,
            allowAnonymous: true
        });

        const res = await post(app, "/auth/anonymous");

        expect(res.status).toBe(201);
    });

    it("stays shut when disableSelfRegistration overrides the opt-in", async () => {
        // The scenario from the audit: an operator sets the kill switch AND
        // someone has enabled anonymous. The kill switch is documented to block
        // self-registration outright, so it wins.
        const { app } = build({
            disableSelfRegistration: true,
            allowRegistration: false,
            existingUsers: 1,
            allowAnonymous: true
        });

        const res = await post(app, "/auth/anonymous");

        expect(res.status).toBe(403);
    });

    it("closes the link route too, so a session minted earlier cannot finish the upgrade", async () => {
        // /anonymous/link is the second half of the two-request path to a
        // permanent account. Gating only the first half would leave any
        // already-issued anonymous session able to complete it.
        const { app } = build({
            disableSelfRegistration: false,
            allowRegistration: true,
            existingUsers: 1,
            allowAnonymous: true
        });
        const created = await post(app, "/auth/anonymous");
        expect(created.status).toBe(201);
        const token = (await created.json() as { tokens: { accessToken: string } }).tokens.accessToken;

        const { app: shut } = build({
            disableSelfRegistration: false,
            allowRegistration: true,
            existingUsers: 1,
            allowAnonymous: false
        });
        const res = await shut.request("/auth/anonymous/link", {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
            body: JSON.stringify({ email: "someone@test.dev", password: "a-strong-password" })
        });

        expect(res.status).toBe(403);
    });

    it("advertises the state it enforces", async () => {
        // A capability that exists and is not in the capability surface is how
        // a client ends up calling a route it cannot discover is off.
        const off = build({
            disableSelfRegistration: false,
            allowRegistration: true,
            existingUsers: 1
        });
        expect((await off.adapter.getCapabilities()).anonymousLogin).toBe(false);

        const on = build({
            disableSelfRegistration: false,
            allowRegistration: true,
            existingUsers: 1,
            allowAnonymous: true
        });
        expect((await on.adapter.getCapabilities()).anonymousLogin).toBe(true);

        const killed = build({
            disableSelfRegistration: true,
            allowRegistration: true,
            existingUsers: 1,
            allowAnonymous: true
        });
        expect((await killed.adapter.getCapabilities()).anonymousLogin).toBe(false);
    });
});

/**
 * "Is this the first user?" reads at most two rows.
 *
 * Every successful `/register` and every first OAuth sign-up answered it with
 * `authRepo.listUsers()` — the whole users table, password hashes included —
 * to compare its length with one. Registration is open to anyone, so that was
 * a full-table fetch per sign-up (quadratic over a deployment's life), and one
 * a bot flood could multiply.
 */
describe("the first-user check", () => {
    const fakeProvider: OAuthProvider<{ code: string }> = {
        id: "fake",
        schema: z.object({ code: z.string() }),
        verify: async ({ code }) => ({ providerId: `fake-${code}`, email: `${code}@test.dev`, emailVerified: true })
    };

    function buildWith(existingUsers: number) {
        configureJwt({ secret: TEST_SECRET, accessExpiresIn: "15m", refreshExpiresIn: "7d" });
        (validatePasswordStrength as jest.Mock).mockReturnValue({ valid: true, errors: [] });
        (hashPassword as jest.Mock).mockResolvedValue("hashed-pw");
        const { repo } = createRepo(existingUsers);
        repo.listUsers.mockImplementation(async () => {
            throw new Error("listUsers() fetches the whole table");
        });
        const adapter = createBuiltinAuthAdapter({ authRepository: repo, allowRegistration: true, oauthProviders: [fakeProvider] });
        const app = new Hono<HonoEnv>();
        app.onError(errorHandler);
        app.route("/auth", honoRouter(adapter.createAuthRoutes?.()));
        const post = (path: string, body: unknown) => app.request(path, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body)
        });
        return { repo, post };
    }

    const pageSizes = (repo: ReturnType<typeof mockAuthRepository>) =>
        repo.listUsersPaginated.mock.calls.map(([options]) => options?.limit);

    it.each([
        ["/auth/register", { email: "first@test.dev", password: "a-sufficiently-long-password" }],
        ["/auth/fake", { code: "first" }]
    ])("%s promotes the first user without listing the table", async (path, body) => {
        const { repo, post } = buildWith(0);

        const res = await post(path, body);

        expect(res.status).toBeLessThan(400);
        expect(repo.setUserRoles).toHaveBeenCalledWith(expect.any(String), ["admin"]);
        expect(repo.listUsers).not.toHaveBeenCalled();
        expect(pageSizes(repo).every(limit => limit !== undefined && limit <= 2)).toBe(true);
    });

    it.each([
        ["/auth/register", { email: "second@test.dev", password: "a-sufficiently-long-password" }],
        ["/auth/fake", { code: "second" }]
    ])("%s leaves a later user unpromoted, still without listing the table", async (path, body) => {
        const { repo, post } = buildWith(1);

        const res = await post(path, body);

        expect(res.status).toBeLessThan(400);
        expect(repo.setUserRoles).not.toHaveBeenCalled();
        expect(repo.listUsers).not.toHaveBeenCalled();
    });
});

/**
 * "Is there any user?" asks for ids, not a count.
 *
 * `GET /auth/config` is anonymous and fetched on every admin-panel load and
 * login screen; closed registration rejects anonymous callers all day. Both
 * asked `listUsersPaginated`, which counts and sorts the whole users table.
 * A repository that offers `firstUserIds` is asked that instead, and the
 * answers must not move: the agreement matrix above, run again over it.
 */
describe("the user-presence checks", () => {
    function fastRepo(existingUsers: number) {
        const { repo, users } = createRepo(existingUsers);
        repo.listUsersPaginated.mockImplementation(async () => {
            throw new Error("listUsersPaginated() counts and sorts the whole table");
        });
        const firstUserIds = jest.fn(async (limit: number) => users.slice(0, limit).map(u => u.id));
        Object.assign(repo, { firstUserIds });
        return { repo, firstUserIds };
    }

    const register = (app: Hono<HonoEnv>) => app.request("/auth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "newcomer@test.dev", password: "a-sufficiently-long-password" })
    });

    it.each(SCENARIOS.map(s => [label(s), s] as const))("%s answers as before", async (_label, scenario) => {
        configureJwt({ secret: TEST_SECRET, accessExpiresIn: "15m", refreshExpiresIn: "7d" });
        (validatePasswordStrength as jest.Mock).mockReturnValue({ valid: true, errors: [] });
        (hashPassword as jest.Mock).mockResolvedValue("hashed-pw");
        const { repo } = fastRepo(scenario.existingUsers);
        const adapter = createBuiltinAuthAdapter({
            authRepository: repo,
            allowRegistration: scenario.allowRegistration,
            disableSelfRegistration: scenario.disableSelfRegistration
        });
        const app = new Hono<HonoEnv>();
        app.onError(errorHandler);
        app.route("/auth", honoRouter(adapter.createAuthRoutes?.()));

        const capabilities = await adapter.getCapabilities();
        const response = await register(app);
        const accepted = response.status < 400;

        expect(capabilities.needsSetup).toBe(scenario.existingUsers === 0);
        expect(capabilities.registrationEnabled).toBe(accepted);
        expect(accepted).toBe(isRegistrationOpen({ ...scenario, needsSetup: scenario.existingUsers === 0 }));
        if (accepted) {
            expect(repo.setUserRoles).toHaveBeenCalledTimes(scenario.existingUsers === 0 ? 1 : 0);
        }
        expect(repo.listUsersPaginated).not.toHaveBeenCalled();
    });

    describe("in production", () => {
        const previous = process.env.NODE_ENV;
        beforeEach(() => { process.env.NODE_ENV = "production"; });
        afterEach(() => { process.env.NODE_ENV = previous; });

        it.each([0, 1])("GET /auth/config does not ask the table (%i users): the window is shut whatever it holds", async (existingUsers) => {
            const { repo, firstUserIds } = fastRepo(existingUsers);
            const adapter = createBuiltinAuthAdapter({ authRepository: repo });

            expect((await adapter.getCapabilities()).needsSetup).toBe(false);
            expect(firstUserIds).not.toHaveBeenCalled();
            expect(repo.listUsersPaginated).not.toHaveBeenCalled();
        });

        it.each([
            [0, "SETUP_REQUIRED"],
            [1, "REGISTRATION_DISABLED"]
        ])("closed registration with %i users still says which refusal it is (%s)", async (existingUsers, code) => {
            const { repo, firstUserIds } = fastRepo(existingUsers);
            const adapter = createBuiltinAuthAdapter({ authRepository: repo, allowRegistration: false });
            const app = new Hono<HonoEnv>();
            app.onError(errorHandler);
            app.route("/auth", honoRouter(adapter.createAuthRoutes?.()));

            const response = await register(app);

            expect(response.status).toBe(403);
            expect((await response.json() as { error?: { code?: string } }).error?.code).toBe(code);
            expect(firstUserIds).toHaveBeenCalledWith(1);
        });
    });
});
