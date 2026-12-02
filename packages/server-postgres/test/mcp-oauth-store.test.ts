/**
 * The OAuth store's SQL, executed against a real Postgres.
 *
 * Every other MCP test drives an in-memory `OAuthStore` that reimplements the
 * invariants in TypeScript. That is the right way to test the protocol, and it
 * proves nothing whatsoever about the statements in `oauth-store.ts` — which,
 * until this file existed, had never run. A `text[]` bound the wrong way, a
 * `RETURNING` naming a column that is not there, an `ON CONFLICT` against a
 * constraint that does not exist: all of them pass every suite and fail on the
 * first real request.
 *
 * It lives in `server-postgres` rather than beside the code because that is the
 * package with PGlite — a genuine Postgres in-process, not a mock — and adding
 * the dependency to `@corabase/server` for a test would put a database engine
 * in the import graph of the package that must stay portable.
 *
 * The most important assertion here is not any single behaviour. It is that
 * `ensureTables()` leaves four tables actually present: the DDL bootstrapper
 * swallows and logs failures rather than throwing, so a broken CREATE would
 * otherwise produce a green boot, a mounted surface, and a 500 on every call.
 */
import { describe, expect, it, beforeEach, afterEach, jest } from "@jest/globals";
import { PGlite } from "@electric-sql/pglite";
import type { DataDriver } from "@corabase/types";

import { createOAuthStore, oauthTables, type OAuthStore } from "../../server/src/mcp/oauth-store";

/** A driver whose SQL escape hatch is a real database. */
function pgliteDriver(db: PGlite): Pick<DataDriver, "admin"> {
    return {
        admin: {
            async executeSql(sql: string, options?: { params?: unknown[] }) {
                const result = await db.query<Record<string, unknown>>(sql, options?.params);
                return result.rows;
            }
        }
    };
}

let db: PGlite;
let store: OAuthStore;

beforeEach(async () => {
    db = new PGlite();
    await db.exec("CREATE SCHEMA IF NOT EXISTS cora; CREATE SCHEMA IF NOT EXISTS corabase");
    const created = createOAuthStore(pgliteDriver(db));
    if (!created) throw new Error("createOAuthStore returned null for a SQL-capable driver");
    store = created;
    await store.ensureTables();
});

afterEach(async () => {
    await db.close();
});

