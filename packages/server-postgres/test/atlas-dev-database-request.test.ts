/**
 * The driver asks the `cora` that spawned it for an empty database to plan
 * against, over the IPC channel, when it cannot create its scratch database.
 */
import {
    ATLAS_DEV_DATABASE_MESSAGE,
    ATLAS_DEV_DATABASE_REQUEST_ENV,
    parentChannel,
    requestAtlasDevDatabase,
    type ParentChannel
} from "../src/atlas-dev-database-request";

/** A parent that answers each request with `reply`, after some noise of its own. */
function parent(reply: (() => unknown) | undefined) {
    const listeners = new Set<(message: unknown) => void>();
    const sent: unknown[] = [];
    const channel: ParentChannel = {
        send: message => {
            sent.push(message);
            if (!reply) return;
            const answer = reply();
            setImmediate(() => {
                for (const listener of [...listeners]) {
                    listener({ type: "something-else", url: "postgres://wrong" });
                    listener(answer);
                }
            });
        },
        onMessage: listener => {
            listeners.add(listener);
            return () => listeners.delete(listener);
        }
    };
    return { channel, sent, listeners };
}

describe("requestAtlasDevDatabase", () => {
    it("has nobody to ask without a channel", async () => {
        await expect(requestAtlasDevDatabase(undefined)).resolves.toBeUndefined();
    });

    it("sends one request and returns the database the parent names, then stops listening", async () => {
        const { channel, sent, listeners } = parent(() => ({ type: ATLAS_DEV_DATABASE_MESSAGE, url: "postgres://127.0.0.1:5999/postgres" }));

        await expect(requestAtlasDevDatabase(channel)).resolves.toEqual({ url: "postgres://127.0.0.1:5999/postgres" });

        expect(sent).toEqual([{ type: ATLAS_DEV_DATABASE_MESSAGE }]);
        expect(listeners.size).toBe(0);
    });

    it("returns why the parent could not start one", async () => {
        const { channel } = parent(() => ({ type: ATLAS_DEV_DATABASE_MESSAGE, error: "PGlite is not installed" }));

        await expect(requestAtlasDevDatabase(channel)).resolves.toEqual({ error: "PGlite is not installed" });
    });

    it("gives up, and says so, when the parent never answers", async () => {
        const { channel, listeners } = parent(undefined);

        await expect(requestAtlasDevDatabase(channel, 20)).resolves.toEqual({ error: "no answer within 0 s" });
        expect(listeners.size).toBe(0);
    });
});

describe("parentChannel", () => {
    it("is there only when the parent said it answers", () => {
        // Jest's worker has no IPC channel of its own here either way: without
        // the variable there is nothing to ask whatever `process.send` is.
        expect(parentChannel({})).toBeUndefined();
        expect(parentChannel({ [ATLAS_DEV_DATABASE_REQUEST_ENV]: "1" }) === undefined).toBe(typeof process.send !== "function");
    });
});
