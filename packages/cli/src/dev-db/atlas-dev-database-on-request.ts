/**
 * A throwaway database for Atlas to plan against, started only when the
 * driver asks for one.
 *
 * Against a real Postgres the driver makes its own scratch database,
 * `<db>_dev_diff`, with `CREATE DATABASE`. A role that owns its database and
 * may create no other — a Corabase Cloud tenant, most managed providers — is
 * refused, and `cora db push` stopped there. Only the driver learns of the
 * refusal, and a PGlite started up front for every push would cost a second of
 * WASM on all the pushes that never needed one. So the driver asks over the
 * IPC channel when its CREATE is refused, and this answers with a PGlite
 * started then ({@link startAtlasDevDatabase}), stopped when the command ends.
 *
 * The driver's half is `atlas-dev-database-request.ts` in
 * `@corabase/server-postgres`; the two names below are its, copied because this
 * package does not depend on that one.
 */

import type { AtlasDevDatabase } from "./atlas-dev-database";

/** Tells the driver this process answers its request (`ATLAS_DEV_DATABASE_REQUEST_ENV`). */
export const ATLAS_DEV_DATABASE_REQUEST_ENV = "CORABASE_ATLAS_DEV_DATABASE_ON_REQUEST";

/** The `type` of the driver's request and of the reply (`ATLAS_DEV_DATABASE_MESSAGE`). */
export const ATLAS_DEV_DATABASE_MESSAGE = "corabase:atlas-dev-database";

export type AtlasDevDatabaseReply =
    | { type: typeof ATLAS_DEV_DATABASE_MESSAGE; url: string }
    | { type: typeof ATLAS_DEV_DATABASE_MESSAGE; error: string };

/** One database, started by the first {@link OnRequestDevDatabase.url} call and shared by every later one. */
export interface OnRequestDevDatabase {
    url(): Promise<string>;
    /** Stop it if it was started. Safe to call twice. */
    stop(): Promise<void>;
}

export function onRequestDevDatabase(start: () => Promise<AtlasDevDatabase>): OnRequestDevDatabase {
    let starting: Promise<AtlasDevDatabase> | undefined;
    return {
        url: async () => {
            starting ??= start();
            return (await starting).url;
        },
        stop: async () => {
            const started = starting;
            starting = undefined;
            if (!started) return;
            try {
                await (await started).stop();
            } catch {
                // It never started, and the driver was told why.
            }
        }
    };
}

/** The driver's IPC channel, as execa hands it out with `ipc: true`. */
export interface DriverChannel {
    getEachMessage(): AsyncIterable<unknown>;
    sendMessage(message: AtlasDevDatabaseReply): Promise<void>;
}

/**
 * Answer every request the driver sends until it exits: the URL of the
 * database `url` starts, or why it could not be started. Never throws — a
 * driver that exits mid-answer has stopped wanting one.
 */
export async function answerAtlasDevDatabaseRequests(channel: DriverChannel, url: () => Promise<string>): Promise<void> {
    try {
        for await (const message of channel.getEachMessage()) {
            if (!isRequest(message)) continue;
            let reply: AtlasDevDatabaseReply;
            try {
                reply = { type: ATLAS_DEV_DATABASE_MESSAGE, url: await url() };
            } catch (err) {
                reply = { type: ATLAS_DEV_DATABASE_MESSAGE, error: err instanceof Error ? err.message : String(err) };
            }
            await channel.sendMessage(reply).catch(() => undefined);
        }
    } catch {
        // The channel closed under the loop: the driver is gone.
    }
}

function isRequest(message: unknown): boolean {
    return typeof message === "object" && message !== null && "type" in message && message.type === ATLAS_DEV_DATABASE_MESSAGE;
}
