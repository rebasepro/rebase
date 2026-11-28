import { describe, expect, it } from "@jest/globals";
import { Hono } from "hono";
import { encodeCursor } from "@rebasepro/common";
import { col, defineTable, rel, type DataDriver } from "@rebasepro/types";
import { RestApiGenerator } from "../src/api/rest/api-generator";
import { errorHandler } from "../src/api/errors";
import type { HonoEnv } from "../src/api/types";
import { compileSchemaDefs } from "../src/schema/load-schema";
import { maskedApiKey } from "./helpers/server-a-g1-fakes";

/**
 * A narrowed credential's data scopes hold for every table a request reaches
 * through a relation, not only the table in its URL.
 *
 * A key holding `data:read:posts` alone read `authors` through
 * `?include=author`, asked about it through `?author.email=…`, and ranked by
 * `comments` through `orderBy=count(comments)`. A key holding
 * `data:write:posts` alone wrote the tags' links and moved comments with
 * `PATCH /posts/1 { tags: [...] }` / `{ comments: [...] }`.
 *
 * Every refusal is paired with the grant that lets it through, so a guard that
 * refused everything would not pass, and a person's own (unnarrowed) session
 * is shown to be untouched.
 */

const authors = defineTable("authors", {
    columns: { id: col.serial().primaryKey(), name: col.text(), email: col.text() },
    relations: { company: rel.belongsTo(() => companies, { localKey: "company_id" }) },
    rls: [{ operation: "all", access: "authenticated" }]
});
const companies = defineTable("companies", {
    columns: { id: col.serial().primaryKey(), name: col.text() },
    rls: [{ operation: "all", access: "authenticated" }]
});
const posts = defineTable("posts", {
    columns: { id: col.serial().primaryKey(), title: col.text() },
    relations: {
        author: rel.belongsTo(() => authors, { localKey: "author_id" }),
        comments: rel.hasMany(() => comments, { foreignKey: "postId" }),
        tags: rel.manyToMany(() => tags)
    },
    rls: [{ operation: "all", access: "authenticated" }]
});
const comments = defineTable("comments", {
    columns: { id: col.serial().primaryKey(), body: col.text(), postId: col.integer() },
    rls: [{ operation: "all", access: "authenticated" }]
});
const tags = defineTable("tags", {
    columns: { id: col.serial().primaryKey(), label: col.text() },
    rls: [{ operation: "all", access: "authenticated" }]
});

const TABLES = compileSchemaDefs([authors, companies, posts, comments, tags]);

const ROW = { id: 1, title: "a" };

function recordingDriver(): { driver: DataDriver; calls: string[] } {
    const calls: string[] = [];
    const driver: DataDriver = {
        key: "postgres",
        initialised: true,
        restFetchService: {
            async fetchCollectionForRest() { calls.push("fetchCollectionForRest"); return [ROW]; },
            async fetchOneForRest() { calls.push("fetchOneForRest"); return ROW; },
            cursorFor: (_path: string, row: Record<string, unknown>) => encodeCursor(undefined, row, row.id)
        },
        async count() { calls.push("count"); return 1; },
        async fetchCollection() { calls.push("fetchCollection"); return [ROW]; },
        async fetchOne() { calls.push("fetchOne"); return ROW; },
        async save() { calls.push("save"); return ROW; },
        async saveMany() { calls.push("saveMany"); return [ROW]; },
        async updateMany() { calls.push("updateMany"); return [ROW]; },
        async updateWhere() { calls.push("updateWhere"); return [ROW]; },
        async deleteMany() { calls.push("deleteMany"); },
        async batchWrite() { calls.push("batchWrite"); return []; },
        async delete() { calls.push("delete"); },
        async checkUniqueField() { return true; }
    };
    return { driver, calls };
}

