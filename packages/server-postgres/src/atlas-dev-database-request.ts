/**
 * Ask the `cora` process that spawned this driver for an empty database Atlas
 * can plan against.
 *
 * Atlas replays the desired schema into an empty database to compute a
 * change, and the driver makes one as `<db>_dev_diff` with `CREATE DATABASE`.
 * A role that owns its database but may not create others — a Corabase Cloud
 * tenant, most managed providers — is refused that. The CLI can start a
 * throwaway PGlite instead, but starting one costs a second of WASM on every
 * push that never needed it, and only the driver learns that the CREATE was
 * refused. So the driver asks, over the IPC channel the CLI opened, at the
 * moment it needs one, and the CLI starts it then.
 *
 * The CLI says it answers by setting {@link ATLAS_DEV_DATABASE_REQUEST_ENV}.
 * A driver run any other way — by hand, by a parent with a channel of its own
 * that would never reply — has nobody to ask, and says so instead.
 *
 * The messages, both ways, are `{ type: ATLAS_DEV_DATABASE_MESSAGE }`; the
 * reply carries `url` or `error`. The CLI keeps its own copy of both names
 * (`commands/db.ts`), as it does for `CORABASE_ATLAS_DEV_URL`: it does not
 * depend on this package.
 */

/** Set to `1` by a parent that answers {@link requestAtlasDevDatabase} on the IPC channel. */
export const ATLAS_DEV_DATABASE_REQUEST_ENV = "CORABASE_ATLAS_DEV_DATABASE_ON_REQUEST";

/** The `type` of the request and of its reply. */
export const ATLAS_DEV_DATABASE_MESSAGE = "corabase:atlas-dev-database";

/** What the parent answered: a database to plan against, or why it could not start one. */
export type AtlasDevDatabaseAnswer = { url: string } | { error: string };

/** The IPC channel to the parent, as much of it as a request needs. */
export interface ParentChannel {
    send(message: { type: typeof ATLAS_DEV_DATABASE_MESSAGE }): void;
    /** Listen for messages; returns the function that stops listening. */
    onMessage(listener: (message: unknown) => void): () => void;
}

/**
 * The channel to a parent that answers, or `undefined` when there is none: no
 * IPC channel, or a parent that did not say it answers.
 */
export function parentChannel(env: Readonly<Record<string, string | undefined>> = process.env): ParentChannel | undefined {
    if (env[ATLAS_DEV_DATABASE_REQUEST_ENV] !== "1") return undefined;
    if (typeof process.send !== "function") return undefined;
    return {
        send: message => {
            process.send?.(message);
        },
        onMessage: listener => {
            // A `message` listener keeps the channel, and so the process,
            // alive; removing it lets the driver exit when its work is done.
            process.on("message", listener);
            return () => {
                process.off("message", listener);
            };
        }
    };
}

/**
 * Ask the parent for an empty database to plan against.
 *
 * @returns its answer, or `undefined` when there is no parent to ask.
 */
export function requestAtlasDevDatabase(
    channel: ParentChannel | undefined = parentChannel(),
    timeoutMs = 120_000
): Promise<AtlasDevDatabaseAnswer | undefined> {
    if (!channel) return Promise.resolve(undefined);
    return new Promise(resolve => {
        const finish = (answer: AtlasDevDatabaseAnswer): void => {
            clearTimeout(timer);
            stop();
            resolve(answer);
        };
        const stop = channel.onMessage(message => {
            if (!isAnswer(message)) return;
            if (typeof message.url === "string" && message.url.trim()) finish({ url: message.url });
            else finish({ error: typeof message.error === "string" && message.error ? message.error : "the reply named no database" });
        });
        const timer = setTimeout(
            () => finish({ error: `no answer within ${Math.round(timeoutMs / 1000)} s` }),
            timeoutMs
        );
        channel.send({ type: ATLAS_DEV_DATABASE_MESSAGE });
    });
}

function isAnswer(message: unknown): message is { type: string; url?: unknown; error?: unknown } {
    return typeof message === "object" && message !== null && "type" in message && message.type === ATLAS_DEV_DATABASE_MESSAGE;
}
