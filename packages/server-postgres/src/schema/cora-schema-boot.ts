import { AUTH_SCHEMA_VERSION } from "../auth/schema-version";
import { assertCoraRequestRoleReachable } from "../security/legacy-roles";
import type { RawSqlRunner } from "../security/rls-enforcement";
import type { RlsSettings } from "../security/rls-settings";
import {
    assertLegacySchemaMovable,
    CoraSchemaConflictError,
    LegacySchemaNotMovedError,
    moveLegacySchema,
    readCoraSchemaState,
    syncCompatSchema
} from "./legacy-schema";
import { openSqlFilesSession } from "./sql-files-apply";

/**
 * Run `fn` on ONE connection of `client` — a `pg.Pool` (one is checked out and
 * released afterwards), a `pg.Client` or PGlite — since the move runs in a
 * transaction of its own.
 */
export async function onOneConnection<T>(client: unknown, fn: (session: RawSqlRunner) => Promise<T>): Promise<T> {
    const session = await openSqlFilesSession(client);
    if (!session) {
        throw new Error("Cannot move the database to the cora schema: its connection is neither a pg Pool, a pg Client nor PGlite.");
    }
    try {
        return await fn(async (text) => (await session.query(text)).rows);
    } finally {
        await session.release();
    }
}

/**
 * The first thing a boot (or `cora db push` / `db migrate`) does to a
 * database: move a pre-0.40 one from `rebase` to `cora`, before anything else
 * reads either schema. A process that may not change the database refuses a
 * database that still has to move; a database holding both schemas is refused
 * either way. Before the rename, the request role the moved database will need
 * is checked to be reachable, so a refusal changes nothing.
 */
export async function prepareCoraSchema(
    client: unknown,
    options: { provision: boolean; rls: Pick<RlsSettings, "roles" | "provisionRole"> }
): Promise<void> {
    await onOneConnection(client, async (session) => {
        const facts = await readCoraSchemaState(session);
        if (facts.state === "conflict") throw new CoraSchemaConflictError();
        if (facts.state !== "legacy") return;
        if (!options.provision) throw new LegacySchemaNotMovedError();
        await assertLegacySchemaMovable(session);
        await assertCoraRequestRoleReachable(session, options.rls);
        await moveLegacySchema(session, { authSchemaVersion: AUTH_SCHEMA_VERSION });
    });
}

/** {@link syncCompatSchema} on one connection of `client`. */
export async function syncCompatSchemaOn(client: unknown): Promise<void> {
    await onOneConnection(client, syncCompatSchema);
}
