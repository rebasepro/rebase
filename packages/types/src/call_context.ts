import type { DataDriver } from "./controllers/data_driver";
import type { StorageSource } from "./controllers/storage";
import type { CorabaseClient } from "./controllers/client";
import type { CorabaseSdkData } from "./controllers/data";
import type { User } from "./users";
import type { Register, RegisteredDatabase } from "./types/register";
import type { CallerCredential } from "./types/api_keys";

/**
 * The client a collection callback is handed as `context.client`: the Corabase
 * client **without `data`**.
 *
 * A callback's queries go through {@link CorabaseCallContext.data}. This client
 * is for everything else — functions, storage, email, and `dataAsAdmin` when a
 * callback deliberately needs an admin's reach.
 *
 * `data` is left off because server-side there is none. The object is the
 * `corabase` singleton, which omits `data` so that its admin-scoped plane has
 * exactly one name. This used to be declared as the full `CorabaseClient`, so
 * `context.client.data.table(…)` compiled and then threw "Cannot read
 * properties of undefined" in production. In the browser the panel's client
 * does carry a `data`, but `context.data` is the accessor there too: one name
 * for a callback's queries on both sides of the wire.
 *
 * @group Hooks and utilities
 */
export type CorabaseCallbackClient<DB = RegisteredDatabase> = Omit<CorabaseClient<DB>, "data">;

/**
 * Context that is provided to entity callbacks (hooks).
 * It contains only the dependencies that are available in both the frontend and the backend.
 *
 * This is the *whole* context a collection callback gets, and it lives apart from
 * {@link CorabaseContext} on purpose. `CorabaseContext` widens it with nine admin-panel
 * controllers — navigation, side dialogs, snackbars — none of which exist in a
 * backend process. Keeping them in one type meant every backend module that
 * touched a callback signature transitively named the admin UI.
 *
 * ### When the callback runs
 *
 * Server-side, **every** callback around a write — `beforeSave`, the SQL,
 * `afterSave`; `beforeDelete`, the delete, `afterDelete` — runs inside the one
 * transaction opened for that request, and each is awaited. There is no
 * after-commit tier: `afterSave` and `afterDelete` run *before* the commit, so a
 * throw in either rolls the write back and the caller is answered
 * `400 CALLBACK_REJECTED` with `details.stage` naming the hook.
 *
 * Two consequences worth designing around:
 *
 * - A callback holds the transaction open while it runs. Slow work there is a
 *   lock held and a pooled connection tied up. Anything that talks to a third
 *   party belongs on the job queue, not in the body.
 * - Work that must survive the write being undone does not belong here at all —
 *   by construction it is not part of the write.
 *
 * A request-scoped `afterRead` is narrower still: its transaction is
 * `READ ONLY`, so a write attempted from one fails with SQLSTATE `25006`.
 *
 * @group Hooks and utilities
 */
