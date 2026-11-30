/**
 * The Claude Code guardrail: the PostToolUse hook every scaffold ships, which
 * runs `corabase verify --quiet` after an edit under `backend/schema/` or
 * `frontend/src/cms/`.
 *
 * Two halves. `installAgentHooks` — what `corabase skills --hooks` does to a
 * project that predates the hook — must add the hook without disturbing a
 * settings file the developer already has. And the script itself, run the way
 * Claude Code runs it: the tool call as JSON on stdin, `CLAUDE_PROJECT_DIR` in
 * the environment, exit 2 with the problems on stderr when the agent has
 * something to fix. A stand-in `node_modules/.bin/corabase` plays the CLI, so this
 * tests the script's contract rather than the verifier (`verify.test.ts` does
 * that).
 */
import { spawnSync } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AGENT_HOOK_SCRIPT, AGENT_HOOK_SETTINGS, hookScriptSha256, installAgentHooks, SHIPPED_HOOK_SCRIPT_SHA256S } from "./agent-setup";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = path.resolve(HERE, "..", "..");
const TEMPLATE = path.join(PACKAGE_ROOT, "templates", "template");

let project: string;

beforeEach(() => {
    project = fs.mkdtempSync(path.join(PACKAGE_ROOT, ".tmp-agent-hooks-"));
});

afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true });
});

function readSettings(): { hooks: { PostToolUse: { matcher: string; hooks: { command: string }[] }[] } } & Record<string, unknown> {
    return JSON.parse(fs.readFileSync(path.join(project, AGENT_HOOK_SETTINGS), "utf-8"));
}

describe("installAgentHooks", () => {
    it("writes the template's script and settings into a project that has neither", () => {
        const results = installAgentHooks(project);
        expect(results).toEqual([
            { file: AGENT_HOOK_SCRIPT, status: "added" },
            { file: AGENT_HOOK_SETTINGS, status: "added" }
        ]);
        expect(fs.readFileSync(path.join(project, AGENT_HOOK_SCRIPT), "utf-8"))
            .toBe(fs.readFileSync(path.join(TEMPLATE, AGENT_HOOK_SCRIPT), "utf-8"));
        expect(fs.statSync(path.join(project, AGENT_HOOK_SCRIPT)).mode & 0o111).not.toBe(0);
        expect(readSettings().hooks.PostToolUse[0].hooks[0].command).toContain("post-edit-collection.sh");
    });

    it("merges into existing settings, keeping every hook and setting already there", () => {
        fs.mkdirSync(path.join(project, ".claude"));
        fs.writeFileSync(path.join(project, AGENT_HOOK_SETTINGS), JSON.stringify({
            permissions: { allow: ["Bash(pnpm test)"] },
            hooks: {
                PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo pre" }] }],
                PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo post" }] }]
            }
        }, null, 2));

        expect(installAgentHooks(project)[1].status).toBe("added");
        const settings = readSettings();
        expect(settings.permissions).toEqual({ allow: ["Bash(pnpm test)"] });
        expect(settings.hooks.PostToolUse.map(entry => entry.hooks[0].command)).toEqual([
            "echo post",
            "bash \"$CLAUDE_PROJECT_DIR/.claude/hooks/post-edit-collection.sh\""
        ]);
        expect(settings.hooks).toHaveProperty("PreToolUse");
    });

    it("is a no-op the second time", () => {
        installAgentHooks(project);
        const before = fs.readFileSync(path.join(project, AGENT_HOOK_SETTINGS), "utf-8");
        expect(installAgentHooks(project).map(r => r.status)).toEqual(["present", "present"]);
        expect(fs.readFileSync(path.join(project, AGENT_HOOK_SETTINGS), "utf-8")).toBe(before);
    });

    it("keeps an edited script unless forced", () => {
        installAgentHooks(project);
        fs.writeFileSync(path.join(project, AGENT_HOOK_SCRIPT), "#!/bin/sh\nexit 0\n");
        expect(installAgentHooks(project)[0].status).toBe("kept");
        expect(fs.readFileSync(path.join(project, AGENT_HOOK_SCRIPT), "utf-8")).toBe("#!/bin/sh\nexit 0\n");
        expect(installAgentHooks(project, { force: true })[0].status).toBe("replaced");
    });

    it("replaces a copy this CLI shipped earlier instead of calling it edited", () => {
        // The hook exactly as `corabase init` wrote it on 2026-10-20 (4451138e43),
        // before the Windows, predates-verify and not-installed fixes.
        installAgentHooks(project);
        fs.writeFileSync(
            path.join(project, AGENT_HOOK_SCRIPT),
            fs.readFileSync(path.join(HERE, "__test_support__", "post-edit-collection.4451138e43.sh"), "utf-8")
        );
        expect(installAgentHooks(project)[0].status).toBe("replaced");
        expect(fs.readFileSync(path.join(project, AGENT_HOOK_SCRIPT), "utf-8"))
            .toBe(fs.readFileSync(path.join(TEMPLATE, AGENT_HOOK_SCRIPT), "utf-8"));
    });

    it("knows every version it shipped, the current one included", () => {
        // Changing the hook means appending its new hash: the old one must stay,
        // or projects scaffolded with it would read as edited and never update.
        const shipped = fs.readFileSync(path.join(TEMPLATE, AGENT_HOOK_SCRIPT), "utf-8");
        expect(SHIPPED_HOOK_SCRIPT_SHA256S.at(-1)).toBe(hookScriptSha256(shipped));
        expect(new Set(SHIPPED_HOOK_SCRIPT_SHA256S).size).toBe(SHIPPED_HOOK_SCRIPT_SHA256S.length);
        expect(hookScriptSha256(shipped.replace(/\n/g, "\r\n"))).toBe(hookScriptSha256(shipped));
    });

    it("leaves a settings file that is not plain JSON alone", () => {
        fs.mkdirSync(path.join(project, ".claude"));
        fs.writeFileSync(path.join(project, AGENT_HOOK_SETTINGS), "{ // a comment\n}\n");
        expect(installAgentHooks(project)[1].status).toBe("unreadable");
        expect(fs.readFileSync(path.join(project, AGENT_HOOK_SETTINGS), "utf-8")).toBe("{ // a comment\n}\n");
    });
});

