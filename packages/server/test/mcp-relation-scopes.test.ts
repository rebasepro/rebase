/**
 * An MCP grant's `data:*` scopes hold for every table a tool call reaches
 * through a relation — the rule REST and the socket apply, from the same
 * helper (`api/rest/relation-scopes.ts`).
 *
 * A connection granted `data:read:posts` asked about `authors` through
 * `where: { "author.email": … }` and ranked by `comments` through
 * `orderBy: "count(comments)"`; one granted `data:write:posts` wrote the
 * `tags` links through `update_row { data: { tags: [...] } }`. Each refusal is
 * paired with the grant that lets the same call through.
 */
import { describe, it, expect, beforeAll } from "@jest/globals";
import { type LegacyCollectionConfig } from "@rebasepro/common/migrate";
import { configureJwt, generateMcpAccessToken } from "../src/auth/jwt";
import { buildApp, rpc, stubDriver, PUBLIC_URL } from "./helpers/mcp-harness";

const authors: LegacyCollectionConfig = {
    slug: "authors", name: "Authors",
    properties: { email: { type: "string", name: "Email" } }
};
const comments: LegacyCollectionConfig = {
    slug: "comments", name: "Comments",
    properties: { body: { type: "string", name: "Body" } }
};
const tags: LegacyCollectionConfig = {
    slug: "tags", name: "Tags",
    properties: { label: { type: "string", name: "Label" } }
};
const posts: LegacyCollectionConfig = {
    slug: "posts", name: "Posts",
    properties: {
        title: { type: "string", name: "Title" },
        author: { type: "relation", name: "Author", relation: { kind: "belongsTo", target: () => authors, localKey: "author_id" } },
        comments: { type: "relation", name: "Comments", relation: { kind: "hasMany", target: () => comments, foreignKeyOnTarget: "post_id" } },
        tags: { type: "relation", name: "Tags", relation: { kind: "manyToMany", target: () => tags } }
    }
};
const COLLECTIONS = [posts, authors, comments, tags];

beforeAll(() => {
    configureJwt({ secret: "mcp-relation-scopes-test-secret-1234567890-abc", accessExpiresIn: "1h" });
});

const token = (scope: string) => generateMcpAccessToken({
    uid: "user-1", roles: [], scope, clientId: "c", aud: `${PUBLIC_URL}/mcp`, iss: PUBLIC_URL
}, 3600);

type ToolBody = { result: { isError?: boolean; content: { text: string }[] } };

async function call(grant: string, name: string, args: Record<string, unknown>) {
    const { driver, calls } = stubDriver();
    const { app } = buildApp({ driver, collections: COLLECTIONS });
    const res = await rpc(app, await token(grant), { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    const body = await res.json() as ToolBody;
    return { text: body.result.content[0].text, isError: body.result.isError === true, calls };
}

/** tool, arguments, the scope refused, what else the grant holds besides the root table's scope. */
const CASES: [string, Record<string, unknown>, string][] = [
    ["query_table", { table: "posts", where: { "author.email": ["==", "a"] } }, "data:read:authors"],
    ["query_table", { table: "posts", orderBy: "count(comments)" }, "data:read:comments"],
    ["count_rows", { table: "posts", where: { "author.email": ["==", "a"] } }, "data:read:authors"],
    ["aggregate_rows", { table: "posts", select: ["count()"], where: { "author.email": ["==", "a"] } }, "data:read:authors"],
    ["create_row", { table: "posts", data: { title: "a", tags: ["t1"] } }, "data:write:tags"],
    ["update_row", { table: "posts", id: "p1", data: { comments: ["c1"] } }, "data:write:comments"]
];

describe("MCP tools reaching another table through a relation", () => {
    it.each(CASES)("%s refuses %j without the target's scope", async (name, args, required) => {
        const { text, isError, calls } = await call("data:read:posts data:write:posts", name, args);
        expect(isError).toBe(true);
        expect(text).toContain(`not granted "${required}"`);
        expect(calls.filter(entry => entry.method === "save")).toEqual([]);
        expect(calls.filter(entry => entry.method === "fetchCollection")).toEqual([]);
    });

    it.each(CASES)("%s serves %j when the grant holds the target", async (name, args) => {
        const { text } = await call(
            "data:read:posts data:write:posts data:read:authors data:read:comments data:write:tags data:write:comments",
            name, args);
        expect(text).not.toContain("not granted");
    });

    it("an unqualified data:read and data:write cover every relation", async () => {
        const { text } = await call("data:read data:write", "update_row", { table: "posts", id: "p1", data: { tags: ["t1"] } });
        expect(text).not.toContain("not granted");
    });

    it("a belongsTo in a write needs no scope on its target: it is the row's own foreign key", async () => {
        const { text } = await call("data:read:posts data:write:posts", "create_row", { table: "posts", data: { title: "a", author: "a1" } });
        expect(text).not.toContain("not granted");
    });
});