async function tableExists(qualified: string): Promise<boolean> {
    const [schema, table] = qualified.split(".");
    const res = await db.query(
        `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
        [schema, table]
    );
    return res.rows.length === 1;
}

const CLIENT = {
    clientId: "mcp_abc",
    clientSecretHash: "hash-of-a-secret",
    clientName: "Claude",
    redirectUris: ["https://claude.ai/api/mcp/auth_callback", "http://127.0.0.1:1234/cb"],
    grantTypes: ["authorization_code", "refresh_token"],
    scope: "data:read data:write data:delete",
    tokenEndpointAuthMethod: "none"
};

const CODE_RECORD = {
    clientId: "mcp_abc",
    uid: "user-1",
    roles: ["recruiter", "admin"],
    redirectUri: "https://claude.ai/api/mcp/auth_callback",
    codeChallenge: "challenge",
    codeChallengeMethod: "S256",
    scope: "data:read",
    resource: "https://talent.sustentalent.com/mcp"
};

const REFRESH_RECORD = {
    clientId: "mcp_abc",
    uid: "user-1",
    roles: ["recruiter"],
    scope: "data:read",
    resource: "https://talent.sustentalent.com/mcp",
    family: "fam-1"
};

const soon = () => new Date(Date.now() + 60_000);
const past = () => new Date(Date.now() - 60_000);

describe("ensureTables", () => {
    it("actually creates all five tables", async () => {
        // The DDL bootstrapper logs failures instead of throwing, so "no error"
        // is not evidence. This asks the database.
        for (const table of oauthTables()) {
            expect(await tableExists(table)).toBe(true);
        }
    });

    it("is idempotent — a second boot changes nothing", async () => {
        await store.ensureTables();
        await store.ensureTables();
        for (const table of oauthTables()) {
            expect(await tableExists(table)).toBe(true);
        }
    });

    it("creates the refresh-family index the replay path needs", async () => {
        const res = await db.query(
            `SELECT indexname FROM pg_indexes WHERE schemaname = 'corabase' AND indexname = 'oauth_refresh_family_idx'`
        );
        expect(res.rows).toHaveLength(1);
    });

    // A connected client rotates its refresh token hourly and rows live 30 +
    // 30 days: ~1,440 rows per connection. "Connected apps" counts live tokens
    // per consent, and revoking a grant updates by (uid, client_id) — each a
    // scan of the whole table without this index.
    it("creates the (uid, client_id) index the grant list and revocation read through", async () => {
        const res = await db.query(
            `SELECT indexname FROM pg_indexes WHERE schemaname = 'corabase' AND indexname = 'oauth_refresh_uid_client_idx'`
        );
        expect(res.rows).toHaveLength(1);

        await db.exec("SET enable_seqscan = off");
        const plan = await db.query<{ "QUERY PLAN": string }>(
            `EXPLAIN UPDATE corabase.oauth_refresh_tokens SET revoked_at = now()
              WHERE uid = 'user-1' AND client_id = 'mcp_abc' AND revoked_at IS NULL`
        );
        expect(plan.rows.map(r => r["QUERY PLAN"]).join("\n")).toContain("oauth_refresh_uid_client_idx");
    });
});

describe("expired rows", () => {
    async function count(table: string): Promise<number> {
        return Number((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n);
    }

    it("are swept while the server runs, not only at boot", async () => {
        const longAgo = new Date(Date.now() - 31 * 24 * 3_600_000);
        await store.saveRefreshToken("old", { ...REFRESH_RECORD, family: "fam-old" }, longAgo);
        await store.saveAuthorizationCode("old-code", CODE_RECORD, new Date(Date.now() - 2 * 3_600_000));
        expect(await count("corabase.oauth_refresh_tokens")).toBe(1);

        // Two hours on, a token is issued: the sweep is due, and runs.
        const later = Date.now() + 2 * 3_600_000;
        const now = jest.spyOn(Date, "now").mockReturnValue(later);
        try {
            await store.saveRefreshToken("new", REFRESH_RECORD, new Date(later + 60_000));
            for (let i = 0; i < 50 && await count("corabase.oauth_refresh_tokens") > 1; i++) {
                await new Promise(resolve => setTimeout(resolve, 10));
            }
        } finally {
            now.mockRestore();
        }
        expect(await count("corabase.oauth_refresh_tokens")).toBe(1);
        expect(await count("corabase.oauth_authorization_codes")).toBe(0);
    });
});

describe("clients", () => {
    it("round-trips a client, arrays and all", async () => {
        await store.registerClient(CLIENT);
        const back = await store.getClient("mcp_abc");

        // `text[]` is where a driver disagreement would show: `pg` parses it to
        // an array, a JSON path hands back the literal `{a,b}`.
        expect(back).toEqual(CLIENT);
        expect(Array.isArray(back?.redirectUris)).toBe(true);
        expect(back?.redirectUris).toHaveLength(2);
    });

    it("stores a public client with no secret", async () => {
        await store.registerClient({ ...CLIENT, clientId: "mcp_public", clientSecretHash: null });
        expect((await store.getClient("mcp_public"))?.clientSecretHash).toBeNull();
    });

    it("returns null for a client that does not exist", async () => {
        expect(await store.getClient("nope")).toBeNull();
    });

    it("counts clients", async () => {
        expect(await store.countClients()).toBe(0);
        await store.registerClient(CLIENT);
        await store.registerClient({ ...CLIENT, clientId: "mcp_two" });
        expect(await store.countClients()).toBe(2);
    });

    it("survives a redirect URI containing a comma and a quote", async () => {
        // Postgres array literals are comma-separated and quote-escaped, so
        // these are the values that break a hand-built literal.
        const awkward = ['https://x.example/cb?a=1,2', 'https://x.example/cb?q="hi"'];
        await store.registerClient({ ...CLIENT, clientId: "mcp_odd", redirectUris: awkward });
        expect((await store.getClient("mcp_odd"))?.redirectUris).toEqual(awkward);
    });
});

describe("authorization codes", () => {
    it("round-trips a code and its roles", async () => {
        await store.saveAuthorizationCode("code-1", CODE_RECORD, soon());
        expect(await store.consumeAuthorizationCode("code-1")).toEqual(CODE_RECORD);
    });

    it("is single-use", async () => {
        await store.saveAuthorizationCode("code-1", CODE_RECORD, soon());
        expect(await store.consumeAuthorizationCode("code-1")).not.toBeNull();
        expect(await store.consumeAuthorizationCode("code-1")).toBeNull();
    });

    it("refuses an expired code", async () => {
        await store.saveAuthorizationCode("code-old", CODE_RECORD, past());
        expect(await store.consumeAuthorizationCode("code-old")).toBeNull();
    });

    it("refuses a code that was never issued", async () => {
        expect(await store.consumeAuthorizationCode("never")).toBeNull();
    });

    it("stores only a hash — the code itself is not recoverable from the table", async () => {
        await store.saveAuthorizationCode("code-secret", CODE_RECORD, soon());
        const res = await db.query(`SELECT code_hash FROM corabase.oauth_authorization_codes`);
        const stored = String((res.rows[0] as { code_hash: string }).code_hash);
        expect(stored).not.toBe("code-secret");
        expect(stored).toMatch(/^[0-9a-f]{64}$/);
    });

    it("grants a code raced by two exchanges exactly once", async () => {
        // The single-use guarantee is one UPDATE with `consumed_at IS NULL` in
        // the WHERE. This is the assertion that it is really the database
        // deciding, not a read-then-write that both callers win.
        await store.saveAuthorizationCode("code-race", CODE_RECORD, soon());
        const results = await Promise.all([
            store.consumeAuthorizationCode("code-race"),
            store.consumeAuthorizationCode("code-race"),
            store.consumeAuthorizationCode("code-race")
        ]);
        expect(results.filter(Boolean)).toHaveLength(1);
    });

    it("keeps an empty roles array as an empty array", async () => {
        await store.saveAuthorizationCode("code-2", { ...CODE_RECORD, roles: [] }, soon());
        expect((await store.consumeAuthorizationCode("code-2"))?.roles).toEqual([]);
    });
});

describe("refresh tokens", () => {
    it("round-trips a token and its roles", async () => {
        await store.saveRefreshToken("rt-1", REFRESH_RECORD, soon());
        expect(await store.consumeRefreshToken("rt-1")).toEqual(REFRESH_RECORD);
    });

    it("refuses a token that has already been spent", async () => {
        await store.saveRefreshToken("rt-1", REFRESH_RECORD, soon());
        expect(await store.consumeRefreshToken("rt-1")).not.toBeNull();
        expect(await store.consumeRefreshToken("rt-1")).toBeNull();
    });

    it("kills the whole family when a spent token is replayed", async () => {
        // Rotation: rt-1 is spent for rt-2. Replaying rt-1 must take rt-2 with
        // it, because we cannot tell the legitimate holder from a thief.
        await store.saveRefreshToken("rt-1", REFRESH_RECORD, soon());
        await store.consumeRefreshToken("rt-1");
        await store.saveRefreshToken("rt-2", REFRESH_RECORD, soon());

        expect(await store.consumeRefreshToken("rt-1")).toBeNull();   // the replay
        expect(await store.consumeRefreshToken("rt-2")).toBeNull();   // collateral, by design
    });

    it("leaves another family alone when one is revoked", async () => {
        await store.saveRefreshToken("a-1", REFRESH_RECORD, soon());
        await store.saveRefreshToken("b-1", { ...REFRESH_RECORD, family: "fam-2" }, soon());

        await store.revokeFamily("fam-1");

        expect(await store.consumeRefreshToken("a-1")).toBeNull();
        expect(await store.consumeRefreshToken("b-1")).not.toBeNull();
    });

    it("refuses an expired token", async () => {
        await store.saveRefreshToken("rt-old", REFRESH_RECORD, past());
        expect(await store.consumeRefreshToken("rt-old")).toBeNull();
    });

    it("stores only a hash", async () => {
        await store.saveRefreshToken("rt-secret", REFRESH_RECORD, soon());
        const res = await db.query(`SELECT token_hash FROM corabase.oauth_refresh_tokens`);
        expect(String((res.rows[0] as { token_hash: string }).token_hash)).toMatch(/^[0-9a-f]{64}$/);
    });

    it("spends a token raced by two refreshes exactly once", async () => {
        await store.saveRefreshToken("rt-race", REFRESH_RECORD, soon());
        const results = await Promise.all([
            store.consumeRefreshToken("rt-race"),
            store.consumeRefreshToken("rt-race")
        ]);
        expect(results.filter(Boolean)).toHaveLength(1);
    });
});

describe("peekRefreshToken", () => {
    // What the token endpoint reads before it decides to rotate. It must answer
    // exactly what `consumeRefreshToken` would accept, and change nothing.

    it("returns a live token's grant and when it was issued, without spending it", async () => {
        const before = Date.now();
        await store.saveRefreshToken("rt-1", REFRESH_RECORD, soon());

        const peeked = await store.peekRefreshToken("rt-1");
        expect(peeked).toMatchObject(REFRESH_RECORD);
        expect(peeked?.issuedAt).toBeInstanceOf(Date);
        expect(Math.abs((peeked?.issuedAt.getTime() ?? 0) - before)).toBeLessThan(5_000);

        expect(await store.consumeRefreshToken("rt-1")).toEqual(REFRESH_RECORD);
    });

    it("returns null for a spent, revoked, expired or unknown token", async () => {
        await store.saveRefreshToken("spent", REFRESH_RECORD, soon());
        await store.consumeRefreshToken("spent");
        await store.saveRefreshToken("revoked", { ...REFRESH_RECORD, family: "fam-2" }, soon());
        await store.revokeFamily("fam-2");
        await store.saveRefreshToken("expired", { ...REFRESH_RECORD, family: "fam-3" }, past());

        for (const token of ["spent", "revoked", "expired", "never-issued"]) {
            expect(await store.peekRefreshToken(token)).toBeNull();
        }
    });

    it("does not treat a look at a spent token as a replay", async () => {
        // Replay detection belongs to the spend. A read that revoked the
        // family would make a peek a way to destroy someone's grant.
        await store.saveRefreshToken("rt-1", REFRESH_RECORD, soon());
        await store.consumeRefreshToken("rt-1");
        await store.saveRefreshToken("rt-2", REFRESH_RECORD, soon());

        expect(await store.peekRefreshToken("rt-1")).toBeNull();
        expect(await store.consumeRefreshToken("rt-2")).not.toBeNull();
    });
});

describe("consent and grants", () => {
    beforeEach(async () => {
        await store.registerClient(CLIENT);
    });

    it("records consent and lists it", async () => {
        await store.recordConsent("user-1", "mcp_abc", "data:read");
        const grants = await store.listGrants("user-1");

        expect(grants).toHaveLength(1);
        expect(grants[0]).toMatchObject({
            clientId: "mcp_abc", clientName: "Claude", scope: "data:read", activeTokens: 0
        });
        // ISO, not a Date and not a Postgres timestamp string, because it goes
        // straight out over JSON.
        expect(grants[0].grantedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it("updates the scope on a second consent rather than inserting twice", async () => {
        await store.recordConsent("user-1", "mcp_abc", "data:read");
        await store.recordConsent("user-1", "mcp_abc", "data:read data:write data:delete");

        const grants = await store.listGrants("user-1");
        expect(grants).toHaveLength(1);
        expect(grants[0].scope).toBe("data:read data:write data:delete");
    });

    it("counts only live refresh tokens", async () => {
        await store.recordConsent("user-1", "mcp_abc", "data:read");
        await store.saveRefreshToken("live", REFRESH_RECORD, soon());
        await store.saveRefreshToken("stale", { ...REFRESH_RECORD, family: "fam-x" }, past());
        await store.saveRefreshToken("spent", { ...REFRESH_RECORD, family: "fam-y" }, soon());
        await store.consumeRefreshToken("spent");

        expect((await store.listGrants("user-1"))[0].activeTokens).toBe(1);
    });

    it("lists a grant whose client row is gone, as an unnamed entry", async () => {
        // An INNER JOIN would hide exactly the grants nobody can account for.
        await store.recordConsent("user-1", "mcp_ghost", "data:read");
        const grants = await store.listGrants("user-1");
        expect(grants).toHaveLength(1);
        expect(grants[0].clientName).toBe("(unknown application)");
    });

    it("shows one user nothing of another's", async () => {
        await store.recordConsent("user-1", "mcp_abc", "data:read");
        expect(await store.listGrants("user-2")).toEqual([]);
    });

    it("revokes a grant: tokens dead, consent forgotten", async () => {
        await store.recordConsent("user-1", "mcp_abc", "data:read");
        await store.saveRefreshToken("rt-1", REFRESH_RECORD, soon());

        expect(await store.revokeGrant("user-1", "mcp_abc")).toBe(true);
        expect(await store.consumeRefreshToken("rt-1")).toBeNull();
        expect(await store.listGrants("user-1")).toEqual([]);
    });

    it("revokes every token in the grant, not only the newest", async () => {
        await store.recordConsent("user-1", "mcp_abc", "data:read");
        await store.saveRefreshToken("rt-1", REFRESH_RECORD, soon());
        await store.saveRefreshToken("rt-2", { ...REFRESH_RECORD, family: "fam-2" }, soon());

        await store.revokeGrant("user-1", "mcp_abc");

        expect(await store.consumeRefreshToken("rt-1")).toBeNull();
        expect(await store.consumeRefreshToken("rt-2")).toBeNull();
    });

    it("does not touch another user's tokens for the same client", async () => {
        await store.recordConsent("user-1", "mcp_abc", "data:read");
        await store.recordConsent("user-2", "mcp_abc", "data:read");
        await store.saveRefreshToken("mine", REFRESH_RECORD, soon());
        await store.saveRefreshToken("theirs", { ...REFRESH_RECORD, uid: "user-2", family: "fam-2" }, soon());

        await store.revokeGrant("user-1", "mcp_abc");

        expect(await store.consumeRefreshToken("mine")).toBeNull();
        expect(await store.consumeRefreshToken("theirs")).not.toBeNull();
    });

    it("reports false when there was nothing to revoke", async () => {
        expect(await store.revokeGrant("user-1", "mcp_never")).toBe(false);
    });

    it("is idempotent", async () => {
        await store.recordConsent("user-1", "mcp_abc", "data:read");
        expect(await store.revokeGrant("user-1", "mcp_abc")).toBe(true);
        expect(await store.revokeGrant("user-1", "mcp_abc")).toBe(false);
    });
});

describe("hostile input reaches the database as data", () => {
    // Every value below goes through a bound parameter. If any of them were
    // interpolated, one of these would either throw or return the wrong row.
    const NASTY = [
        "'; DROP TABLE corabase.oauth_clients; --",
        "\\'; DELETE FROM corabase.oauth_refresh_tokens WHERE 't'='t",
        "$$; SELECT 1; $$",
        "line\nbreak\ttab",
        "unicode ☃ and emoji 🔐",
        "%s %d {} [] \" ' `"
    ];

    it.each(NASTY)("stores and returns %j unchanged as a client name", async (name) => {
        await store.registerClient({ ...CLIENT, clientId: `c_${name.length}`, clientName: name });
        expect((await store.getClient(`c_${name.length}`))?.clientName).toBe(name);
        // And the table is still there.
        expect(await tableExists("corabase.oauth_clients")).toBe(true);
    });

    it.each(NASTY)("survives %j as an authorization code", async (code) => {
        await store.saveAuthorizationCode(code, CODE_RECORD, soon());
        expect(await store.consumeAuthorizationCode(code)).toEqual(CODE_RECORD);
    });

    it.each(NASTY)("survives %j as a uid", async (uid) => {
        await store.recordConsent(uid, "mcp_abc", "data:read");
        const grants = await store.listGrants(uid);
        expect(grants).toHaveLength(1);
    });
});

