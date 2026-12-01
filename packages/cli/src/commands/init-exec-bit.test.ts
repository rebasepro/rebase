/**
 * The scaffold's shell scripts are executable, whatever mode the CLI's own
 * copy of them has.
 *
 * `pnpm pack` writes every file of the published tarball as 0644, so the
 * installed CLI's `templates/template/docker/postgres/init-roles.sh` is not
 * executable even though git records it as 100755. Postgres's entrypoint runs
 * an executable `/docker-entrypoint-initdb.d/*.sh` and sources one that is not;
 * on Docker Desktop for macOS a bind-mounted 0644 file still answers `[ -x ]`,
 * so the script is exec'd, fails with "Permission denied", the app role is
 * never created, and the API crash-loops.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { copyTemplateTree, createCorabaseApp } from "./init.js";

let tmpDir: string;

beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cora-init-exec-"));
});

afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
});

function mode(file: string): number {
    return fs.statSync(file).mode & 0o777;
}

describe("copyTemplateTree", () => {
    it("makes every .sh it copies executable, as the published tarball's 0644 copy is not", async () => {
        // The template as the published tarball unpacks it: everything 0644.
        const template = path.join(tmpDir, "template");
        fs.mkdirSync(path.join(template, "docker", "postgres"), { recursive: true });
        fs.mkdirSync(path.join(template, ".claude", "hooks"), { recursive: true });
        fs.writeFileSync(path.join(template, "docker", "postgres", "init-roles.sh"), "#!/bin/bash\necho roles\n");
        fs.writeFileSync(path.join(template, ".claude", "hooks", "post-edit.sh"), "#!/bin/bash\necho hook\n");
        fs.writeFileSync(path.join(template, "README.md"), "# readme\n");
        for (const file of ["docker/postgres/init-roles.sh", ".claude/hooks/post-edit.sh", "README.md"]) {
            fs.chmodSync(path.join(template, file), 0o644);
        }

        const target = path.join(tmpDir, "project");
        await copyTemplateTree(template, target);

        expect(mode(path.join(target, "docker", "postgres", "init-roles.sh"))).toBe(0o755);
        expect(mode(path.join(target, ".claude", "hooks", "post-edit.sh"))).toBe(0o755);
        // Only scripts: everything else keeps the mode it was copied with.
        expect(mode(path.join(target, "README.md"))).toBe(0o644);
    });
});

describe("cora init", () => {
    it("scaffolds docker/postgres/init-roles.sh executable", async () => {
        const target = path.join(tmpDir, "exec-app");
        const previous = process.env.CORABASE_E2E;
        process.env.CORABASE_E2E = "1";
        const log = console.log;
        console.log = () => {};
        try {
            await createCorabaseApp(["node", "cora", "init", target, "--yes", "--template", "blank"]);
        } finally {
            console.log = log;
            if (previous === undefined) delete process.env.CORABASE_E2E;
            else process.env.CORABASE_E2E = previous;
        }
        expect(mode(path.join(target, "docker", "postgres", "init-roles.sh")) & 0o111).toBe(0o111);
    }, 60_000);
});
