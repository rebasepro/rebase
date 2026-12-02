import { chooseRenamedPath, projectPathCandidates, PROJECT_FILES, resolveProjectPath, resolveUserConfigPath, USER_CONFIG_DIR } from "./project-files";
import { resetDeprecationWarningsForTests } from "./deprecation";

/** A file system that holds exactly `paths`, joined with `/`. */
function probeOf(...paths: string[]) {
    const present = new Set(paths);
    return { exists: (p: string) => present.has(p), join: (...segments: string[]) => segments.join("/") };
}

describe("project file names", () => {
    let warn: jest.SpyInstance;
    beforeEach(() => {
        resetDeprecationWarningsForTests();
        warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    });
    afterEach(() => warn.mockRestore());

    it("uses the current name when nothing exists yet, which is where a write creates it", () => {
        expect(resolveProjectPath("/p", "stateDir", probeOf(), "cloud.json")).toBe("/p/.corabase/cloud.json");
        expect(resolveProjectPath("/p", "resourceGraph", probeOf())).toBe("/p/corabase.resources.json");
        expect(warn).not.toHaveBeenCalled();
    });

    it("reads the legacy name when only it exists, and says so once per kind", () => {
        const probe = probeOf("/p/.rebase/cloud.json", "/p/.rebase/state.json");
        expect(resolveProjectPath("/p", "stateDir", probe, "cloud.json")).toBe("/p/.rebase/cloud.json");
        expect(resolveProjectPath("/p", "stateDir", probe, "state.json")).toBe("/p/.rebase/state.json");
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toContain(".rebase/ is the old name of .corabase/");
        expect(String(warn.mock.calls[0][0])).toContain("cora upgrade");
    });

    it("resolves each entry on its own, so a half-moved checkout keeps the state the older CLI left", () => {
        const probe = probeOf("/p/.corabase/dev.json", "/p/.rebase/cloud.json");
        expect(resolveProjectPath("/p", "stateDir", probe, "dev.json")).toBe("/p/.corabase/dev.json");
        expect(resolveProjectPath("/p", "stateDir", probe, "cloud.json")).toBe("/p/.rebase/cloud.json");
    });

    it("uses the current name when both exist, and says so once", () => {
        const probe = probeOf("/p/.corabase-dev-url", "/p/.rebase-dev-url");
        expect(resolveProjectPath("/p", "devUrl", probe)).toBe("/p/.corabase-dev-url");
        expect(resolveProjectPath("/p", "devUrl", probe)).toBe("/p/.corabase-dev-url");
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toContain("both .corabase-dev-url and .rebase-dev-url exist");
    });

    it("resolves the per-user directory the same way", () => {
        expect(resolveUserConfigPath("/home/me", probeOf("/home/me/.rebase/credentials.json"), "credentials.json")).toBe("/home/me/.rebase/credentials.json");
        expect(resolveUserConfigPath("/home/me", probeOf(), "sessions.json")).toBe("/home/me/.corabase/sessions.json");
        expect(warn).toHaveBeenCalledTimes(1);
        expect(String(warn.mock.calls[0][0])).toContain("~/.rebase/ is the old name of ~/.corabase/");
    });

    it("chooses without printing, and names both candidates", () => {
        const chosen = chooseRenamedPath("/h", USER_CONFIG_DIR, ["a"], probeOf("/h/.rebase/a"));
        expect(chosen).toEqual({ path: "/h/.rebase/a", currentPath: "/h/.corabase/a", legacyPath: "/h/.rebase/a", found: "legacy", both: false });
        expect(projectPathCandidates("/p", "devPort", probeOf())).toEqual(["/p/.corabase-dev-port", "/p/.rebase-dev-port"]);
        expect(warn).not.toHaveBeenCalled();
    });

    it("names every kind under corabase, with the rebase spelling as the legacy one", () => {
        for (const { name, legacyName } of Object.values(PROJECT_FILES)) {
            expect(name).toContain("corabase");
            expect(legacyName).toBe(name.replace("corabase", "rebase"));
        }
    });
});
