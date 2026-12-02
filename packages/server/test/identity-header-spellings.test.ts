/**
 * The headers that change who a request runs as are read under both spellings:
 * `x-corabase-*` and the `x-rebase-*` a client from before the rename sends.
 *
 * Every guard has to treat the two alike. One that knew only the new name
 * would let a caller past it with the old one: a non-administrator's simulation
 * answered as themselves under a label saying it was simulated, or an
 * impersonation combined with a simulation. Each case here runs under both,
 * and under the two mixed.
 */
import { describe, it, expect, jest } from "@jest/globals";
import { Hono } from "hono";
import {
    IMPERSONATE_HEADER,
    LEGACY_IMPERSONATE_HEADER,
    LEGACY_SIMULATE_API_KEY_ID_HEADER,
    LEGACY_SIMULATE_ROLE_HEADER,
    LEGACY_SIMULATE_USER_ID_HEADER,
    LEGACY_SIMULATED_CONTEXT_HEADER,
    SIMULATE_API_KEY_ID_HEADER,
    SIMULATE_ROLE_HEADER,
    SIMULATE_USER_ID_HEADER,
    SIMULATED_CONTEXT_HEADER,
    parseSimulatedContext,
    type AuthenticatedUser,
    type DataDriver
} from "@corabase/types";
import type { HonoEnv } from "../src/api/types";
import { createAdapterAuthMiddleware } from "../src/auth/adapter-middleware";
import { identityHeader } from "../src/auth/identity-headers";
import { reportSimulatedContext, simulationOf } from "../src/auth/simulation";
import { getUser } from "../src/functions/context";
import { fakeDataDriver } from "./helpers/server-b-fakes";
import { fakeAuthAdapter } from "./helpers/server-b-g1-auth-adapter";

jest.mock("../src/utils/logger", () => ({
    logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), child: jest.fn().mockReturnThis() }
}));

const admin: AuthenticatedUser = { uid: "admin-1", email: "admin@example.test", roles: ["admin"], isAdmin: true };
const member: AuthenticatedUser = { uid: "member-1", email: "member@example.test", roles: ["editor"], isAdmin: false };
const adapter = fakeAuthAdapter({
    verifyRequest: async (req: Request) => {
        const auth = req.headers.get("authorization");
        return auth === "Bearer admin-token" ? admin : auth === "Bearer member-token" ? member : null;
    },
    resolveUser: async (uid: string) => (uid === admin.uid ? admin : uid === member.uid ? member : null)
});

function build() {
    const scopedFor: unknown[] = [];
    const driver: DataDriver & { withAuth(identity: unknown): Promise<DataDriver> } = {
        ...fakeDataDriver({ key: "d", initialised: true }),
        withAuth: async (identity: unknown) => { scopedFor.push(identity); return driver; }
    };
    const app = new Hono<HonoEnv>();
    app.use("/*", reportSimulatedContext());
    app.use("/*", createAdapterAuthMiddleware({ adapter, driver }));
    app.get("/data", (c) => c.json({ user: getUser(c)?.uid ?? null, impersonator: c.get("impersonator")?.uid ?? null }));
    return { app, scopedFor };
}

async function errorCode(res: Response): Promise<unknown> {
    const body = await res.json() as { error?: { code?: unknown } };
    return body.error?.code;
}

const ROLE = [SIMULATE_ROLE_HEADER, LEGACY_SIMULATE_ROLE_HEADER] as const;
const USER = [SIMULATE_USER_ID_HEADER, LEGACY_SIMULATE_USER_ID_HEADER] as const;
const IMPERSONATE = [IMPERSONATE_HEADER, LEGACY_IMPERSONATE_HEADER] as const;

/** A header reader over a plain record. */
const read = (headers: Record<string, string>) => (name: string): string | undefined => headers[name];

describe("identityHeader", () => {
    it("reads the new spelling, else the old one, and prefers the new when both are sent", () => {
        expect(identityHeader(read({ [IMPERSONATE_HEADER]: "a" }), IMPERSONATE_HEADER)).toBe("a");
        expect(identityHeader(read({ [LEGACY_IMPERSONATE_HEADER]: "b" }), IMPERSONATE_HEADER)).toBe("b");
        expect(identityHeader(read({ [IMPERSONATE_HEADER]: "a", [LEGACY_IMPERSONATE_HEADER]: "b" }), IMPERSONATE_HEADER)).toBe("a");
        expect(identityHeader(read({}), IMPERSONATE_HEADER)).toBeUndefined();
    });

    it("finds a simulation under either spelling, and a mix of the two", () => {
        expect(simulationOf(read({ [LEGACY_SIMULATE_API_KEY_ID_HEADER]: "k" })))
            .toEqual({ apiKeyId: "k" });
        expect(simulationOf(read({ [SIMULATE_ROLE_HEADER]: "customer", [LEGACY_SIMULATE_USER_ID_HEADER]: "u_1" })))
            .toEqual({ role: "customer", userId: "u_1" });
        expect(simulationOf(read({ [SIMULATE_API_KEY_ID_HEADER]: "k", [LEGACY_SIMULATE_ROLE_HEADER]: "customer" })))
            .toEqual({ apiKeyId: "k", role: "customer" });
    });
});

describe.each(ROLE.map((role, i) => [role, USER[i]] as const))("simulating with %s", (roleHeader, userHeader) => {
    it("runs an administrator's request as the simulated identity, and names it under both response headers", async () => {
        const { app, scopedFor } = build();
        const res = await app.request("/data", { headers: { Authorization: "Bearer admin-token", [roleHeader]: "customer", [userHeader]: "u_1" } });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ user: "u_1", impersonator: admin.uid });
        expect(scopedFor.at(-1)).toMatchObject({ uid: "u_1", roles: ["customer"] });
        const named = parseSimulatedContext(res.headers.get(SIMULATED_CONTEXT_HEADER));
        expect(named).toMatchObject({ role: "customer", sub: "u_1" });
        expect(res.headers.get(LEGACY_SIMULATED_CONTEXT_HEADER)).toBe(res.headers.get(SIMULATED_CONTEXT_HEADER));
    });

    it("refuses a non-administrator with 403, and never answers as them", async () => {
        const { app } = build();
        const res = await app.request("/data", { headers: { Authorization: "Bearer member-token", [roleHeader]: "customer" } });
        expect(res.status).toBe(403);
        expect(await errorCode(res)).toBe("SIMULATION_FORBIDDEN");
    });

    it("refuses an anonymous caller", async () => {
        const { app } = build();
        const res = await app.request("/data", { headers: { [roleHeader]: "customer" } });
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect(res.status).not.toBe(200);
    });

    it.each(IMPERSONATE)("refuses it combined with %s", async (impersonateHeader) => {
        const { app } = build();
        const res = await app.request("/data", {
            headers: { Authorization: "Bearer admin-token", [roleHeader]: "customer", [impersonateHeader]: member.uid }
        });
        expect(res.status).toBe(400);
        expect(await errorCode(res)).toBe("SIMULATION_INVALID");
    });
});
