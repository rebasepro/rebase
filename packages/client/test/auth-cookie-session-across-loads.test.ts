import { afterEach, describe, expect, it, jest } from "@jest/globals";
import type { AuthChangeEvent } from "@corabase/types";
import { createMemoryStorage, createCorabaseClient, type AuthStorage } from "../src/index";

/**
 * A cookie-mode session across page loads.
 *
 * In cookie mode the refresh token is an HttpOnly cookie the page cannot read,
 * so the client restores a session on load by asking the server
 * (`POST /auth/refresh`), and it asks on every load: only the server can see
 * whether the browser holds the cookie. A client that remembered "this browser
 * has no session" to skip the question would miss a cookie set by a sign-in
 * somewhere else — another app on a shared `cookieAuth.domain`, which is what
 * that option is for — so it does not.
 *
 * Only that load-time question says it is one (`{ "probe": true }`), and a
 * server that knows the probe answers it `204 No Content` when the browser
 * presents no cookie at all: "nobody is signed in here" is the usual answer
 * on a first visit, and a 401 put a red line in every new user's console. A
 * server from before the probe answers `401 NO_SESSION`, which means the same.
 */

const HOUR = 3_600_000;

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    return { promise, resolve };
}

const user = { uid: "u1", email: "u1@example.com", displayName: "U1" };

/**
 * A backend in cookie mode and the browser's cookie jar in front of it. The jar
 * holds the refresh cookie or not; a page load is a new client over the same
 * jar and the same storage, as in one browser.
 */
function createBrowser() {
    const browser = {
        /** Whether the jar holds a refresh cookie, and whether the server knows it. */
        cookie: "none" as "none" | "live" | "unknown-to-server",
        /** A live cookie's session the server has since refused: revoked, or its account disabled. */
        refused: undefined as "SESSION_REVOKED" | "ACCOUNT_DISABLED" | undefined,
        refreshGate: undefined as Promise<void> | undefined,
        /** Whether the server answers the load-time probe (`{ probe: true }`) with 204. */
        knowsProbe: true,
        storage: createMemoryStorage() as AuthStorage,
        paths: [] as string[],
        /** The body of every `/auth/refresh`, in order. */
        refreshBodies: [] as string[]
    };
    const fetchFn = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const path = url.replace("http://api.test/api", "");
        const headers = (init?.headers ?? {}) as Record<string, string>;
        browser.paths.push(path);
        const session = () => json({
            tokens: { accessToken: "a-live", refreshToken: "", accessTokenExpiresAt: Date.now() + HOUR },
            user
        });
        if (path === "/auth/refresh") {
            // What the request carried was decided when it was sent.
            const carried = browser.cookie;
            const sent = typeof init?.body === "string" ? init.body : "";
            browser.refreshBodies.push(sent);
            await browser.refreshGate;
            if (carried === "none") {
                const probe = sent !== "" && (JSON.parse(sent) as { probe?: unknown }).probe === true;
                if (probe && browser.knowsProbe) return new Response(null, { status: 204 });
                return json({ error: { code: "NO_SESSION", message: "No refresh token presented" } }, 401);
            }
            if (carried === "unknown-to-server") return json({ error: { code: "INVALID_TOKEN", message: "Invalid refresh token" } }, 401);
            if (browser.refused) {
                // The server clears the cookie with a refusal like this one.
                browser.cookie = "none";
                return json({ error: { code: browser.refused, message: "refused" } }, 401);
            }
            return session();
        }
        if (path === "/auth/login") {
            browser.cookie = "live";
            return session();
        }
        if (path === "/auth/logout") {
            browser.cookie = "none";
            return json({ success: true });
        }
        if (path === "/auth/me") return json({ user });
        if (path.startsWith("/data/")) {
            if (browser.refused) return json({ error: { code: browser.refused, message: "refused" } }, 401);
            return headers.Authorization === "Bearer a-live"
                ? json({ data: [{ id: "mine" }], meta: { total: 1, hasMore: false } })
                : json({ error: { code: "TOKEN_EXPIRED", message: "expired" } }, 401);
        }
        return json({ error: { code: "NOT_FOUND", message: path } }, 404);
    }) as typeof fetch;

    const clients: { close: () => void }[] = [];
    return {
        browser,
        /** A page load: a new client, in this browser. */
        load() {
            const client = createCorabaseClient({
                baseUrl: "http://api.test",
                realtime: false,
                fetch: fetchFn,
                auth: { authFlowMode: "cookie", storage: browser.storage }
            });
            clients.push(client);
            return client;
        },
        refreshes: () => browser.paths.filter((p) => p === "/auth/refresh").length,
        close: () => clients.splice(0).forEach((c) => c.close())
    };
}

