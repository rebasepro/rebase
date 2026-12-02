import { DatabaseAdapter, InitializedDriver, RealtimeProvider, DataDriver, DatabaseAdmin, BootstrappedAuth } from "@corabase/types";
import { createPostgresBootstrapper } from "./PostgresBootstrapper";
import type { PostgresDriverConfig } from "./PostgresBootstrapper";

/**
 * Creates a Postgres database adapter for Corabase.
 */
export function createPostgresAdapter(pgConfig: PostgresDriverConfig): DatabaseAdapter {
    const bootstrapper = createPostgresBootstrapper(pgConfig);

    return {
        type: bootstrapper.type,

        // Built-in auth's own table (`corabase.users`), served when the project
        // declares no auth table. A value, not a method, so the forwarding
        // sweep does not see it: forwarded by hand, and tested by name.
        defaultAuthTable: bootstrapper.defaultAuthTable,

        async initializeDriver(config) {
            return bootstrapper.initializeDriver(config);
        },

        async initializeRealtime(driverResult) {
            if (bootstrapper.initializeRealtime) {
                return bootstrapper.initializeRealtime({}, driverResult);
            }
            return undefined;
        },

        async initializeAuth(config, driverResult) {
            if (bootstrapper.initializeAuth) {
                return bootstrapper.initializeAuth(config, driverResult);
            }
            return undefined;
        },

        async initializeHistory(config, driverResult) {
            if (bootstrapper.initializeHistory) {
                return bootstrapper.initializeHistory(config, driverResult);
            }
            return undefined;
        },

        // `adapter` and `limits` are forwarded for the same reason the schema
        // hooks below are: dropping an argument here is invisible at the call
        // site and silent at runtime. `adapter` decided whether the realtime
        // socket authenticates at all — without it, a server whose auth comes
        // from an AuthAdapter fell back to "is a jwtSecret set?", answered no,
        // and admitted every client. `limits` are the data API's body and rate
        // limits; dropped, the socket has neither.
        initializeWebsockets(server, realtimeService, driver, config, adapter, limits) {
            if (bootstrapper.initializeWebsockets) {
                return bootstrapper.initializeWebsockets(server, realtimeService, driver, config, adapter, limits);
            }
        },

        // Forwarded so the boot-time schema/RLS provisioning is reachable when
        // this adapter is wrapped back into a bootstrapper. Omitting either left
        // a managed tenant with no tables (500 on every data route) or tables
        // but no policies (401 on every read) — the create step never ran.
        verifyConnection: bootstrapper.verifyConnection
            ? (driverResult) => bootstrapper.verifyConnection!(driverResult)
            : undefined,

        ensureTableSchema: bootstrapper.ensureTableSchema
            ? (collections, driverResult, log) =>
                bootstrapper.ensureTableSchema!(collections, driverResult, log)
            : undefined,

        // Same rule, and it bit at once: the method existed on the bootstrapper,
        // this wrapper did not forward it, and a second database booted with
        // tables and no helper functions — every policy on it silently failed
        // to create. The adapter type is where a forgotten forward should fail
        // to compile; `adapter-forwarding.test.ts` sweeps for exactly this.
        ensureRlsRuntime: bootstrapper.ensureRlsRuntime
            ? (driverResult) => bootstrapper.ensureRlsRuntime!(driverResult)
            : undefined,

        ensureTablePolicies: bootstrapper.ensureTablePolicies
            ? (collections, driverResult, log) =>
                bootstrapper.ensureTablePolicies!(collections, driverResult, log)
            : undefined,

        // The project's backend/sql. Dropped, a deploy boots without the
        // functions and triggers it ships, and says nothing.
        ensureSqlFiles: bootstrapper.ensureSqlFiles
            ? (dir, driverResult, log) => bootstrapper.ensureSqlFiles!(dir, driverResult, log)
            : undefined,

        finalizeSecurityPosture: bootstrapper.finalizeSecurityPosture
            ? (driverResult) => bootstrapper.finalizeSecurityPosture!(driverResult)
            : undefined,

        // Same forwarding rule, third instance. Dropping these is not a type
        // error and not a runtime error: the stamp is simply never written and
        // never read, so a split deployment loses the only thing that would tell
        // it a unit is serving against a schema it was not built for — and a
        // check that is off looks exactly like a check that passed. This one was
        // in fact dropped on the first attempt, and the e2e caught it.
        readTablesSchemaVersion: bootstrapper.readTablesSchemaVersion
            ? (driverResult) => bootstrapper.readTablesSchemaVersion!(driverResult)
            : undefined,

        stampTablesSchemaVersion: bootstrapper.stampTablesSchemaVersion
            ? (version, driverResult) => bootstrapper.stampTablesSchemaVersion!(version, driverResult)
            : undefined,

        getAdmin(driverResult) {
            if (bootstrapper.getAdmin) {
                return bootstrapper.getAdmin(driverResult);
            }
            return undefined;
        }
    };
}
