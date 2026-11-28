/**
 * A narrowed socket session's data scopes hold for every table a frame reaches
 * through a relation — the rule `GET /api/data` applies, from the same
 * functions (`assertRelationReadScopes` / `assertRelationWriteScopes`).
 *
 * The scope check read the table off the frame's `path` and nothing else, so a
 * key holding `data:read:posts` read `authors` through `include`, asked about
 * them through `filter: { "author.email": … }`, and ranked by `comments`;
 * one holding `data:write:posts` wrote `tags` links through a SAVE.
 */
import { describe, it, expect, jest, beforeEach } from "@jest/globals";
import { Server } from "http";
import type { DataDriver } from "@rebasepro/types";
import type { LegacyCollectionConfig } from "@rebasepro/common/migrate";

let mockWssInstance: { on: jest.Mock } | null = null;

jest.mock("ws", () => ({
    ...jest.requireActual<typeof import("ws")>("ws"),
    WebSocketServer: jest.fn().mockImplementation(() => {
        const instance = { on: jest.fn(), clients: new Set() };
        mockWssInstance = instance;
        return instance;
    })
}));

import { createPostgresWebSocket } from "../src/websocket";
import { fakeAuthAdapter, fakeDataDriver, fakeSocketRealtime } from "./helpers/spg-c-socket";
import { registryOf } from "./helpers/spg-c-registry";

const authors: LegacyCollectionConfig = {
    name: "Authors", slug: "authors", table: "authors",
    properties: {
        id: { name: "ID", type: "number", isId: "increment" },
        email: { name: "Email", type: "string" }
    }
};
const comments: LegacyCollectionConfig = {
    name: "Comments", slug: "comments", table: "comments",
    properties: {
        id: { name: "ID", type: "number", isId: "increment" },
        body: { name: "Body", type: "string" }
    }
};
const tags: LegacyCollectionConfig = {
    name: "Tags", slug: "tags", table: "tags",
    properties: {
        id: { name: "ID", type: "number", isId: "increment" },
        label: { name: "Label", type: "string" }
    }
};
const posts: LegacyCollectionConfig = {
    name: "Posts", slug: "posts", table: "posts",
    properties: {
        id: { name: "ID", type: "number", isId: "increment" },
        title: { name: "Title", type: "string" },
        author: { name: "Author", type: "relation", relation: { kind: "belongsTo", target: () => authors, localKey: "author_id" } },
        comments: { name: "Comments", type: "relation", relation: { kind: "hasMany", target: () => comments, foreignKeyOnTarget: "post_id" } },
        tags: { name: "Tags", type: "relation", relation: { kind: "manyToMany", target: () => tags } }
    }
};

type Frame = { type: string; requestId?: string; payload?: { error?: { code?: string; message?: string } } };

