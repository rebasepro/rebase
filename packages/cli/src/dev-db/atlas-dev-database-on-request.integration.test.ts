/**
 * `spawnDriverCli` answers the driver's request for a database to plan
 * against with a real, throwaway PGlite, over a real IPC channel.
 *
 * The driver here is a stand-in that asks exactly as
 * `@corabase/server-postgres`'s does (`atlas-dev-database-request.ts`), queries
 * the database it is given, and writes what it found to a file.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { createRequire } from "module";
import { describe, expect, it } from "vitest";

import { spawnDriverCli } from "../commands/db";
import { startAtlasDevDatabase } from "./atlas-dev-database";
import { ATLAS_DEV_DATABASE_REQUEST_ENV, onRequestDevDatabase } from "./atlas-dev-database-on-request";

const DRIVER = `
import fs from "fs";
import { pathToFileURL } from "url";

const out = process.env.PROBE_OUT;
if (process.env.${ATLAS_DEV_DATABASE_REQUEST_ENV} !== "1" || typeof process.send !== "function") {
    fs.writeFileSync(out, JSON.stringify({ asked: false }));
    process.exit(0);
}
const answer = await new Promise(resolve => {
    const listener = message => {
        if (message && message.type === "corabase:atlas-dev-database") {
            process.off("message", listener);
            resolve(message);
        }
    };
    process.on("message", listener);
    process.send({ type: "corabase:atlas-dev-database" });
});
const { default: pg } = await import(pathToFileURL(process.env.PG_ENTRY).href);
const client = new pg.Client({ connectionString: answer.url });
await client.connect();
const { rows } = await client.query("SELECT version() AS version, (SELECT count(*)::int FROM pg_tables WHERE schemaname = 'public') AS tables");
await client.end();
fs.writeFileSync(out, JSON.stringify({ asked: true, url: answer.url, ...rows[0] }));
`;

describe("spawnDriverCli with a database on request", () => {
    it("starts a PGlite when the driver asks, hands it over, and the driver plans against it", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-dev-on-request-"));
        const script = path.join(dir, "driver.mjs");
        const out = path.join(dir, "probe.json");
        fs.writeFileSync(script, DRIVER);
        const dev = onRequestDevDatabase(startAtlasDevDatabase);
        try {
            await spawnDriverCli(
                {
                    projectRoot: dir,
                    backendDir: dir,
                    pluginCli: script,
                    env: { ...process.env as Record<string, string>, PROBE_OUT: out, PG_ENTRY: createRequire(import.meta.url).resolve("pg") }
                },
                [],
                { quiet: true, atlasDevDatabase: dev.url }
            );
        } finally {
            await dev.stop();
        }

        const probe = JSON.parse(fs.readFileSync(out, "utf8"));
        expect(probe.asked).toBe(true);
        expect(probe.url).toMatch(/^postgres(ql)?:\/\/.*127\.0\.0\.1:\d+\//);
        expect(probe.version).toContain("PostgreSQL");
        expect(probe.tables).toBe(0);
        fs.rmSync(dir, { recursive: true, force: true });
    }, 60_000);

    it("tells a driver spawned without one that nobody answers", async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-dev-on-request-"));
        const script = path.join(dir, "driver.mjs");
        const out = path.join(dir, "probe.json");
        fs.writeFileSync(script, DRIVER);

        await spawnDriverCli(
            { projectRoot: dir, backendDir: dir, pluginCli: script, env: { ...process.env as Record<string, string>, PROBE_OUT: out } },
            [],
            { quiet: true }
        );

        expect(JSON.parse(fs.readFileSync(out, "utf8"))).toEqual({ asked: false });
        fs.rmSync(dir, { recursive: true, force: true });
    }, 60_000);
});
