import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseSchemaRenameLine } from "@corabase/server-postgres";
import { UsageError } from "../utils/args";
import { runSchemaRenameAnywhere, type SchemaRenameDriver } from "./db-schema-rename-anywhere";

/**
 * `cora db schema-rename --revert --database-url <url>` is the rollback an
 * operator runs under pressure. Outside a project it used to stop at "Could
 * not find a Corabase project root", though neither direction reads anything
 * from one.
 */
const argv = (...words: string[]) => ["node", "cora", ...words];
const URL = "postgres://owner:pw@db.example.com:5432/app";

let scratch: string;
let ran: string[][];
const driver = (): Promise<SchemaRenameDriver> => Promise.resolve({
    parseSchemaRenameLine,
    schemaRenameCommand: async (line: string[]) => { ran.push(line); }
});

beforeEach(() => {
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), "cora-schema-rename-anywhere-"));
    ran = [];
});

afterEach(() => {
    fs.rmSync(scratch, { recursive: true,
force: true });
});

describe("runSchemaRenameAnywhere", () => {
    it("runs --revert with --database-url outside a project, through the CLI's own driver", async () => {
        const handled = await runSchemaRenameAnywhere(argv("db", "schema-rename", "--revert", "--yes", "--database-url", URL), { cwd: scratch,
load: driver });

        expect(handled).toBe(true);
        expect(ran).toEqual([["db", "schema-rename", "--revert", "--yes", "--database-url", URL]]);
    });

    it("runs the forward move the same way, flag before the command words included", async () => {
        const handled = await runSchemaRenameAnywhere(argv(`--database-url=${URL}`, "db", "schema-rename"), { cwd: scratch,
load: driver });

        expect(handled).toBe(true);
        expect(ran).toHaveLength(1);
    });

    it("leaves the line to the project inside one, so its .env and its driver decide", async () => {
        fs.writeFileSync(path.join(scratch, "corabase.json"), "{}");
        fs.mkdirSync(path.join(scratch, "deep"));

        const handled = await runSchemaRenameAnywhere(argv("db", "schema-rename", "--revert", "--database-url", URL), { cwd: path.join(scratch, "deep"),
load: driver });

        expect(handled).toBe(false);
        expect(ran).toEqual([]);
    });

    it("leaves a line without --database-url to the project path, which says where to run it", async () => {
        expect(await runSchemaRenameAnywhere(argv("db", "schema-rename", "--revert"), { cwd: scratch,
load: driver })).toBe(false);
        expect(ran).toEqual([]);
    });

    it("refuses a line the command refuses, before anything connects", async () => {
        await expect(runSchemaRenameAnywhere(argv("db", "schema-rename", "--revrt", "--database-url", URL), { cwd: scratch,
load: driver }))
            .rejects.toBeInstanceOf(UsageError);
        expect(ran).toEqual([]);
    });

    it("is not reached by any other db command", async () => {
        expect(await runSchemaRenameAnywhere(argv("db", "push", "--database-url", URL), { cwd: scratch,
load: driver })).toBe(false);
    });

    it("loads a driver that exports the command", async () => {
        const real = await import("@corabase/server-postgres");
        expect(typeof real.schemaRenameCommand).toBe("function");
    });
});
