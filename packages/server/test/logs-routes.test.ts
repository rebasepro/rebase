import { describe, it, expect, beforeEach } from "@jest/globals";
import { Hono } from "hono";
import type { HonoEnv } from "../src/api/types";
import logsRoutes, { logMiddleware, addLog, logBuffer, sourceForRequestPath } from "../src/api/logs-routes";

/**
 * The Logs Explorer reads `/api/logs`. Both halves of that were dead: the router
 * was never mounted and nothing ever fed the buffer, so the view polled a route
 * that did not exist and rendered "No log entries yet" forever.
 *
 * These tests compose the pieces the way `configureMiddlewares` and `initCorabase`
 * now do — record requests through `logMiddleware`, serve them from the router
 * mounted at `/api/logs`.
 */
function buildApp(): Hono {
    const app = new Hono();
    // Including the exclusion, which is part of that wiring: the stream
    // subscribes before the response is returned, so without it the first thing
    // every reader sees is a log entry about itself connecting.
    app.use("/api/*", logMiddleware({ ignorePaths: ["/api/logs/stream"] }));
    app.get("/api/ping", (c) => c.json({ ok: true }));
    app.route("/api/logs", logsRoutes);
    return app;
}

/** Drain the shared ring buffer so each test starts from a known state. */
function clearBuffer(): void {
    const entries = logBuffer.query({ limit: 100000 }).entries;
    // The buffer is a module-level singleton with no reset; drop what is there
    // by consuming its internal array through the only handle we are given.
    // `buffer` is private and the singleton has no reset; Reflect is the
    // only typed way to write a private field from outside the class.
    Reflect.set(logBuffer, "buffer", []);
    expect(entries).toBeDefined();
}

/** How many tails follow the buffer: its private `listeners`, read through Reflect and narrowed. */
function listenerCount(): number {
    const listeners: unknown = Reflect.get(logBuffer, "listeners");
    if (!(listeners instanceof Set)) throw new Error("logBuffer.listeners is not a Set");
    return listeners.size;
}

