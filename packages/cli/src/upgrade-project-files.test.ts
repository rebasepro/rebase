import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { renameLegacyProjectFiles, renameProjectFileLiterals, rewriteGitignoreForProjectFiles } from "./upgrade-project-files";
import { rewriteLegacyImports } from "./upgrade";

/**
 * `cora upgrade` gives the files Corabase keeps in a project their current
 * names. It may run on a project an older CLI is still writing into, on one
 * a previous upgrade half-moved, and again on one already moved, so every
 * case below must leave data where something can still read it.
 */
let root: string;

function write(relative: string, content = ""): void {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}

function read(relative: string): string {
    return fs.readFileSync(path.join(root, relative), "utf-8");
}

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-upgrade-files-"));
});

afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

describe("renameLegacyProjectFiles", () => {
    it("moves every legacy name whose current name is free", () => {
        write(".rebase/cloud.json", "{\"projectId\":\"p1\"}");
        write(".rebase/pgdata/PG_VERSION", "17");
        write("rebase.resources.json", "{}");
        write(".rebase-dev-url", "http://localhost:3001");
        write(".rebase-dev-port", "3001 3001");
        write(".rebase-dev-secrets.json", "{}");
        write(".rebaseignore", "docs/\n");

        expect(renameLegacyProjectFiles(root).map(rename => [rename.from, rename.to, rename.status])).toEqual([
            [".rebase", ".corabase", "moved"],
            ["rebase.resources.json", "corabase.resources.json", "moved"],
            [".rebase-dev-url", ".corabase-dev-url", "moved"],
            [".rebase-dev-port", ".corabase-dev-port", "moved"],
            [".rebase-dev-secrets.json", ".corabase-dev-secrets.json", "moved"],
            [".rebaseignore", ".corabaseignore", "moved"]
        ]);
        expect(read(".corabase/cloud.json")).toBe("{\"projectId\":\"p1\"}");
        expect(read(".corabase/pgdata/PG_VERSION")).toBe("17");
        expect(read(".corabaseignore")).toBe("docs/\n");
        expect(fs.existsSync(path.join(root, ".rebase"))).toBe(false);
    });

    it("is a no-op the second time, and on a project that never had the old names", () => {
        write(".rebase/cloud.json", "{}");
        renameLegacyProjectFiles(root);
        expect(renameLegacyProjectFiles(root)).toEqual([]);
    });

    it("changes nothing under --dry-run, and says what it would do", () => {
        write(".rebase/cloud.json", "{}");
        expect(renameLegacyProjectFiles(root, true)).toEqual([{ from: ".rebase", to: ".corabase", status: "moved" }]);
        expect(fs.existsSync(path.join(root, ".rebase", "cloud.json"))).toBe(true);
        expect(fs.existsSync(path.join(root, ".corabase"))).toBe(false);
    });

    it("never overwrites a file whose current name exists, and reports the old one left", () => {
        write("rebase.resources.json", "old");
        write("corabase.resources.json", "new");
        expect(renameLegacyProjectFiles(root)).toEqual([{ from: "rebase.resources.json", to: "corabase.resources.json", status: "both" }]);
        expect(read("corabase.resources.json")).toBe("new");
        expect(read("rebase.resources.json")).toBe("old");
    });

    it("merges two state directories: what the new one lacks moves in, what both hold stays", () => {
        write(".corabase/dev.json", "{}");
        write(".corabase/cloud.json", "new");
        write(".rebase/cloud.json", "old");
        write(".rebase/pgdata/PG_VERSION", "17");
        expect(renameLegacyProjectFiles(root)).toEqual([{ from: ".rebase", to: ".corabase", status: "merged", kept: ["cloud.json"] }]);
        expect(read(".corabase/pgdata/PG_VERSION")).toBe("17");
        expect(read(".corabase/cloud.json")).toBe("new");
        expect(read(".rebase/cloud.json")).toBe("old");
    });

    it("removes the old state directory once everything in it has moved", () => {
        write(".corabase/dev.json", "{}");
        write(".rebase/branch.json", "{}");
        expect(renameLegacyProjectFiles(root)).toEqual([{ from: ".rebase", to: ".corabase", status: "merged" }]);
        expect(fs.existsSync(path.join(root, ".rebase"))).toBe(false);
        expect(fs.existsSync(path.join(root, ".corabase", "branch.json"))).toBe(true);
    });

    it("leaves the state directory alone while a process recorded in it is running", () => {
        // This process stands in for `cora dev`'s backend: alive, and not the upgrade itself.
        write(".rebase/pglite.json", JSON.stringify({ pid: process.ppid }));
        expect(renameLegacyProjectFiles(root)).toEqual([{ from: ".rebase", to: ".corabase", status: "busy" }]);
        expect(fs.existsSync(path.join(root, ".rebase", "pglite.json"))).toBe(true);
    });
});

describe("rewriteGitignoreForProjectFiles", () => {
    it("renames each line that names an old file, once the old file is gone", () => {
        write(".gitignore", "node_modules/\n.rebase-dev-url\n.rebase-dev-port\n.rebase-dev-secrets.json\n.rebase/\n");
        expect(rewriteGitignoreForProjectFiles(root)).toBe(true);
        expect(read(".gitignore")).toBe("node_modules/\n.corabase-dev-url\n.corabase-dev-port\n.corabase-dev-secrets.json\n.corabase/\n");
        expect(rewriteGitignoreForProjectFiles(root)).toBe(false);
    });

    it("keeps ignoring an old name still on disk, beside the new one", () => {
        write(".rebase/pglite.json", "{}");
        write(".gitignore", ".rebase/\n");
        rewriteGitignoreForProjectFiles(root);
        expect(read(".gitignore")).toBe(".rebase/\n.corabase/\n");
    });

    it("drops the old line when the new one is already there", () => {
        write(".gitignore", "/.rebase/\n.corabase/\n");
        rewriteGitignoreForProjectFiles(root);
        expect(read(".gitignore")).toBe(".corabase/\n");
    });
});

describe("the names in a project's own source", () => {
    it("renames the old file names as string literals, and nothing else", () => {
        expect(renameProjectFileLiterals(`path.join(process.cwd(), ".rebase-dev-url")`)).toBe(`path.join(process.cwd(), ".corabase-dev-url")`);
        expect(renameProjectFileLiterals(`readFileSync(".rebase/state.json")`)).toBe(`readFileSync(".corabase/state.json")`);
        expect(renameProjectFileLiterals(`join(root, '.rebase', 'cloud.json')`)).toBe(`join(root, '.corabase', 'cloud.json')`);
        expect(renameProjectFileLiterals("`rebase.resources.json`")).toBe("`corabase.resources.json`");
        expect(renameProjectFileLiterals(`git rebase --onto ".rebaserc"`)).toBe(`git rebase --onto ".rebaserc"`);
    });

    it("rewrites a scaffold's seed script and agent instructions as part of the import rewrite", () => {
        write("corabase.json", "{}");
        write("scripts/seed.ts", `const urlFile = path.join(process.cwd(), ".rebase-dev-url");\n`);
        write("AGENTS.md", "It reads `.rebase/state.json`; never edit `rebase.resources.json`.\n");
        expect(rewriteLegacyImports(root)).toEqual(["AGENTS.md", "scripts/seed.ts"]);
        expect(read("scripts/seed.ts")).toBe(`const urlFile = path.join(process.cwd(), ".corabase-dev-url");\n`);
        expect(read("AGENTS.md")).toBe("It reads `.corabase/state.json`; never edit `corabase.resources.json`.\n");
    });
});