/** `scopes` undefined is a person's own session: not narrowed. */
function harness(scopes: string[] | undefined) {
    const { driver, calls } = recordingDriver();
    const app = new Hono<HonoEnv>();
    app.onError(errorHandler);
    app.use("/*", async (c, next) => {
        c.set("driver", driver);
        c.set("user", { uid: "user-1", roles: [] });
        if (scopes) {
            c.set("apiKey", maskedApiKey({ id: "key-1", scopes }));
            c.set("scopes", scopes);
        }
        await next();
    });
    app.route("/", new RestApiGenerator(TABLES, driver).generateRoutes());
    return { app, calls };
}

const json = (method: string, body: unknown): RequestInit => ({
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
});

async function expectScopeMissing(res: Response, requiredScope: string): Promise<void> {
    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string; message: string; details: { requiredScope: string } } };
    expect(body.error.code).toBe("SCOPE_MISSING");
    expect(body.error.details.requiredScope).toBe(requiredScope);
    expect(body.error.message).toContain(`"${requiredScope.split(":").slice(0, 2).join(":")}"`);
}

describe("F-01: reads reach every relation's table", () => {
    /** label, URL, request, the scope refused, what else the key holds. */
    const READS: [string, string, RequestInit | undefined, string, string[]][] = [
        ["?include=author", "/posts?include=author", undefined, "data:read:authors", []],
        ["a nested include", "/posts?include=author.company", undefined, "data:read:companies", ["data:read:authors"]],
        ["a nested include's first hop", "/posts?include=author.company", undefined, "data:read:authors", ["data:read:companies"]],
        ["include=*", "/posts?include=*", undefined, "data:read:comments", ["data:read:authors"]],
        ["include on GET /:id", "/posts/1?include=comments", undefined, "data:read:comments", []],
        ["include on /count", "/posts/count?include=author", undefined, "data:read:authors", []],
        ["include on POST /query", "/posts/query", json("POST", { include: "tags" }), "data:read:tags", []],
        ["include on POST /count", "/posts/count", json("POST", { include: { tags: true } }), "data:read:tags", []],
        ["a relation filter path", "/posts?author.email=like.a%25", undefined, "data:read:authors", []],
        ["a two-hop filter path", "/posts?author.company.name=eq.x", undefined, "data:read:companies", ["data:read:authors"]],
        ["a relation filter in `or`", "/posts?or=(author.email.eq.a,title.eq.b)", undefined, "data:read:authors", []],
        ["a relation-aggregate sort", "/posts?orderBy=count(comments)", undefined, "data:read:comments", []],
        ["a relation filter on /aggregate", "/posts/aggregate?select=count()&author.name=eq.x", undefined, "data:read:authors", []]
    ];

    it.each(READS)("refuses %s without the target's data:read", async (_label, url, init, required, extra) => {
        const { app, calls } = harness(["data:read:posts", ...extra]);
        await expectScopeMissing(await app.request(url, init), required);
        expect(calls).toEqual([]);
    });

    it.each(READS)("serves %s when the key holds every reached table", async (_label, url, init) => {
        const { app } = harness(["data:read:posts", "data:read:authors", "data:read:companies", "data:read:comments", "data:read:tags"]);
        const res = await app.request(url, init);
        expect(res.status).not.toBe(403);
    });

    it.each(READS)("serves %s to an unnarrowed session", async (_label, url, init) => {
        const { app } = harness(undefined);
        const res = await app.request(url, init);
        expect(res.status).not.toBe(403);
    });

    it("an unqualified data:read covers every relation", async () => {
        const { app } = harness(["data:read"]);
        expect((await app.request("/posts?include=author.company,comments,tags")).status).toBe(200);
    });

    it("a nested include needs every hop, not only the last", async () => {
        const { app } = harness(["data:read:posts", "data:read:companies"]);
        await expectScopeMissing(await app.request("/posts?include=author.company"), "data:read:authors");
    });

    it("a filter inside an include is judged on the include's target", async () => {
        const { app } = harness(["data:read:posts", "data:read:authors"]);
        const include = encodeURIComponent(JSON.stringify({ author: { where: { "company.name": ["==", "x"] } } }));
        await expectScopeMissing(await app.request(`/posts?include=${include}`), "data:read:companies");
    });

    it("a belongsTo filtered by its own key reads no other table", async () => {
        const { app } = harness(["data:read:posts"]);
        expect((await app.request("/posts?author=eq.1")).status).toBe(200);
    });

    it("a filtered bulk write's relation path is a read of the target", async () => {
        const { app, calls } = harness(["data:read:posts", "data:write:posts", "data:delete:posts"]);
        await expectScopeMissing(
            await app.request("/posts/bulk", json("PATCH", { where: { "author.email": ["==", "a"] }, data: { title: "x" } })),
            "data:read:authors"
        );
        await expectScopeMissing(
            await app.request("/posts/bulk/delete", json("POST", { where: { "author.email": ["==", "a"] } })),
            "data:read:authors"
        );
        expect(calls).toEqual([]);
    });
});