describe("ensureTables refuses to report success it did not have", () => {
    /** A driver that drops every CREATE on the floor, as a failure would. */
    function swallowingDriver(db: PGlite): Pick<DataDriver, "admin"> {
        const driver: Pick<DataDriver, "admin"> = {
            admin: {
                async executeSql(sql: string, options?: { params?: unknown[] }) {
                    if (/^\s*CREATE\s+(TABLE|INDEX)/i.test(sql)) return [];
                    const result = await db.query<Record<string, unknown>>(sql, options?.params);
                    return result.rows;
                }
            }
        };
        return driver;
    }

    it("throws when the DDL silently failed", async () => {
        // `createDdlBootstrapper` catches and logs a failed statement instead of
        // throwing. Without the verification pass, this driver would produce a
        // clean `ensureTables()`, a mounted authorization server, and a 500 on
        // the first request — with one line in a boot log as the only evidence.
        const empty = new PGlite();
        await empty.exec("CREATE SCHEMA IF NOT EXISTS cora; CREATE SCHEMA IF NOT EXISTS corabase");

        const broken = createOAuthStore(swallowingDriver(empty));
        await expect(broken!.ensureTables()).rejects.toThrow(/tables were not created/);
        await empty.close();
    });

    it("names every missing table, so the log says what to fix", async () => {
        const empty = new PGlite();
        await empty.exec("CREATE SCHEMA IF NOT EXISTS cora; CREATE SCHEMA IF NOT EXISTS corabase");
        const broken = createOAuthStore(swallowingDriver(empty));

        const error = await broken!.ensureTables().catch((e: Error) => e);
        expect(String(error)).toContain("oauth_clients");
        expect(String(error)).toContain("oauth_authorization_codes");
        expect(String(error)).toContain("oauth_refresh_tokens");
        expect(String(error)).toContain("oauth_consents");
        await empty.close();
    });

    it("returns null for a driver with no SQL at all", () => {
        // A custom driver. The surface declines to mount rather than half-mounting.
        expect(createOAuthStore({ admin: undefined })).toBeNull();
    });
});

