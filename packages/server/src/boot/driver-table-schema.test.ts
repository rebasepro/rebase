/**
 * The runtime refuses a Postgres driver that keeps Corabase's tables in `cora`.
 *
 * On the managed runtime the image supplies `@corabase/server`, `types` and
 * `common`, and a bundle its own `@corabase/server-postgres`. A driver of 0.41
 * or earlier never moves the tables to `corabase` while everything around it
 * looks for them there, so a bundle not rebuilt is refused before it opens a
 * connection, with the remedy.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { initializeDataSource } from "./driver";
import { BundleError } from "./bundle";
import type { ResolvedDataSourceConfig } from "./sources";

let scratch: string;

beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "driver-table-schema-"));
});

afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
});

/** A fake `@corabase/server-postgres` whose factories record that they ran. CommonJS, as `driver-import-failure.test.ts` explains. */
function installDriver(version: string, tableSchema: string | undefined): void {
    const dir = path.join(scratch, "node_modules", "@corabase", "server-postgres");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "@corabase/server-postgres", version, main: "index.js" }));
    fs.writeFileSync(path.join(dir, "index.js"), [
        "globalThis.__driverOpened = false;",
        ...(tableSchema === undefined ? [] : [`exports.DRIVER_TABLE_SCHEMA = ${JSON.stringify(tableSchema)};`]),
        "exports.createPostgresDatabaseConnection = () => { globalThis.__driverOpened = true; return { db: {}, connectionString: 'x' }; };",
        "exports.createPostgresAdapter = () => ({});"
    ].join("\n"));
}

const source: ResolvedDataSourceConfig = {
    key: "(default)",
    engine: "postgres",
    driverPackage: "@corabase/server-postgres",
    connectionString: "postgres://localhost/none",
    isDefault: true
};

const opened = (): unknown => Reflect.get(globalThis, "__driverOpened");

describe("a Postgres driver's table schema", () => {
    it("refuses a 0.41 driver before it opens anything, naming the version and the remedy", async () => {
        installDriver("0.41.0", undefined);
        const failure = await initializeDataSource(source, undefined, [scratch]).then(() => undefined, (error: Error) => error);
        expect(failure).toBeInstanceOf(BundleError);
        expect(failure?.message).toContain("@corabase/server-postgres 0.41.0 keeps Corabase's tables in the \"cora\" schema");
        expect(failure instanceof BundleError ? failure.hint : "").toMatch(/cora build/);
        expect(opened()).toBe(false);
    });

    it("refuses a driver that names another schema", async () => {
        installDriver("9.9.9", "cora");
        await expect(initializeDataSource(source, undefined, [scratch])).rejects.toThrow(/keeps Corabase's tables in the "cora" schema/);
    });

    it("opens a driver that keeps them in corabase", async () => {
        installDriver("0.42.0", "corabase");
        await initializeDataSource(source, undefined, [scratch]);
        expect(opened()).toBe(true);
    });
});