describe("F-08: relation keys in a write body reach their target", () => {
    const WRITES: [string, string, RequestInit, string, string[]][] = [
        ["a hasMany list on POST", "/posts", json("POST", { title: "a", comments: [1] }), "data:write:comments", ["data:write:comments"]],
        ["a hasMany list on PATCH", "/posts/1", json("PATCH", { comments: [7] }), "data:write:comments", ["data:write:comments"]],
        ["a manyToMany list on PATCH", "/posts/1", json("PATCH", { tags: [{ id: 1 }] }), "data:write:tags", ["data:write:tags"]],
        ["a manyToMany list on PUT", "/posts/1", json("PUT", { tags: [1] }), "data:write:tags", ["data:write:tags"]],
        ["a relation key in POST /bulk", "/posts/bulk", json("POST", { rows: [{ title: "a" }, { title: "b", tags: [1] }] }), "data:write:tags", ["data:write:tags"]],
        ["a relation key in PATCH /bulk", "/posts/bulk", json("PATCH", { updates: [{ id: 1, data: { comments: [2] } }] }), "data:write:comments", ["data:write:comments"]],
        ["a relation key in a filtered PATCH /bulk", "/posts/bulk", json("PATCH", { where: { title: ["==", "a"] }, data: { tags: [1] } }), "data:write:tags", ["data:write:tags"]],
        ["a relation key in _batch", "/_batch", json("POST", { operations: [{ op: "update", table: "posts", id: 1, values: { tags: [1] } }] }), "data:write:tags", ["data:write:tags"]]
    ];

    it.each(WRITES)("refuses %s without the target's scope", async (_label, url, init, required) => {
        const { app, calls } = harness(["data:read:posts", "data:write:posts"]);
        await expectScopeMissing(await app.request(url, init), required);
        expect(calls).toEqual([]);
    });

    it.each(WRITES)("accepts %s when the key holds the target's scope", async (_label, url, init, _required, extra) => {
        const { app } = harness(["data:read:posts", "data:write:posts", ...extra]);
        const res = await app.request(url, init);
        expect(res.status).not.toBe(403);
    });

    it.each(WRITES)("accepts %s from an unnarrowed session", async (_label, url, init) => {
        const { app } = harness(undefined);
        const res = await app.request(url, init);
        expect(res.status).not.toBe(403);
    });

    it("a belongsTo key needs no scope on its target: it is this table's own foreign key, as `authorId` is", async () => {
        const { app } = harness(["data:write:posts"]);
        expect((await app.request("/posts", json("POST", { title: "a", author: 1 }))).status).toBe(201);
        expect((await app.request("/posts/1", json("PATCH", { author: 2 }))).status).toBe(200);
    });

    it("a hasMany list is not satisfied by data:read on the target", async () => {
        const { app } = harness(["data:write:posts", "data:read:comments"]);
        await expectScopeMissing(await app.request("/posts/1", json("PATCH", { comments: [7] })), "data:write:comments");
    });

    it("clearing a belongsTo needs no scope on its target", async () => {
        const { app } = harness(["data:read:posts", "data:write:posts"]);
        expect((await app.request("/posts/1", json("PATCH", { author: null }))).status).toBe(200);
    });
});