const browsers: { close: () => void }[] = [];
function browser() {
    const b = createBrowser();
    browsers.push(b);
    return b;
}
afterEach(() => {
    browsers.splice(0).forEach((b) => b.close());
});

describe("a cookie-mode session", () => {
    it("is restored on the next load after a sign-in", async () => {
        const b = browser();
        const first = b.load();
        await first.auth.isInitialized();
        await first.auth.signInWithEmail("u1@example.com", "pw");

        const second = b.load();
        await second.auth.isInitialized();
        expect(second.auth.restoreOutcome()).toBe("restored");
        expect(second.auth.getSession()?.user.uid).toBe("u1");
    });

    it("is restored on load when the browser holds a live cookie", async () => {
        const b = browser();
        b.browser.cookie = "live";

        const page = b.load();
        await page.auth.isInitialized();
        expect(page.auth.restoreOutcome()).toBe("restored");
        expect(b.refreshes()).toBe(1);
    });

    it("signed in by another tab while this one was asking is restored on the next load", async () => {
        const b = browser();
        const gate = deferred();
        b.browser.refreshGate = gate.promise;

        // This tab's restore goes out with no cookie, and waits.
        const asking = b.load();
        // Another tab signs in meanwhile.
        b.browser.refreshGate = undefined;
        const other = b.load();
        await other.auth.isInitialized();
        await other.auth.signInWithEmail("u1@example.com", "pw");
        // The first tab's answer, NO_SESSION, lands after the sign-in.
        gate.resolve();
        await asking.auth.isInitialized();

        const next = b.load();
        await next.auth.isInitialized();
        expect(next.auth.restoreOutcome()).toBe("restored");
    });

    it("still refreshes an access token that has expired", async () => {
        const b = browser();
        b.browser.cookie = "live";
        const page = b.load();
        await page.auth.isInitialized();
        const before = b.refreshes();

        await expect(page.auth.refreshSession()).resolves.toMatchObject({ accessToken: "a-live" });
        expect(b.refreshes()).toBe(before + 1);
    });

    it.each(["SESSION_REVOKED", "ACCOUNT_DISABLED"] as const)(
        "is signed out at once when a request is refused with %s",
        async (code) => {
            const b = browser();
            b.browser.cookie = "live";
            const page = b.load();
            await page.auth.isInitialized();
            const events: AuthChangeEvent[] = [];
            page.auth.onAuthStateChange((event) => { events.push(event); });

            // An admin revoked the session, or disabled the account: the
            // token is refused on the next request, not at the next hourly
            // refresh. The request's 401 refreshes, the refresh is refused
            // the same way, and the session ends there.
            b.browser.refused = code;
            await expect(page.data.table("posts").find({ limit: 1 })).rejects.toMatchObject({ status: 401, code });
            expect(events).toEqual(["SIGNED_OUT"]);
            expect(page.auth.getSession()).toBeNull();
            expect(b.refreshes()).toBe(2);

            // The refusal cleared the cookie; the next load asks, and is told
            // there is none.
            b.browser.refused = undefined;
            const next = b.load();
            await next.auth.isInitialized();
            expect(next.auth.restoreOutcome()).toBe("none");
            expect(b.refreshes()).toBe(3);
        }
    );

    it("is signed out when its refresh is refused, and the next load still asks", async () => {
        const b = browser();
        b.browser.cookie = "live";
        const page = b.load();
        await page.auth.isInitialized();
        const events: AuthChangeEvent[] = [];
        page.auth.onAuthStateChange((event) => { events.push(event); });

        // The server no longer recognises the cookie, and the access token
        // is refused: the request's 401 refreshes, the refresh is refused.
        b.browser.cookie = "unknown-to-server";
        page.setToken("a-stale");
        await expect(page.data.table("posts").find({ limit: 1 })).rejects.toMatchObject({ status: 401 });
        expect(events).toContain("SIGNED_OUT");
        expect(page.auth.getSession()).toBeNull();

        // A token that was presented and refused may be a sibling tab's stale
        // one; the next load has to ask, not assume.
        const before = b.refreshes();
        b.browser.cookie = "live";
        const next = b.load();
        await next.auth.isInitialized();
        expect(b.refreshes()).toBe(before + 1);
        expect(next.auth.restoreOutcome()).toBe("restored");
    });
});

