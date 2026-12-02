import type { CronJobDefinition, RegisteredDatabase } from "@corabase/types";

/**
 * Typed authoring helper for a cron job file. Identity at runtime —
 * a plain default-exported {@link CronJobDefinition} works identically;
 * this adds type inference and autocomplete.
 *
 * @see {@link defineFunction} for the equivalent custom-functions helper.
 *
 * `ctx.corabase` is the `corabase` singleton itself — the same object a custom
 * function is handed — so `corabase.dataAsAdmin` here is **admin-scoped, not an
 * RLS bypass**: it is scoped once at boot as `SERVICE_IDENTITY`
 * (`{ uid: "service", roles: ["admin"] }`), and your policies are evaluated
 * against that identity, not skipped. See that constant's docblock. It clears
 * the default policies through their `rolesOverlap(['admin'])` arm, which is why
 * the distinction rarely shows; it shows against hand-written rules, where
 * `policy.serverContext()` (`cora.uid() IS NULL`) is **false** for it. Use
 * `corabase.sql()` when you need the genuine bypass — owner connection, no
 * policies.
 *
 * @example
 * ```ts
 * import { defineCron } from "@corabase/server";
 *
 * export default defineCron({
 *     name: "Nightly cleanup",
 *     schedule: "0 3 * * *",
 *     async handler({ corabase, log }) {
 *         // `dataAsAdmin` runs as the service identity, with the `admin` role.
 *         // A cron has no per-request user to narrow that, so scope the
 *         // filters yourself — RLS will not do it for you here.
 *         const { data: expired } = await corabase.dataAsAdmin.sessions.find({
 *             where: { expired: ["==", true] },
 *         });
 *         for (const session of expired) {
 *             await corabase.dataAsAdmin.sessions.delete(session.id as string);
 *         }
 *         log(`Deleted ${expired.length} expired sessions`);
 *     },
 * });
 * ```
 *
 * `ctx.corabase` is typed from the `Database` the project registered on
 * `Register` (see the typed server data guide), and untyped when it registered
 * none. `defineCron<Database>({…})` types one job without the registration.
 */
export function defineCron<DB = RegisteredDatabase>(definition: CronJobDefinition<DB>): CronJobDefinition<DB> {
    return definition;
}
