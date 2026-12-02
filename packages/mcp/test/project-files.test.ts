import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chooseRenamedPath, existingProjectStatePaths, PROJECT_STATE_DIR, projectStatePath, USER_CONFIG_DIR, userConfigPath } from "../src/project-files";

/** A file system that holds exactly `paths`, joined with `/`. */
function probeOf(...paths: string[]) {
    const present = new Set(paths);
    return { exists: (p: string) => present.has(p), join: (...segments: string[]) => segments.join("/") };
}

describe("project file names are the CLI's and the server's", () => {
    /**
     * The CLI and the server resolve `.corabase` / `.rebase` with
     * `chooseRenamedPath` from `@corabase/common`; this package keeps its own
     * copy, since it does not depend on `@corabase/common`. Two copies that
     * drift apart would find a project's state under one name in `cora` and
     * the other here, so they are held to the same answers.
     */
    it("chooses exactly as @corabase/common does", async () => {
        const shared = await import("../../common/src/util/project-files");
        expect(PROJECT_STATE_DIR).toEqual(shared.PROJECT_FILES.stateDir);
        expect(USER_CONFIG_DIR).toEqual(shared.USER_CONFIG_DIR);
        const layouts = [
            probeOf(),
            probeOf("/p/.rebase/state.json"),
            probeOf("/p/.corabase/state.json"),
            probeOf("/p/.corabase/state.json", "/p/.rebase/state.json"),
            probeOf("/p/.corabase/dev.json", "/p/.rebase/state.json")
        ];
        for (const probe of layouts) {
            expect(chooseRenamedPath("/p", PROJECT_STATE_DIR, ["state.json"], probe))
                .toEqual(shared.chooseRenamedPath("/p", shared.PROJECT_FILES.stateDir, ["state.json"], probe));
        }
    });
});

describe("reading project files under either name", () => {
    let root: string;
    let stderr: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
        root = mkdtempSync(join(tmpdir(), "corabase-mcp-files-"));
        stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    });
    afterEach(() => {
        stderr.mockRestore();
        rmSync(root, { recursive: true, force: true });
    });

    it("finds the Cloud link a project from an older release keeps under .rebase/", () => {
        mkdirSync(join(root, ".rebase"));
        writeFileSync(join(root, ".rebase", "cloud.json"), "{}");
        expect(projectStatePath(root, "cloud.json")).toBe(join(root, ".rebase", "cloud.json"));
        mkdirSync(join(root, ".corabase"));
        writeFileSync(join(root, ".corabase", "cloud.json"), "{}");
        expect(projectStatePath(root, "cloud.json")).toBe(join(root, ".corabase", "cloud.json"));
    });

    it("lists both dev-server state files, the most recently written first", () => {
        mkdirSync(join(root, ".rebase"));
        mkdirSync(join(root, ".corabase"));
        writeFileSync(join(root, ".corabase", "state.json"), "{}");
        writeFileSync(join(root, ".rebase", "state.json"), "{}");
        utimesSync(join(root, ".corabase", "state.json"), new Date(1_000_000), new Date(1_000_000));
        expect(existingProjectStatePaths(root, "state.json")).toEqual([join(root, ".rebase", "state.json"), join(root, ".corabase", "state.json")]);
    });

    it("copies a per-user file from ~/.rebase/ to ~/.corabase/ on first read", () => {
        mkdirSync(join(root, ".rebase"));
        writeFileSync(join(root, ".rebase", "projects.json"), "{\"projects\":{}}", { mode: 0o600 });
        expect(userConfigPath(root, "projects.json")).toBe(join(root, ".corabase", "projects.json"));
        expect(readFileSync(join(root, ".corabase", "projects.json"), "utf-8")).toBe("{\"projects\":{}}");
        expect(readFileSync(join(root, ".rebase", "projects.json"), "utf-8")).toBe("{\"projects\":{}}");
    });
});