describe("the load-time probe", () => {
    it("on a first visit asks once, as a probe, and is told nobody is signed in without an error", async () => {
        const b = browser();
        const errors = jest.spyOn(console, "error").mockImplementation(() => undefined);
        try {
            const page = b.load();
            await page.auth.isInitialized();

            expect(b.browser.refreshBodies).toEqual([JSON.stringify({ probe: true })]);
            expect(page.auth.restoreOutcome()).toBe("none");
            expect(page.auth.getSession()).toBeNull();
            expect(errors).not.toHaveBeenCalled();
        } finally {
            errors.mockRestore();
        }
    });

    it("against a server from before the probe, a 401 NO_SESSION still restores nothing", async () => {
        const b = browser();
        b.browser.knowsProbe = false;

        const page = b.load();
        await page.auth.isInitialized();

        expect(b.browser.refreshBodies).toEqual([JSON.stringify({ probe: true })]);
        expect(page.auth.restoreOutcome()).toBe("none");
        expect(page.auth.getSession()).toBeNull();
    });

    it("probes and restores the session a live cookie holds", async () => {
        const b = browser();
        b.browser.cookie = "live";

        const page = b.load();
        await page.auth.isInitialized();

        expect(b.browser.refreshBodies).toEqual([JSON.stringify({ probe: true })]);
        expect(page.auth.restoreOutcome()).toBe("restored");
    });

    it("is not what a refresh of a session in memory sends", async () => {
        const b = browser();
        b.browser.cookie = "live";
        const page = b.load();
        await page.auth.isInitialized();

        await page.auth.refreshSession();

        expect(b.browser.refreshBodies.slice(1)).toEqual([JSON.stringify({})]);
    });

    it("is not what an explicit refreshSession() sends with nobody signed in, which is refused as before", async () => {
        const b = browser();
        const page = b.load();
        await page.auth.isInitialized();

        await expect(page.auth.refreshSession()).rejects.toMatchObject({ status: 401, code: "NO_SESSION" });
        expect(b.browser.refreshBodies.slice(1)).toEqual([JSON.stringify({})]);
    });

    it("tells a refreshSession() that shared it while it was asking that nobody is signed in", async () => {
        const b = browser();
        const gate = deferred();
        b.browser.refreshGate = gate.promise;
        const page = b.load();

        const shared = page.auth.refreshSession();
        gate.resolve();

        await expect(shared).rejects.toMatchObject({ code: "NOT_SIGNED_IN" });
        await page.auth.isInitialized();
        expect(page.auth.restoreOutcome()).toBe("none");
        expect(b.refreshes()).toBe(1);
    });
});