describe("post-edit-collection.sh", () => {
    /** A stand-in CLI: records that it ran, prints `output`, exits `code`. */
    function fakeRebase(code: number, output: string): void {
        const bin = path.join(project, "node_modules", ".bin");
        fs.mkdirSync(bin, { recursive: true });
        fs.writeFileSync(path.join(project, "output.txt"), output);
        fs.writeFileSync(path.join(bin, "corabase"), [
            "#!/usr/bin/env bash",
            `echo "$@" > "${path.join(project, "ran")}"`,
            `cat "${path.join(project, "output.txt")}"`,
            `exit ${code}`
        ].join("\n"), { mode: 0o755 });
    }

    function runHook(filePath: string) {
        return spawnSync("bash", [path.join(TEMPLATE, AGENT_HOOK_SCRIPT)], {
            input: JSON.stringify({ tool_name: "Edit", tool_input: { file_path: filePath } }),
            env: { ...process.env, CLAUDE_PROJECT_DIR: project },
            encoding: "utf-8"
        });
    }

    it("ignores an edit outside backend/schema and frontend/src/cms without running anything", () => {
        fakeRebase(1, "should not run");
        const result = runHook(path.join(project, "frontend", "src", "App.tsx"));
        expect(result.status).toBe(0);
        expect(fs.existsSync(path.join(project, "ran"))).toBe(false);
    });

    it("runs `corabase verify --quiet` after a table edit and stays silent when it passes", () => {
        fakeRebase(0, "");
        const result = runHook(path.join(project, "backend", "schema", "posts.ts"));
        expect(result.status).toBe(0);
        expect(fs.readFileSync(path.join(project, "ran"), "utf-8").trim()).toBe("verify --quiet");
        expect(result.stderr).toBe("");
    });

    it("hands the verifier's findings to the agent with exit 2 when it fails", () => {
        const finding = "✗ backend/schema/posts.ts → posts.rls  `rls: []` denies everyone: write \"admin-only\".";
        fakeRebase(1, finding);
        const result = runHook(path.join(project, "backend", "schema", "posts.ts"));
        expect(result.status).toBe(2);
        expect(result.stderr).toContain("corabase verify failed after editing backend/schema/posts.ts");
        expect(result.stderr).toContain(finding);
        expect(result.stderr).toContain("Fix them in backend/schema/ or frontend/src/cms/");
    });

    it("checks an edit to a table's customization in frontend/src/cms", () => {
        fakeRebase(0, "");
        const result = runHook(path.join(project, "frontend", "src", "cms", "posts.tsx"));
        expect(result.status).toBe(0);
        expect(fs.readFileSync(path.join(project, "ran"), "utf-8").trim()).toBe("verify --quiet");
    });

    it("does not block the edit when the project's CLI predates `corabase verify`", () => {
        fakeRebase(1, "✗ Unknown command \"verify\" — did you mean `version`? Run `corabase --help` for the rest.");
        const result = runHook(path.join(project, "backend", "schema", "posts.ts"));
        expect(result.status).toBe(0);
        expect(result.stderr).toContain("predates `corabase verify`");
        expect(result.stderr).not.toContain("Fix them in");
    });

    it("checks the tables where corabase.json moved them", () => {
        fs.writeFileSync(path.join(project, "corabase.json"), JSON.stringify({
            corabase: "^1", apps: { backend: { type: "backend", runtime: "managed", tables: "./db/tables/" } }
        }));
        fakeRebase(1, "✗ db/tables/posts.ts → posts.rls  missing.");
        const result = runHook(path.join(project, "db", "tables", "posts.ts"));
        expect(result.status).toBe(2);
        expect(fs.readFileSync(path.join(project, "ran"), "utf-8").trim()).toBe("verify --quiet");
        expect(result.stderr).toContain("Fix them in db/tables/");

        fs.rmSync(path.join(project, "ran"));
        expect(runHook(path.join(project, "backend", "schema", "posts.ts")).status).toBe(0);
        expect(fs.existsSync(path.join(project, "ran"))).toBe(false);
    });

    it("does not block the edit in a project whose dependencies are not installed yet", () => {
        // What `corabase init --yes` leaves: no node_modules at all. A stand-in
        // `npx` on PATH that fails the way npm does proves nothing reaches it.
        const bin = path.join(project, "fake-bin");
        fs.mkdirSync(bin);
        fs.writeFileSync(path.join(bin, "npx"), [
            "#!/usr/bin/env bash",
            `echo ran > "${path.join(project, "ran")}"`,
            "echo 'npm error could not determine executable to run' >&2",
            "exit 1"
        ].join("\n"), { mode: 0o755 });
        const result = spawnSync("bash", [path.join(TEMPLATE, AGENT_HOOK_SCRIPT)], {
            input: JSON.stringify({ tool_name: "Edit", tool_input: { file_path: path.join(project, "backend", "schema", "posts.ts") } }),
            env: { ...process.env, CLAUDE_PROJECT_DIR: project, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}` },
            encoding: "utf-8"
        });
        expect(result.status).toBe(0);
        expect(result.stderr).toContain("dependencies are not installed");
        expect(result.stderr).not.toContain("Fix them in");
        expect(fs.existsSync(path.join(project, "ran"))).toBe(false);
    });

    it("checks an edit Claude Code reports with a Windows path", () => {
        fakeRebase(1, "✗ backend/schema/posts.ts → posts.rls  missing.");
        const result = runHook("C:\\Users\\me\\shop\\backend\\schema\\posts.ts");
        expect(result.status).toBe(2);
        expect(fs.readFileSync(path.join(project, "ran"), "utf-8").trim()).toBe("verify --quiet");
    });
});
