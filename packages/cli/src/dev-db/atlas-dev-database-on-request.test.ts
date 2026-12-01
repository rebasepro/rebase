/**
 * The CLI's half of the driver's request for a database to plan against:
 * started once, on the first request, and answered with its URL or why not.
 */
import { describe, expect, it, vi } from "vitest";
import {
    ATLAS_DEV_DATABASE_MESSAGE,
    answerAtlasDevDatabaseRequests,
    onRequestDevDatabase,
    type AtlasDevDatabaseReply,
    type DriverChannel
} from "./atlas-dev-database-on-request";

/** A driver that sends `messages`, then exits; what it was sent back is in `replies`. */
function driver(messages: unknown[]): DriverChannel & { replies: AtlasDevDatabaseReply[] } {
    const replies: AtlasDevDatabaseReply[] = [];
    return {
        replies,
        async *getEachMessage() {
            for (const message of messages) yield message;
        },
        sendMessage: async (message) => {
            replies.push(message);
        }
    };
}

describe("onRequestDevDatabase", () => {
    it("starts nothing until asked, then one database however often it is asked, and stops it", async () => {
        const stop = vi.fn(async () => undefined);
        const start = vi.fn(async () => ({ url: "postgresql://postgres@127.0.0.1:61001/postgres", stop }));
        const dev = onRequestDevDatabase(start);
        expect(start).not.toHaveBeenCalled();

        expect(await Promise.all([dev.url(), dev.url()])).toEqual([
            "postgresql://postgres@127.0.0.1:61001/postgres",
            "postgresql://postgres@127.0.0.1:61001/postgres"
        ]);
        await dev.stop();
        await dev.stop();

        expect(start).toHaveBeenCalledTimes(1);
        expect(stop).toHaveBeenCalledTimes(1);
    });

    it("stops nothing when it was never asked, or never started", async () => {
        await expect(onRequestDevDatabase(vi.fn()).stop()).resolves.toBeUndefined();
        const failed = onRequestDevDatabase(async () => { throw new Error("no PGlite"); });
        await expect(failed.url()).rejects.toThrow("no PGlite");
        await expect(failed.stop()).resolves.toBeUndefined();
    });
});

describe("answerAtlasDevDatabaseRequests", () => {
    it("answers the driver's request with the URL, and ignores every other message", async () => {
        const channel = driver([{ type: "other" }, "noise", { type: ATLAS_DEV_DATABASE_MESSAGE }]);

        await answerAtlasDevDatabaseRequests(channel, async () => "postgresql://127.0.0.1:61002/postgres");

        expect(channel.replies).toEqual([{ type: ATLAS_DEV_DATABASE_MESSAGE, url: "postgresql://127.0.0.1:61002/postgres" }]);
    });

    it("answers with why, when the database cannot be started", async () => {
        const channel = driver([{ type: ATLAS_DEV_DATABASE_MESSAGE }]);

        await answerAtlasDevDatabaseRequests(channel, async () => { throw new Error("Cannot find package '@electric-sql/pglite'"); });

        expect(channel.replies).toEqual([{ type: ATLAS_DEV_DATABASE_MESSAGE, error: "Cannot find package '@electric-sql/pglite'" }]);
    });

    it("does not throw when the driver is gone before the answer", async () => {
        const channel: DriverChannel = {
            async *getEachMessage() {
                yield { type: ATLAS_DEV_DATABASE_MESSAGE };
                throw new Error("channel closed");
            },
            sendMessage: async () => { throw new Error("EPIPE"); }
        };

        await expect(answerAtlasDevDatabaseRequests(channel, async () => "postgresql://x")).resolves.toBeUndefined();
    });
});
