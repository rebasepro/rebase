import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { toolCallHandler } from "./helpers/server-handlers";

/**
 * A project `.env` written before the rename to Corabase says `REBASE_*`: the
 * server reads it under `CORABASE_*`, and so must this one — both the `.env`
 * loaded at startup and the one a tool reads out of a project directory.
 */

vi.mock("node:child_process", () => ({
    spawn: vi.fn(() => ({ stdout: { on: vi.fn() },
stderr: { on: vi.fn() },
on: vi.fn() }))
}));

// The project registry (~/.corabase/projects.json) goes to a temp dir.
vi.mock("node:os", async (importOriginal) => {
    const actual = await importOriginal<typeof import("node:os")>();
    return { ...actual,
homedir: () => `${actual.tmpdir()}/rebase-mcp-legacy-env-home` };
});

const SERVICE_KEY = "s".repeat(40);
const dirs: string[] = [];
const touched = ["CORABASE_PROJECT_DIR", "CORABASE_BASE_URL", "CORABASE_SERVICE_KEY", "REBASE_BASE_URL", "REBASE_SERVICE_KEY", "CORABASE_API_TOKEN"];
const saved: Record<string, string | undefined> = {};

function legacyProject(): string {
    const dir = mkdtempSync(join(tmpdir(), "corabase-mcp-legacy-"));
    dirs.push(dir);
    writeFileSync(join(dir, "corabase.json"), "{}");
    writeFileSync(join(dir, ".env"), `REBASE_BASE_URL=http://localhost:4999\nREBASE_SERVICE_KEY=${SERVICE_KEY}\n`);
    return dir;
}

let mod: typeof import("../src/index");

beforeAll(async () => {
    for (const name of touched) {
        saved[name] = process.env[name];
        delete process.env[name];
    }
    process.env.CORABASE_PROJECT_DIR = legacyProject();
    mod = await import("../src/index");
});

afterAll(() => {
    for (const name of touched) {
        if (saved[name] === undefined) delete process.env[name];
        else process.env[name] = saved[name];
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true,
force: true });
});

describe("the startup .env", () => {
    it("reads REBASE_BASE_URL and REBASE_SERVICE_KEY as the CORABASE_ names", async () => {
        expect(process.env.CORABASE_BASE_URL).toBe("http://localhost:4999");
        const result = await toolCallHandler(mod.server)({ method: "tools/call",
params: { name: "corabase_project_current",
arguments: {} } });
        const current = JSON.parse(result.content[0].text);
        expect(current.baseUrl).toBe("http://localhost:4999");
        expect(current.hasToken).toBe(true);
    });

    it("does not hand a child the names it copied out of that file", () => {
        const child = mod.childProcessEnv();
        expect(child.REBASE_BASE_URL).toBeUndefined();
        expect(child.CORABASE_BASE_URL).toBeUndefined();
    });
});

describe("corabase_project_add", () => {
    it("discovers a service key the project's .env spells REBASE_SERVICE_KEY", async () => {
        const dir = legacyProject();
        mkdirSync(join(dir, ".corabase"));
        writeFileSync(join(dir, ".corabase", "state.json"), JSON.stringify({ baseUrl: "http://localhost:3001" }));
        const handler = toolCallHandler(mod.server);
        const result = await handler({ method: "tools/call",
params: { name: "corabase_project_add",
arguments: { name: "legacy",
projectDir: dir } } });
        await handler({ method: "tools/call",
params: { name: "corabase_project_remove",
arguments: { name: "legacy" } } });
        expect(JSON.parse(result.content[0].text).project.hasToken).toBe(true);
    });
});
