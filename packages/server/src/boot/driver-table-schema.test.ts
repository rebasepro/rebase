/**
 * The runtime serves a Postgres driver's tables where that driver keeps them.
 *
 * On the managed runtime the image supplies `@corabase/server`, `types` and
 * `common`, and a bundle its own `@corabase/server-postgres`. A driver of 0.41
 * or earlier keeps the tables in `cora` and never moves them; the image must
 * then name them there, so a bundle that was not rebuilt keeps running. A
 * driver that exports `DRIVER_TABLE_SCHEMA` keeps them in `corabase`.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { initializeDataSource } from "./driver";
import { frameworkTableSchema, setFrameworkTableSchema } from "@corabase/types";
import type { ResolvedDataSourceConfig } from "./sources";

let scratch: string;

beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "driver-table-schema-"));
});

afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
    setFrameworkTableSchema("corabase");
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
    it("opens a 0.41 driver and serves its tables in cora", async () => {
        installDriver("0.41.0", undefined);
        await initializeDataSource(source, undefined, [scratch]);
        expect(opened()).toBe(true);
        expect(frameworkTableSchema()).toBe("cora");
    });

    it("opens a driver that keeps them in corabase, and says so", async () => {
        setFrameworkTableSchema("cora");
        installDriver("0.42.0", "corabase");
        await initializeDataSource(source, undefined, [scratch]);
        expect(opened()).toBe(true);
        expect(frameworkTableSchema()).toBe("corabase");
    });

    it("leaves the default alone for a driver that is not the Postgres one", async () => {
        const dir = path.join(scratch, "node_modules", "other-driver");
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "other-driver", version: "1.0.0", main: "index.js" }));
        fs.writeFileSync(path.join(dir, "index.js"), "exports.createDatabaseConnection = () => ({ db: {} }); exports.createAdapter = () => ({});");
        await initializeDataSource({ ...source, driverPackage: "other-driver" }, undefined, [scratch]);
        expect(frameworkTableSchema()).toBe("corabase");
    });
});