describe("revokeTokenForClient (RFC 7009)", () => {
    beforeEach(async () => {
        await store.registerClient(CLIENT);
    });

    it("revokes the family the token belongs to", async () => {
        await store.saveRefreshToken("rt-1", REFRESH_RECORD, soon());
        await store.saveRefreshToken("rt-2", REFRESH_RECORD, soon());   // same family

        expect(await store.revokeTokenForClient("rt-1", "mcp_abc")).toBe(true);
        expect(await store.consumeRefreshToken("rt-2")).toBeNull();
    });

    it("does NOTHING for a token belonging to another client", async () => {
        // The property the whole method exists for. Consuming first — the shape
        // this replaced — would mark the token spent, and a spent token makes
        // the legitimate holder's next refresh look like a replay, killing the
        // family. Anyone who learned a token string could destroy the grant.
        await store.saveRefreshToken("rt-1", REFRESH_RECORD, soon());

        expect(await store.revokeTokenForClient("rt-1", "mcp_someone_else")).toBe(false);

        // Still spendable, and spending it does not trip replay detection.
        expect(await store.consumeRefreshToken("rt-1")).not.toBeNull();
    });

    it("does nothing for a token that never existed", async () => {
        expect(await store.revokeTokenForClient("made-up", "mcp_abc")).toBe(false);
    });

    it("leaves another family alone", async () => {
        await store.saveRefreshToken("a-1", REFRESH_RECORD, soon());
        await store.saveRefreshToken("b-1", { ...REFRESH_RECORD, family: "fam-2" }, soon());

        await store.revokeTokenForClient("a-1", "mcp_abc");

        expect(await store.consumeRefreshToken("a-1")).toBeNull();
        expect(await store.consumeRefreshToken("b-1")).not.toBeNull();
    });

    it("is idempotent — a second revoke reports nothing left to do", async () => {
        await store.saveRefreshToken("rt-1", REFRESH_RECORD, soon());
        expect(await store.revokeTokenForClient("rt-1", "mcp_abc")).toBe(true);
        expect(await store.revokeTokenForClient("rt-1", "mcp_abc")).toBe(false);
    });

    it("looks the token up by hash, not by value", async () => {
        await store.saveRefreshToken("rt-secret", REFRESH_RECORD, soon());
        const res = await db.query(`SELECT token_hash FROM corabase.oauth_refresh_tokens`);
        expect(String((res.rows[0] as { token_hash: string }).token_hash)).not.toBe("rt-secret");
        expect(await store.revokeTokenForClient("rt-secret", "mcp_abc")).toBe(true);
    });
});

describe("confirmations", () => {
    it("spends a jti once, however many replicas race for it", async () => {
        const results = await Promise.all([1, 2, 3].map(() => store.consumeConfirmation("jti-1", soon())));
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await store.consumeConfirmation("jti-1", soon())).toBe(false);
        expect(await store.consumeConfirmation("jti-2", soon())).toBe(true);
    });

    it("forgets a spent jti an hour after its token expired", async () => {
        await store.consumeConfirmation("old", new Date(Date.now() - 2 * 3600_000));
        await store.consumeConfirmation("trigger-sweep", soon());
        // The sweep is not awaited by the call that starts it.
        await new Promise(resolve => setTimeout(resolve, 50));
        const res = await db.query(`SELECT jti FROM corabase.mcp_confirmations ORDER BY jti`);
        expect((res.rows as { jti: string }[]).map(row => row.jti)).toEqual(["trigger-sweep"]);
    });
});
