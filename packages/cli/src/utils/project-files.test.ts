import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetDeprecationWarningsForTests } from "@corabase/common";
import { freshestProjectPath, projectStatePath, projectStateWritePath, removeProjectFile, userConfigPath } from "./project-files";

/**
 * A project an older CLI set up keeps its state under `.rebase/`, and a home
 * directory keeps its credentials under `~/.rebase/`. Both must keep working,
 * and say once that they are the old names.
 */
let root: string;
let warn: ReturnType<typeof vi.spyOn>;

function write(relative: string, content = "{}"): void {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
}

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "corabase-project-files-"));
    resetDeprecationWarningsForTests();
    warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
    warn.mockRestore();
    fs.rmSync(root, { recursive: true, force: true });
});

describe("project state under either name", () => {
    it("reads the legacy .rebase/ while it is the only one, warning once", () => {
        write(".rebase/cloud.json");
        write(".rebase/branch.json");
        expect(projectStatePath(root, "cloud.json")).toBe(path.join(root, ".rebase", "cloud.json"));
        expect(projectStatePath(root, "branch.json")).toBe(path.join(root, ".rebase", "branch.json"));
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toMatch(/\.rebase\/ is the old name of \.corabase\/.*cora upgrade/);
    });

    it("writes under .corabase/, and a write wins over the legacy copy from then on", () => {
        write(".rebase/cloud.json", "old");
        expect(projectStateWritePath(root, "cloud.json")).toBe(path.join(root, ".corabase", "cloud.json"));
        write(".corabase/cloud.json", "new");
        expect(projectStatePath(root, "cloud.json")).toBe(path.join(root, ".corabase", "cloud.json"));
    });

    it("removes a file under both names", () => {
        write(".rebase/branch.json");
        write(".corabase/branch.json");
        removeProjectFile(root, "stateDir", "branch.json");
        expect(fs.existsSync(path.join(root, ".rebase", "branch.json"))).toBe(false);
        expect(fs.existsSync(path.join(root, ".corabase", "branch.json"))).toBe(false);
    });

    it("reads the dev server's state from whichever name was written last", () => {
        // A backend from an older release writes `.rebase/state.json` beside a
        // stale `.corabase/state.json` a newer one left.
        write(".corabase/state.json", "{\"port\":1}");
        write(".rebase/state.json", "{\"port\":2}");
        fs.utimesSync(path.join(root, ".corabase", "state.json"), new Date(1_000_000), new Date(1_000_000));
        expect(freshestProjectPath(root, "stateDir", "state.json")).toBe(path.join(root, ".rebase", "state.json"));
        expect(freshestProjectPath(root, "devUrl")).toBeUndefined();
    });
});

describe("the per-user directory", () => {
    it("copies a file from ~/.rebase/ to ~/.corabase/ on first read, leaving the old copy", () => {
        write(".rebase/credentials.json", "{\"contexts\":{}}");
        fs.chmodSync(path.join(root, ".rebase", "credentials.json"), 0o600);
        const file = userConfigPath("credentials.json", root);
        expect(file).toBe(path.join(root, ".corabase", "credentials.json"));
        expect(fs.readFileSync(file, "utf-8")).toBe("{\"contexts\":{}}");
        expect(fs.statSync(file).mode & 0o777).toBe(0o600);
        expect(fs.existsSync(path.join(root, ".rebase", "credentials.json"))).toBe(true);
        expect(userConfigPath("credentials.json", root)).toBe(file);
        expect(warn).toHaveBeenCalledTimes(1);
    });

    it("names ~/.corabase/ when neither exists, without warning", () => {
        expect(userConfigPath("sessions.json", root)).toBe(path.join(root, ".corabase", "sessions.json"));
        expect(warn).not.toHaveBeenCalled();
    });
});