describe("logs routes", () => {
    beforeEach(() => {
        clearBuffer();
    });

    it("serves an empty result before anything is logged", async () => {
        const app = buildApp();
        const res = await app.request("/api/logs");

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ entries: [],
total: 0 });
    });

    it("records requests that pass through the middleware", async () => {
        const app = buildApp();
        await app.request("/api/ping");

        const res = await app.request("/api/logs");
        const body = await res.json() as { entries: { message: string; source: string; level: string }[] };

        const ping = body.entries.find(e => e.message.includes("/api/ping"));
        expect(ping).toBeDefined();
        expect(ping!.source).toBe("api");
        expect(ping!.level).toBe("info");
        expect(ping!.message).toMatch(/^GET \/api\/ping 200 \d+ms$/);
    });

    it("files a request under the subsystem its path addresses, so the Source filter finds it", async () => {
        // Every request was filed as `api`, so choosing Source = Auth in the
        // Logs Explorer hid every sign-in, and Storage every upload.
        const app = new Hono();
        app.use("/api/*", logMiddleware({ basePath: "/api", ignorePaths: ["/api/logs/stream"] }));
        app.post("/api/auth/login", (c) => c.json({ error: "no" }, 401));
        app.post("/api/oauth/token", (c) => c.json({ ok: true }));
        app.post("/api/storage/upload", (c) => c.json({ ok: true }));
        app.get("/api/data/posts", (c) => c.json({ ok: true }));
        app.get("/api/authors", (c) => c.json({ ok: true }));
        app.route("/api/logs", logsRoutes);

        await app.request("/api/auth/login", { method: "POST" });
        await app.request("/api/oauth/token", { method: "POST" });
        await app.request("/api/storage/upload", { method: "POST" });
        await app.request("/api/data/posts");
        await app.request("/api/authors");

        const sourceOf = async (path: string) => {
            const body = await (await app.request("/api/logs")).json() as { entries: { message: string; source: string }[] };
            return body.entries.find(e => e.message.includes(` ${path} `))?.source;
        };
        expect(await sourceOf("/api/auth/login")).toBe("auth");
        expect(await sourceOf("/api/oauth/token")).toBe("auth");
        expect(await sourceOf("/api/storage/upload")).toBe("storage");
        expect(await sourceOf("/api/data/posts")).toBe("api");
        // A segment that only starts like one is not it.
        expect(await sourceOf("/api/authors")).toBe("api");

        const auth = await (await app.request("/api/logs?source=auth")).json() as { entries: { message: string }[] };
        expect(auth.entries.map(e => e.message)).toEqual([
            expect.stringMatching(/^POST \/api\/oauth\/token 200/),
            expect.stringMatching(/^POST \/api\/auth\/login 401/)
        ]);
    });

    it("is told the base path by the middleware wiring production runs", async () => {
        const { configureMiddlewares } = await import("../src/init/middlewares");
        const app = new Hono<HonoEnv>();
        configureMiddlewares(app, "/v1", false, { corsHandled: true, compression: false });
        app.post("/v1/auth/login", (c) => c.json({ error: "no" }, 401));

        await app.request("/v1/auth/login", { method: "POST" });

        const entry = logBuffer.query({ limit: 100 }).entries.find(e => e.message.startsWith("POST /v1/auth/login"));
        expect(entry?.source).toBe("auth");
    });

    it("reads the subsystem after the base path, wherever the API is mounted", () => {
        expect(sourceForRequestPath("/v2/auth/session", "/v2")).toBe("auth");
        expect(sourceForRequestPath("/storage/file/a.png", "")).toBe("storage");
        // Outside the base path, nothing is assumed about the first segment.
        expect(sourceForRequestPath("/auth/session", "/api")).toBe("api");
        expect(sourceForRequestPath("/apiauth/x", "/api")).toBe("api");
    });

    it("filters by level, source and search text", async () => {
        addLog("error", "auth", "sign-in failed for user");
        addLog("info", "storage", "uploaded avatar.png");

        const app = buildApp();

        const errors = await (await app.request("/api/logs?level=error")).json() as { entries: unknown[] };
        expect(errors.entries).toHaveLength(1);

        const storage = await (await app.request("/api/logs?source=storage")).json() as { entries: unknown[] };
        expect(storage.entries).toHaveLength(1);

        const search = await (await app.request("/api/logs?search=avatar")).json() as { entries: { message: string }[] };
        expect(search.entries).toHaveLength(1);
        expect(search.entries[0].message).toContain("avatar.png");
    });

    it("reads `level` as a floor: warn is warnings and errors", async () => {
        // An exact match hid every error from somebody who asked for
        // warnings, and the CLI's `--level` — which passes this parameter —
        // is a floor everywhere else it is read.
        addLog("debug", "system", "a debug line");
        addLog("info", "system", "an info line");
        addLog("warn", "system", "a warning");
        addLog("error", "system", "an error");

        const app = buildApp();
        // `source=system`: the reads themselves are recorded, as `api`.
        const messages = async (level: string) =>
            (await (await app.request(`/api/logs?source=system&level=${level}`)).json() as { entries: { message: string }[] })
                .entries.map(e => e.message);

        expect(await messages("warn")).toEqual(["an error", "a warning"]);
        expect(await messages("error")).toEqual(["an error"]);
        expect(await messages("info")).toEqual(["an error", "a warning", "an info line"]);
        expect(await messages("debug")).toHaveLength(4);
        // The stdout record's spelling, and any case.
        expect(await messages("WARNING")).toEqual(["an error", "a warning"]);
    });

    it("refuses a level it does not know rather than answering an empty log", async () => {
        addLog("error", "system", "an error");
        const app = buildApp();

        const res = await app.request("/api/logs?level=warnings");
        expect(res.status).toBe(400);
        const body = await res.json() as { error: { code: string; message: string } };
        expect(body.error.code).toBe("INVALID_PARAM");
        expect(body.error.message).toContain("debug, info, warn or error");
        expect((await app.request("/api/logs/stream?level=loud")).status).toBe(400);
    });

    it("finds an entry by a metadata value, not only by its message", async () => {
        // The id somebody has in hand — from a client's error report, a job,
        // a user — is in a field, not in the message.
        addLog("error", "system", "Function threw", { requestId: "req-7f3a", jobId: "nightly", attempt: 3, detail: { table: "Invoices" } });
        addLog("error", "system", "Another failure", { requestId: "req-0000" });

        const app = buildApp();
        const find = async (search: string) =>
            (await (await app.request(`/api/logs?search=${encodeURIComponent(search)}`)).json() as { entries: { message: string }[] })
                .entries.map(e => e.message);

        expect(await find("REQ-7F3A")).toEqual(["Function threw"]);
        // A number, and a value inside a nested object, as their JSON text.
        expect(await find("invoices")).toEqual(["Function threw"]);
        // Keys are not searched: every entry has a `requestId`.
        expect(await find("requestid")).toEqual([]);
    });

    it("finds a request entry by its request id", async () => {
        const app = new Hono<HonoEnv>();
        app.use("/api/*", async (c, next) => {
            c.set("requestId", "rid-42abc");
            await next();
        });
        app.use("/api/*", logMiddleware({ ignorePaths: ["/api/logs/stream"] }));
        app.get("/api/ping", (c) => c.json({ ok: true }));
        app.route("/api/logs", logsRoutes);

        await app.request("/api/ping");
        const body = await (await app.request("/api/logs?search=rid-42")).json() as { entries: { message: string }[] };
        expect(body.entries.map(e => e.message)).toEqual([expect.stringMatching(/^GET \/api\/ping 200/)]);
    });

    it("returns the newest entries first and honours limit", async () => {
        addLog("info", "system", "first");
        addLog("info", "system", "second");
        addLog("info", "system", "third");

        const app = buildApp();
        const body = await (await app.request("/api/logs?limit=2")).json() as {
            entries: { message: string }[];
            total: number;
        };

        expect(body.total).toBe(3);
        expect(body.entries.map(e => e.message)).toEqual(["third", "second"]);
    });

    it("takes `offset=0` as the first page, the way every pager starts", async () => {
        // The offset was bounded like a limit — at least 1 — so the first page
        // of any pager that sends its offset explicitly was a 400.
        addLog("info", "system", "first");
        addLog("info", "system", "second");

        const app = buildApp();
        const page = async (offset: number) => {
            const res = await app.request(`/api/logs?source=system&limit=1&offset=${offset}`);
            expect(res.status).toBe(200);
            return (await res.json() as { entries: { message: string }[] }).entries.map(e => e.message);
        };

        expect(await page(0)).toEqual(["second"]);
        expect(await page(1)).toEqual(["first"]);
        expect((await app.request("/api/logs?offset=-1")).status).toBe(400);
    });

    it("exposes the latest entries for polling", async () => {
        addLog("info", "system", "recent");

        const app = buildApp();
        const body = await (await app.request("/api/logs/latest?count=1")).json() as {
            entries: { message: string }[];
        };

        expect(body.entries).toHaveLength(1);
        expect(body.entries[0].message).toBe("recent");
    });
});