describe("socket frames reaching another table through a relation", () => {
    const makeDriver = () => {
        const made = {
            ...fakeDataDriver(),
            registry: registryOf(posts, authors, comments, tags),
            count: jest.fn<NonNullable<DataDriver["count"]>>().mockResolvedValue(1)
        };
        made.fetchCollection.mockResolvedValue([]);
        made.fetchOne.mockResolvedValue(undefined);
        made.save.mockResolvedValue({ id: 1 });
        made.checkUniqueField.mockResolvedValue(true);
        return made;
    };
    let driver: ReturnType<typeof makeDriver>;
    let realtime: ReturnType<typeof fakeSocketRealtime>;

    /** The token is the credential's scopes, `|`-separated; `person` is an unnarrowed session. */
    const adapter = fakeAuthAdapter({
        verifyToken: async (token: string) => ({
            uid: "u-1",
            email: "",
            roles: ["editor"],
            isAdmin: false,
            isAnonymous: false,
            ...(token === "person" ? {} : { scopes: token.split("|") })
        })
    });

    const connect = async (token: string) => {
        const handlers: Record<string, (raw: Buffer) => Promise<void>> = {};
        const ws = {
            send: jest.fn(),
            on: (event: string, cb: (raw: Buffer) => Promise<void>) => { handlers[event] = cb; },
            readyState: 1,
            close: jest.fn()
        };
        const connection = mockWssInstance!.on.mock.calls.find(call => call[0] === "connection")!;
        (connection[1] as (socket: unknown) => void)(ws);
        const send = (message: unknown) => handlers.message(Buffer.from(JSON.stringify(message)));
        await send({ type: "AUTHENTICATE", requestId: "auth", payload: { token } });
        return { ws, send };
    };

    const lastFrame = (ws: { send: jest.Mock }): Frame =>
        JSON.parse(ws.send.mock.calls[ws.send.mock.calls.length - 1][0] as string);

    beforeEach(() => {
        jest.clearAllMocks();
        mockWssInstance = null;
        driver = makeDriver();
        realtime = fakeSocketRealtime();
        createPostgresWebSocket({} as Server, realtime, driver, undefined, adapter);
    });

    /** frame type, payload, the scope refused. */
    const READS: [string, string, Record<string, unknown>, string][] = [
        ["FETCH_COLLECTION include", "FETCH_COLLECTION", { path: "posts", include: ["author"] }, "data:read:authors"],
        ["FETCH_COLLECTION relation filter", "FETCH_COLLECTION", { path: "posts", filter: { "author.email": ["==", "a"] } }, "data:read:authors"],
        ["FETCH_COLLECTION relation-aggregate sort", "FETCH_COLLECTION", { path: "posts", orderBy: [["count(comments)", "desc"]] }, "data:read:comments"],
        ["FETCH_COLLECTION logical group", "FETCH_COLLECTION", { path: "posts", logical: { type: "or", conditions: [{ column: "author.email", operator: "==", value: "a" }] } }, "data:read:authors"],
        ["FETCH_ONE include", "FETCH_ONE", { path: "posts", id: 1, include: { tags: true } }, "data:read:tags"],
        ["COUNT relation filter", "COUNT", { path: "posts", filter: { "author.email": ["==", "a"] } }, "data:read:authors"],
        ["CHECK_UNIQUE_FIELD relation path", "CHECK_UNIQUE_FIELD", { path: "posts", name: "author.email", value: "a" }, "data:read:authors"],
        ["subscribe_collection include", "subscribe_collection", { path: "posts", subscriptionId: "s1", include: ["comments"] }, "data:read:comments"],
        ["subscribe_collection relation filter", "subscribe_collection", { path: "posts", subscriptionId: "s1", filter: { "author.email": ["==", "a"] } }, "data:read:authors"]
    ];

    it.each(READS)("refuses %s without the target's data:read", async (_label, type, payload, required) => {
        const { ws, send } = await connect("data:read:posts");
        await send({ type, requestId: "r", payload });
        const frame = lastFrame(ws);
        expect(frame.type).toBe("ERROR");
        expect(frame.payload?.error?.code).toBe("SCOPE_MISSING");
        expect(frame.payload?.error?.message).toContain(`"${required.split(":").slice(0, 2).join(":")}"`);
        expect(frame.payload?.error?.message).toContain(`"${required}"`);
        expect(driver.fetchCollection).not.toHaveBeenCalled();
        expect(driver.fetchOne).not.toHaveBeenCalled();
        expect(driver.count).not.toHaveBeenCalled();
        expect(driver.checkUniqueField).not.toHaveBeenCalled();
        expect(realtime.handleClientMessage).not.toHaveBeenCalled();
    });

    it.each(READS)("serves %s when the key holds the target", async (_label, type, payload) => {
        const { ws, send } = await connect("data:read:posts|data:read:authors|data:read:comments|data:read:tags");
        await send({ type, requestId: "r", payload });
        expect(lastFrame(ws).payload?.error?.code).not.toBe("SCOPE_MISSING");
    });

    it.each(READS)("serves %s to an unnarrowed session", async (_label, type, payload) => {
        const { ws, send } = await connect("person");
        await send({ type, requestId: "r", payload });
        expect(lastFrame(ws).payload?.error?.code).not.toBe("SCOPE_MISSING");
    });

    it("refuses a SAVE whose values write a relation's links without data:write on the target", async () => {
        const { ws, send } = await connect("data:write:posts|data:read:tags");
        await send({ type: "SAVE", requestId: "s", payload: { path: "posts", id: 1, status: "existing", values: { tags: [1] } } });
        expect(lastFrame(ws).payload?.error?.code).toBe("SCOPE_MISSING");
        expect(lastFrame(ws).payload?.error?.message).toContain("data:write:tags");
        expect(driver.save).not.toHaveBeenCalled();
    });

    it("accepts a SAVE setting a belongsTo with no scope on its target: it is this table's own foreign key", async () => {
        const { ws, send } = await connect("data:write:posts");
        await send({ type: "SAVE", requestId: "s", payload: { path: "posts", status: "new", values: { title: "a", author: 3 } } });
        expect(lastFrame(ws).type).toBe("SAVE_SUCCESS");
    });

    it("accepts the link write when the key holds the target", async () => {
        const { ws, send } = await connect("data:write:posts|data:write:tags");
        await send({ type: "SAVE", requestId: "s", payload: { path: "posts", id: 1, status: "existing", values: { tags: [1], author: 3 } } });
        expect(lastFrame(ws).type).toBe("SAVE_SUCCESS");
        expect(driver.save).toHaveBeenCalled();
    });
});
