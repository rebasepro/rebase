/**
 * What the admin surfaces do with a parameter they cannot use.
 *
 * The data plane refuses one: `?limit=abc` is a 400 naming the bound. The admin
 * routers each did something else, and each did it silently — `parseInt` into
 * `NaN`, then a query that fails, or a window that slices to nothing, or a
 * default that quietly replaces what was asked for. A caller cannot tell any of
 * those from "there is nothing here", which is the answer they all produce.
 *
 * These four routers had no route-level tests at all. This is the first.
 */

import { describe, it, expect, jest } from "@jest/globals";
import { Hono } from "hono";
import { createCronRoutes } from "../src/cron/cron-routes";
import { createLogsRoutes, logBuffer } from "../src/api/logs-routes";
import { createFunctionRoutes } from "../src/functions/function-routes";
import { createSchemaEditorRoutes, createTableSourceEditor } from "../src/api/schema-editor-routes";
import { CronScheduler } from "../src/cron/cron-scheduler";
import type { HonoEnv } from "../src/api/types";

const mount = (router: Hono<HonoEnv>, at = "/") => {
    const app = new Hono<HonoEnv>();
    app.route(at, router);
    return app;
};

describe("GET /admin/cron/:id/logs", () => {
    const scheduler = new CronScheduler();
    jest.spyOn(scheduler, "getJob").mockReturnValue({
        id: "nightly", name: "Nightly", schedule: "0 3 * * *", enabled: true, state: "idle", totalRuns: 0, totalFailures: 0
    });
    const getJobLogsFromDb = jest.spyOn(scheduler, "getJobLogsFromDb").mockResolvedValue([]);

    const app = mount(createCronRoutes(scheduler));

    it("refuses a limit that is not a number", async () => {
        // It used to reach the store as `NaN`: Postgres rejects `LIMIT NaN`, the
        // store logs and returns `[]`, and the caller is told 200 with no logs —
        // which reads as "this job has never run".
        const res = await app.request("/nightly/logs?limit=abc");
        expect(res.status).toBe(400);
        expect((await res.json() as { error: { code: string } }).error.code).toBe("INVALID_LIMIT");
    });

    it("refuses a negative limit", async () => {
        expect((await app.request("/nightly/logs?limit=-5")).status).toBe(400);
    });

    it("takes a limit it can use", async () => {
        const res = await app.request("/nightly/logs?limit=10");
        expect(res.status).toBe(200);
        expect(getJobLogsFromDb).toHaveBeenCalledWith("nightly", 10);
    });

    it("defaults when none is given", async () => {
        expect((await app.request("/nightly/logs")).status).toBe(200);
    });
});

describe("the logs windows", () => {
    const app = mount(createLogsRoutes());

    it.each([
        ["/?limit=abc"],
        ["/?limit=-5"],
        ["/?limit=0"],
        ["/latest?count=abc"],
        ["/latest?count=-1"]
    ])("refuses %s", async (path) => {
        const res = await app.request(path);
        expect(res.status).toBe(400);
        expect((await res.json() as { error: { code: string } }).error.code).toBe("INVALID_PARAM");
    });

    it("still answers when nothing is asked for", async () => {
        const res = await app.request("/latest");
        expect(res.status).toBe(200);
        expect(Array.isArray((await res.json() as { entries: unknown[] }).entries)).toBe(true);
        expect(logBuffer).toBeDefined();
    });

    it("refuses a window larger than the buffer rather than clamping it", async () => {
        // A clamped answer is indistinguishable from "that is all there is".
        expect((await app.request("/?limit=10001")).status).toBe(400);
    });
});

describe("GET /functions", () => {
    it("advertises the path it is actually mounted at", async () => {
        // The listing hardcoded `/functions/<name>`, which is wrong under every
        // `basePath` — including the default `/api`.
        const router = createFunctionRoutes(
            [{ name: "hello", app: new Hono<HonoEnv>() }],
            [],
            "/api/functions"
        );
        // The listing needs a resolved identity; the server's auth middleware
        // runs ahead of this router, so stand in for it here.
        const app = new Hono<HonoEnv>();
        app.use("*", async (c, next) => { c.set("user", { uid: "u1", roles: [] }); await next(); });
        app.route("/api/functions", router);
        const res = await app.request("/api/functions");
        expect(res.status).toBe(200);
        const body = await res.json() as { functions: { name: string; endpoint: string }[] };
        expect(body.functions).toEqual([{ name: "hello", endpoint: "/api/functions/hello" }]);
    });
});

describe("POST /admin/schema-editor/*", () => {
    const app = mount(createSchemaEditorRoutes(createTableSourceEditor("/tmp/corabase-schema-editor-test")));

    const post = (path: string, body: string) => app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body
    });

    it("refuses a body with no patches", async () => {
        const res = await post("/apply", JSON.stringify({}));
        expect(res.status).toBe(400);
        const body = await res.json() as { error: { code: string; message: string } };
        expect(body.error.code).toBe("INVALID_INPUT");
        expect(body.error.message).toContain("patches");
    });

    it("refuses a body that is not JSON", async () => {
        expect((await post("/apply", "not json")).status).toBe(400);
    });

    it("names every problem of a malformed edit, with where it is", async () => {
        const res = await post("/apply", JSON.stringify({ patches: [{ op: "createTable", table: { name: "../../etc/passwd", columns: {}, rls: [] } }] }));
        expect(res.status).toBe(400);
        const body = await res.json() as { error: { code: string; message: string; details: { problems: { index: number; message: string }[] } } };
        expect(body.error.code).toBe("INVALID_INPUT");
        expect(body.error.details.problems.map(problem => problem.message).join(" ")).toMatch(/SQL identifier[\s\S]*at least one column[\s\S]*"admin-only"/);
    });

    it("hands the editor's own refusal to the caller", async () => {
        // Written for the person in the panel, and a 400 — not a 500 reading
        // "Internal Server Error".
        const res = await post("/apply", JSON.stringify({ patches: [{ op: "removeColumn", table: "posts", key: "title" }] }));
        expect(res.status).toBe(400);
        const body = await res.json() as { error: { code: string; message: string } };
        expect(body.error.code).toBe("SCHEMA_EDIT_REFUSED");
        expect(body.error.message).toMatch(/No table with the slug "posts"/);
    });
});