export type CorabaseCallContext<USER extends User = User, DB = RegisteredDatabase> = {

    /**
     * The Corabase client instance.
     * Available in all entity callbacks (beforeSave, afterSave, afterRead,
     * beforeDelete, afterDelete) and in CollectionActionsProps via context.
     * Use it to call backend functions, access storage, send email, etc.
     *
     * ⚠️ **Not the same trust level as {@link data}.** Server-side this is the
     * app singleton, so `client.dataAsAdmin` is **always** the admin-scoped
     * plane — scoped as `{ uid: "service", roles: ["admin"] }`, so policies are
     * evaluated against that identity rather than skipped — while {@link data},
     * one property over, follows whoever triggered the callback. On a user
     * request, reaching for `context.client.dataAsAdmin` silently escalates a
     * user-scoped operation to admin. For queries in a callback use
     * {@link data}; come here for functions, storage and email.
     *
     * There is no `context.client.data`: see {@link CorabaseCallbackClient}.
     *
     * @example
     * // In a beforeSave callback:
     * const result = await context.client.functions.invoke('my-function', { ... });
     *
     * @example
     * // In a CollectionAction component:
     * const { client } = props.context;
     * const result = await client.functions.invoke('extract-job', { url });
     */
    client: CorabaseCallbackClient<DB>;

    /**
     * Unified data access — `context.data.products.create(...)`.
     * Access any table as a dynamic property.
     *
     * **Inherits the privilege of whatever triggered the callback.** This is not
     * a fixed trust level, and it is the one thing to know about this accessor:
     *
     * - Triggered by a **user request** (REST, realtime, an admin-panel edit):
     *   user-scoped. The callback runs on the RLS-bound transaction opened for
     *   that request, so policies apply to reads *and* writes — a callback
     *   cannot see a row its caller could not.
     * - Triggered by **`corabase.dataAsAdmin` or a cron** (the same singleton):
     *   admin-scoped, not unscoped. That driver is scoped as
     *   `{ uid: "service", roles: ["admin"] }`, so the callback still runs on an
     *   RLS-bound transaction — policies are evaluated against that identity.
     * - Triggered by **the base driver** (auth flows, migrations): unscoped, on
     *   the owner connection, bypassing RLS.
     *
     * So a callback that reads a sibling row will find it when an admin task
     * saves and may find nothing when an end user saves — without an error,
     * because RLS filters rather than raises. Write callbacks that tolerate
     * that, or reach for {@link client}`.dataAsAdmin` deliberately when the
     * callback genuinely has to see what an admin may see. Note what that does
     * *not* buy you: `policy.serverContext()` (`cora.uid() IS NULL`) is false
     * for the service identity, so a table whose only rule is
     * `serverContext()` stays closed to it.
     *
     * Verified end-to-end against Postgres rather than asserted — see
     * `"scopes context.data to the caller when a callback runs on a user
     * request"` in `server-postgres`' `rls-enforcement` e2e suite. The
     * documentation previously claimed the opposite (that callbacks always have
     * full access), which is the unsafe direction to be wrong in.
     *
     * Returns flat rows (`{ id, ...columns }`), identical in *shape* to the
     * frontend SDK client — so `context.data` in a backend callback and
     * `client.data` in the frontend are accessed the same way (`row.title`,
     * never `row.values.title`). Shape only: privilege differs as above.
     *
     * Untyped until the project registers its generated `Database` on
     * {@link Register}; typed from it from then on.
     */
    data: CorabaseSdkData<DB>;

    /**
     * The driver executing the operation this callback is attached to.
     *
     * Present server-side only. Declared here because it is already public in
     * practice — the backend has always passed it, and the callbacks guide
     * documented `context.driver.withAuth(user)` in all six locales. The
     * contract simply did not name it, so `buildCallContext` was cast through
     * `as CorabaseCallContext` and nothing about the object was
     * type-checked at all.
     *
     * The guide no longer recommends `withAuth` — {@link data} is already
     * user-scoped on a user request, so the manual re-scoping it described was
     * answering a problem that did not exist. The field stays declared rather
     * than removed: it is on the runtime object, dropping it would break anyone
     * who found it, and a named optional is better than a silent extra.
     *
     * `withAuth` is not on {@link DataDriver} because not every engine supports
     * RLS scoping; it is narrowed here, and left optional so a driver without it
     * is a compile-time absence rather than a runtime surprise.
     */
    driver?: DataDriver & {
        withAuth?(user: { uid: string; roles?: string[] }): Promise<DataDriver>;
    };

    /**
     * Used storage implementation
     */
    storageSource: StorageSource;

    /**
     * Set by the backend when callbacks are executed on the server.
     */
    user?: USER;

    /**
     * The API key the write was made with, when it was one: its `kind`, `id`
     * and `name`. Absent for a person's own session, a service-key request,
     * server-context work (`corabase.dataAsAdmin`, crons) and in the browser.
     *
     * A personal key acts as its owner, so {@link user} is the owner whether
     * they saved by hand or a CI job wrote with their key. Read this to tell
     * the two apart, for example to attribute an audit entry to the token.
     *
     * @example
     * afterSave: async ({ context }) => {
     *     const who = context.credential
     *         ? `${context.credential.name} (key of ${context.user?.uid})`
     *         : context.user?.uid;
     * }
     */
    credential?: CallerCredential;
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseCallbackClient` in 0.39. */
export type { CorabaseCallbackClient as RebaseCallbackClient };
/** @deprecated Renamed to `CorabaseCallContext` in 0.39. */
export type { CorabaseCallContext as RebaseCallContext };
