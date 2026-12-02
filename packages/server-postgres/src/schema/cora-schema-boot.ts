import { assertCoraRequestRoleReachable } from "../security/legacy-roles";
import type { RawSqlRunner } from "../security/rls-enforcement";
import type { RlsSettings } from "../security/rls-settings";
import {
    assertLegacySchemaMovable,
    assertTablesMovable,
    CoraSchemaConflictError,
    LegacySchemaNotMovedError,
    moveLegacySchema,
    moveTablesToCorabase,
    readCoraSchemaState,
    readTableSchemaState,
    syncCompatSchema,
    TablesNotMovedError
} from "./legacy-schema";
import { openSqlFilesSession } from "./sql-files-apply";

/**
 * Run `fn` on ONE connection of `client` — a `pg.Pool` (one is checked out and
 * released afterwards), a `pg.Client` or PGlite — since the moves run in a
 * transaction of their own.
 */
export async function onOneConnection<T>(client: unknown, fn: (session: RawSqlRunner) => Promise<T>): Promise<T> {
    const session = await openSqlFilesSession(client);
    if (!session) {
        throw new Error("Cannot move the database to the corabase schema: its connection is neither a pg Pool, a pg Client nor PGlite.");
    }
    try {
        return await fn(async (text) => (await session.query(text)).rows);
    } finally {
        await session.release();
    }
}

/**
 * The first thing a boot (or `cora db push` / `db migrate`) does to a
 * database: bring it to the current layout before anything else reads it —
 * a pre-0.40 one from `rebase` to `cora` first, then the tables from `cora` to
 * `corabase` (see `legacy-schema.ts`). A process that may not change the
 * database refuses one that still has to move; a database holding a `rebase`
 * that is not the compatibility schema is refused either way. Everything a
 * move needs is checked before the first one starts, so a refusal changes
 * nothing.
 */
export async function prepareCoraSchema(
    client: unknown,
    options: { provision: boolean; rls: Pick<RlsSettings, "roles" | "provisionRole"> }
): Promise<void> {
    await onOneConnection(client, async (session) => {
        const facts = await readCoraSchemaState(session);
        if (facts.state === "conflict") throw new CoraSchemaConflictError();
        const legacy = facts.state === "legacy";
        const tables = legacy ? undefined : await readTableSchemaState(session);
        if (!legacy && tables?.state !== "pending") return;
        if (!options.provision) throw legacy ? new LegacySchemaNotMovedError() : new TablesNotMovedError();
        if (legacy) {
            await assertLegacySchemaMovable(session);
            await assertCoraRequestRoleReachable(session, options.rls);
            await moveLegacySchema(session);
        }
        await assertTablesMovable(session);
        await moveTablesToCorabase(session);
    });
}

/** {@link syncCompatSchema} on one connection of `client`. */
export async function syncCompatSchemaOn(client: unknown): Promise<void> {
    await onOneConnection(client, syncCompatSchema);
}
