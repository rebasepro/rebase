/**
 * Database cron jobs run in a project that has no code cron jobs.
 *
 * `corabase.cron_jobs` rows (Studio → Scheduled jobs → Database jobs, the API,
 * MCP) were registered on the scheduler, but the scheduler was only started
 * when code jobs or storage sweeps had loaded. On a fresh scaffold — no
 * `backend/crons/`, no `crons`, no sweeps — a job created in Studio showed
 * "Enabled" forever and never ran: `registerJobs` arms a job only once the
 * scheduler has started, and nothing started it.
 */
import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { Hono } from "hono";
import { createServer } from "node:http";
import type { BackendBootstrapper, DataDriver, InitializedDriver, SQLAdmin } from "@corabase/types";
import { type LegacyCollectionConfig } from "@corabase/common/migrate";

import { initializeCorabaseBackend } from "../src/index";
import { _resetCorabaseMock } from "../src/singleton";
import type { CorabaseBackendConfig } from "../src/init";
import type { HonoEnv } from "../src/api/types";
import { tablesFrom } from "./helpers/tables";
import { CronScheduler } from "../src/cron/cron-scheduler";

const SERVICE_KEY = "db-cron-test-service-key-0123456789abcdef!";

function collection(slug: string): LegacyCollectionConfig {
    return {
        name: slug,
        slug,
        table: slug,
        properties: { id: { name: "ID", type: "string", isId: "uuid" } }
    };
}

type Row = Record<string, unknown>;

/** A SQL admin that keeps `corabase.cron_jobs` in memory and answers everything else with no rows. */
function cronJobsAdmin(rows: Row[]): SQLAdmin {
    return {
        executeSql: async (sql: string, options?: { params?: unknown[] }) => {
            if (/INSERT INTO "corabase"\."cron_jobs"/.test(sql)) {
                const [id, name, schedule, timezone, kind, config, enabled] = options?.params ?? [];
                const row: Row = {
                    id, name, schedule, timezone, kind,
                    config: typeof config === "string" ? JSON.parse(config) : config,
                    enabled,
                    created_at: new Date(),
                    updated_at: new Date()
                };
                rows.push(row);
                return [row];
            }
            if (/FROM "corabase"\."cron_jobs"/.test(sql)) return rows;
            return [];
        }
    };
}

interface SelfScopingDriver extends DataDriver {
    withAuth: () => Promise<SelfScopingDriver>;
}

function bootstrapper(admin: SQLAdmin): BackendBootstrapper {
    const driver: SelfScopingDriver = {
        fetchCollection: async () => [],
        fetchOne: async () => undefined,
        save: async () => ({}),
        delete: async () => undefined,
        checkUniqueField: async () => true,
        withAuth: async () => driver,
        admin
    };
    return {
        type: "fake",
        isDefault: true,
        async initializeDriver(): Promise<InitializedDriver> {
            return { driver, tables: undefined, internals: {} };
        },
        async initializeAuth() {
            return { userService: {}, authRepository: {} };
        },
        getAdmin: () => admin
    };
}

const stops: Array<() => Promise<void>> = [];

async function boot(rows: Row[], extra: Partial<CorabaseBackendConfig> = {}) {
    const app = new Hono<HonoEnv>();
    const backend = await initializeCorabaseBackend({
        app,
        server: createServer(),
        ...tablesFrom([collection("widgets")]),
        bootstrappers: [bootstrapper(cronJobsAdmin(rows))],
        auth: { jwtSecret: "db-cron-test-jwt-secret-0123456789abcdef", serviceKey: SERVICE_KEY },
        cronPersistence: false,
        ...extra
    });
    stops.push(() => backend.shutdown(0));
    return { app, backend };
}

afterEach(async () => {
    while (stops.length) await stops.pop()!();
    _resetCorabaseMock();
    jest.restoreAllMocks();
});

const dbJob = (name: string): Row => ({
    id: `id-${name}`,
    name,
    schedule: "*/5 * * * *",
    timezone: "UTC",
    kind: "sql",
    config: { sql: "delete from sessions where expires_at < now()" },
    enabled: true,
    created_at: new Date(),
    updated_at: new Date()
});

describe("database cron jobs with no code cron jobs", () => {
    it("arms a job that was already in corabase.cron_jobs at boot", async () => {
        const { backend } = await boot([dbJob("expire_sessions")]);

        const job = backend.cronScheduler!.listJobs().find(j => j.id === "db:expire_sessions");
        expect(job).toBeDefined();
        // `nextRunAt` on the synchronous listing is the armed timer's slot:
        // a scheduler that never started has none.
        expect(job!.nextRunAt).toBeDefined();
    });

    it("arms a job created through /api/admin/cron/jobs after boot", async () => {
        const { app, backend } = await boot([]);

        const res = await app.request("/api/admin/cron/jobs", {
            method: "POST",
            headers: { "Content-Type": "application/json", authorization: `Bearer ${SERVICE_KEY}` },
            body: JSON.stringify({
                name: "ping",
                schedule: "* * * * *",
                kind: "http",
                config: { url: "https://example.com/hook" }
            })
        });
        expect(res.status).toBe(201);

        const job = backend.cronScheduler!.listJobs().find(j => j.id === "db:ping");
        expect(job).toBeDefined();
        expect(job!.nextRunAt).toBeDefined();
    });

    it("coordinates them across replicas through the cron store", async () => {
        const setStore = jest.spyOn(CronScheduler.prototype, "setStore");
        const { backend } = await boot([dbJob("expire_sessions")], { cronPersistence: true });

        // Without a store, every replica runs every slot of a database job.
        expect(setStore).toHaveBeenCalledTimes(1);
        expect(backend.cronScheduler!.listJobs().find(j => j.id === "db:expire_sessions")?.nextRunAt).toBeDefined();
    });

    it("arms them in a worker that owns the scheduler and serves no cron surface", async () => {
        const { backend } = await boot([dbJob("expire_sessions")], {
            surfaces: { auth: false, data: false, storage: false, admin: false, functions: false, cron: false, meta: false, realtime: false }
        });

        const job = backend.cronScheduler?.listJobs().find(j => j.id === "db:expire_sessions");
        expect(job).toBeDefined();
        expect(job!.nextRunAt).toBeDefined();
    });
});