/**
 * The tail.
 *
 * `/api/logs/stream` replaced a 3-second poll from the Logs Explorer, so what
 * these cover is the part a poll got for free and a stream has to earn: that the
 * backlog and the live entries arrive on one connection with no gap between
 * them, that the filter means the same thing in both halves, and that a client
 * going away takes its subscription with it.
 */
describe("logs stream", () => {
    beforeEach(() => {
        clearBuffer();
    });

    /**
     * Read SSE frames off a response until `count` have arrived.
     *
     * `cancel: false` leaves the reader attached — cancelling it is itself one of
     * the two ways a disconnect reaches the handler, so a test about the other
     * one has to not do it.
     */
    async function readFrames(
        res: Response,
        count: number,
        { cancel = true }: { cancel?: boolean } = {}
    ): Promise<{ event: string; data: unknown }[]> {
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        const frames: { event: string; data: unknown }[] = [];
        let buffer = "";

        while (frames.length < count) {
            const { done, value } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let boundary = buffer.indexOf("\n\n");
            while (boundary !== -1) {
                const raw = buffer.slice(0, boundary);
                buffer = buffer.slice(boundary + 2);
                boundary = buffer.indexOf("\n\n");
                const eventLine = raw.split("\n").find(l => l.startsWith("event: "));
                const dataLine = raw.split("\n").find(l => l.startsWith("data: "));
                if (!dataLine) continue; // a `: ping` comment carries nothing
                frames.push({
                    event: eventLine ? eventLine.slice("event: ".length) : "message",
                    data: JSON.parse(dataLine.slice("data: ".length))
                });
            }
        }
        if (cancel) await reader.cancel();
        return frames;
    }

    it("opens with the current window, oldest first", async () => {
        addLog("info", "system", "first");
        addLog("info", "system", "second");

        const app = buildApp();
        const controller = new AbortController();
        const res = await app.request("/api/logs/stream", { signal: controller.signal });

        expect(res.status).toBe(200);
        expect(res.headers.get("Content-Type")).toContain("text/event-stream");
        // Reverse proxies buffer text responses by default, which would hold the
        // whole tail back until something else flushed it.
        expect(res.headers.get("X-Accel-Buffering")).toBe("no");

        const [snapshot] = await readFrames(res, 1);
        controller.abort();

        expect(snapshot.event).toBe("snapshot");
        const body = snapshot.data as { entries: { message: string }[]; total: number };
        expect(body.total).toBe(2);
        // The view appends; both frames are oldest-first so it never has to sort.
        expect(body.entries.map(e => e.message)).toEqual(["first", "second"]);
    });

    it("names the instance whose log it is", async () => {
        // The ring is this process's memory. With more than one replica the
        // view has to say whose log it shows.
        const previous = process.env.HOSTNAME;
        process.env.HOSTNAME = "api-7d9f-xk2";
        try {
            const app = buildApp();
            const controller = new AbortController();
            const res = await app.request("/api/logs/stream", { signal: controller.signal });
            const [snapshot] = await readFrames(res, 1);
            controller.abort();

            expect((snapshot.data as { instance?: string }).instance).toBe("api-7d9f-xk2");
        } finally {
            if (previous === undefined) delete process.env.HOSTNAME;
            else process.env.HOSTNAME = previous;
        }
    });

    it("appends entries logged after the connection opened", async () => {
        const app = buildApp();
        const controller = new AbortController();
        const res = await app.request("/api/logs/stream", { signal: controller.signal });

        const reading = readFrames(res, 2);
        // Ahead of the first flush window, so this lands on the live path rather
        // than in the snapshot.
        await new Promise(resolve => setTimeout(resolve, 50));
        addLog("warn", "auth", "sign-in failed");

        const [snapshot, append] = await reading;
        controller.abort();

        expect((snapshot.data as { entries: unknown[] }).entries).toHaveLength(0);
        expect(append.event).toBe("append");
        const entries = (append.data as { entries: { message: string }[] }).entries;
        expect(entries.map(e => e.message)).toEqual(["sign-in failed"]);
    });

    it("coalesces a burst into one frame", async () => {
        const app = buildApp();
        const controller = new AbortController();
        const res = await app.request("/api/logs/stream", { signal: controller.signal });

        const reading = readFrames(res, 2);
        await new Promise(resolve => setTimeout(resolve, 50));
        for (let i = 0; i < 25; i++) addLog("info", "api", `GET /api/thing ${i}`);

        const [, append] = await reading;
        controller.abort();

        // One frame, not 25: a browser cannot render a re-render per request the
        // server handles, and that is exactly when logs are worth watching.
        expect((append.data as { entries: unknown[] }).entries).toHaveLength(25);
    });

    it("applies the same filter to the backlog and the live entries", async () => {
        addLog("error", "auth", "backlog error");
        addLog("info", "storage", "backlog noise");

        const app = buildApp();
        const controller = new AbortController();
        const res = await app.request("/api/logs/stream?level=error", { signal: controller.signal });

        const reading = readFrames(res, 2);
        await new Promise(resolve => setTimeout(resolve, 50));
        addLog("info", "system", "live noise");
        addLog("error", "system", "live error");

        const [snapshot, append] = await reading;
        controller.abort();

        expect((snapshot.data as { entries: { message: string }[] }).entries.map(e => e.message))
            .toEqual(["backlog error"]);
        expect((append.data as { entries: { message: string }[] }).entries.map(e => e.message))
            .toEqual(["live error"]);
    });

    it("reads `level` as the same floor live as in the backlog", async () => {
        addLog("warn", "system", "backlog warning");
        addLog("info", "system", "backlog info");

        const app = buildApp();
        const controller = new AbortController();
        const res = await app.request("/api/logs/stream?level=warn", { signal: controller.signal });

        const reading = readFrames(res, 2);
        await new Promise(resolve => setTimeout(resolve, 50));
        addLog("info", "system", "live info");
        addLog("error", "system", "live error");
        addLog("warn", "system", "live warning");

        const [snapshot, append] = await reading;
        controller.abort();

        expect((snapshot.data as { entries: { message: string }[] }).entries.map(e => e.message))
            .toEqual(["backlog warning"]);
        expect((append.data as { entries: { message: string }[] }).entries.map(e => e.message))
            .toEqual(["live error", "live warning"]);
    });

    it("searches metadata live as well as in the backlog", async () => {
        addLog("error", "system", "backlog failure", { requestId: "req-abc" });
        addLog("error", "system", "backlog other", { requestId: "req-xyz" });

        const app = buildApp();
        const controller = new AbortController();
        const res = await app.request("/api/logs/stream?search=req-abc", { signal: controller.signal });

        const reading = readFrames(res, 2);
        await new Promise(resolve => setTimeout(resolve, 50));
        addLog("info", "system", "live other", { requestId: "req-xyz" });
        addLog("info", "system", "live match", { requestId: "req-abc" });

        const [snapshot, append] = await reading;
        controller.abort();

        expect((snapshot.data as { entries: { message: string }[] }).entries.map(e => e.message))
            .toEqual(["backlog failure"]);
        expect((append.data as { entries: { message: string }[] }).entries.map(e => e.message))
            .toEqual(["live match"]);
    });

    it("drops its subscription when the client goes away", async () => {
        const app = buildApp();
        const controller = new AbortController();
        const res = await app.request("/api/logs/stream", { signal: controller.signal });

        await readFrames(res, 1, { cancel: false });
        const subscribed = () => listenerCount();
        expect(subscribed()).toBe(1);

        controller.abort();
        // The loop notices on its next tick; a listener left behind would hold
        // its pending-entry array for the life of the process.
        await new Promise(resolve => setTimeout(resolve, 400));
        expect(subscribed()).toBe(0);
    });

    it("does not record the reader in its own log", async () => {
        const app = new Hono();
        app.use("/api/*", logMiddleware({ ignorePaths: ["/api/logs/stream"] }));
        app.route("/api/logs", logsRoutes);

        const controller = new AbortController();
        const res = await app.request("/api/logs/stream", { signal: controller.signal });
        const [snapshot] = await readFrames(res, 1);
        controller.abort();

        // Not "GET /api/logs/stream 200 0ms": the reader is subscribed by the
        // time the middleware runs, so it would be the first thing it saw.
        expect((snapshot.data as { entries: unknown[] }).entries).toHaveLength(0);
        expect(logBuffer.query({ limit: 100 }).entries).toHaveLength(0);
    });
});
