/**
 * `corabase doctor`'s connection-string check.
 *
 * The plugin's drift check connects through node-postgres, which parses these
 * URLs happily — so it cannot see this defect. Without this check a project
 * scaffolded before 2026-08-18 gets a clean bill of health while
 * `corabase db backup` has never once worked on it.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { declaredTableSlugs } from "../utils/schema-text";
import { findLibpqUrlProblems, hasDeclaredTables } from "./doctor.js";

const BROKEN = "postgresql://rebase_app:pw@127.0.0.1:5435/rebase?options=-c%20search_path=public&sslmode=disable";
const FIXED = "postgresql://rebase_app:pw@127.0.0.1:5435/rebase?options=-c%20search_path%3Dpublic&sslmode=disable";

let root: string;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-doctor-test-"));
});

afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

describe("findLibpqUrlProblems", () => {
    it("finds the URL corabase init used to generate", () => {
        fs.writeFileSync(path.join(root, ".env"), `DATABASE_URL=${BROKEN}\n`);
        const findings = findLibpqUrlProblems(root);
        expect(findings).toHaveLength(1);
        expect(findings[0]).toMatchObject({ file: ".env", variable: "DATABASE_URL" });
        expect(findings[0].suggested).toBe(FIXED);
    });

    it("says nothing about a project scaffolded after the fix", () => {
        fs.writeFileSync(path.join(root, ".env"), `DATABASE_URL=${FIXED}\n`);
        expect(findLibpqUrlProblems(root)).toEqual([]);
    });

    it("checks the compose files a deployed stack runs on", () => {
        /*
         * The exposure that outlives a fixed .env: the container's scheduled
         * backup cron reads its connection string from here, so a stack whose
         * .env was corrected still has no working backups until the compose
         * file is too.
         */
        fs.writeFileSync(path.join(root, ".env"), `DATABASE_URL=${FIXED}\n`);
        fs.writeFileSync(
            path.join(root, "docker-compose.yml"),
            `services:\n  api:\n    environment:\n      DATABASE_URL: ${BROKEN}\n`
        );
        const findings = findLibpqUrlProblems(root);
        expect(findings.map(f => f.file)).toEqual(["docker-compose.yml"]);
    });

    it("reads an .env that lives outside the project root", () => {
        // findEnvFile can resolve one elsewhere; doctor passes it in explicitly.
        const elsewhere = path.join(root, "config");
        fs.mkdirSync(elsewhere);
        const envFile = path.join(elsewhere, ".env");
        fs.writeFileSync(envFile, `DATABASE_URL=${BROKEN}\n`);
        expect(findLibpqUrlProblems(root, envFile)).toHaveLength(1);
    });

    it("does not report the same file twice when it is also the resolved env file", () => {
        const envFile = path.join(root, ".env");
        fs.writeFileSync(envFile, `DATABASE_URL=${BROKEN}\n`);
        expect(findLibpqUrlProblems(root, envFile)).toHaveLength(1);
    });

    it("ignores .env.example, which nothing runs on", () => {
        fs.writeFileSync(path.join(root, ".env.example"), `DATABASE_URL=${BROKEN}\n`);
        expect(findLibpqUrlProblems(root)).toEqual([]);
    });

    it("is silent on a project with no connection files at all", () => {
        expect(findLibpqUrlProblems(root)).toEqual([]);
    });

    it("reports each offending file separately", () => {
        fs.writeFileSync(path.join(root, ".env"), `DATABASE_URL=${BROKEN}\n`);
        fs.writeFileSync(
            path.join(root, "docker-compose.custom.yml"),
            `      ADMIN_CONNECTION_STRING: ${BROKEN}\n`
        );
        const findings = findLibpqUrlProblems(root);
        expect(findings).toHaveLength(2);
        expect(new Set(findings.map(f => f.file)))
            .toEqual(new Set([".env", "docker-compose.custom.yml"]));
    });
});

describe("hasDeclaredTables", () => {
    const manifest = {
        $schema: "https://corabase.dev/schemas/corabase.json",
        corabase: "^1",
        apps: { backend: { type: "backend", runtime: "managed" } }
    };

    it("is false for a headless project, which is why doctor stops before the driver", () => {
        // The driver's doctor opens by loading the tables and exits 1 on none,
        // so `corabase doctor` failed on the documented headless path while every
        // check above it had just passed. All three of its phases compare
        // *against* declared tables; there is nothing here for them to do.
        fs.writeFileSync(path.join(root, "corabase.json"), JSON.stringify(manifest));
        fs.mkdirSync(path.join(root, "backend", "schema"), { recursive: true });
        expect(hasDeclaredTables(root)).toBe(false);
    });

    it("is true when the schema directory has an index", () => {
        fs.writeFileSync(path.join(root, "corabase.json"), JSON.stringify(manifest));
        fs.mkdirSync(path.join(root, "backend", "schema"), { recursive: true });
        fs.writeFileSync(path.join(root, "backend", "schema", "index.ts"), "export {};\n");
        expect(hasDeclaredTables(root)).toBe(true);
    });

    it("is true for a project it cannot read, so the drift report is never skipped silently", () => {
        expect(hasDeclaredTables(root)).toBe(true);
    });
});

describe("declaredTableSlugs: the slugs a schema file declares, read as text", () => {
    it("is each definition's name, or the slug: it overrides it with", () => {
        expect(declaredTableSlugs([
            'export const posts = defineTable("posts", { columns: {}, rls: "admin-only" });',
            'export const users = defineAuthTable<Shape>("users", { slug: "people", columns: {} });',
            "export const recent = defineView('recent_posts', { query: 'select 1' });"
        ].join("\n"))).toEqual(["posts", "people", "recent_posts"]);
    });

    it("does not lend one definition's slug to the next", () => {
        expect(declaredTableSlugs('defineTable("a", { slug: "x" });\ndefineTable("b", {});')).toEqual(["x", "b"]);
    });
});
