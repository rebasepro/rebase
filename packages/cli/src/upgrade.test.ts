/**
 * Moving a project's `@corabase/*` pins, file by file.
 *
 * The rewrite is the part that has to be exact: a version bump that reformats a
 * `package.json` is a whole-file diff nobody can review, and one that also moves
 * a `peerDependencies` range or a `workspace:` link has changed what the
 * package means. So most of these compare bytes, not parsed values.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
    applyUpgradePlan,
    classifySpec,
    detectInstaller,
    discoverProjectFiles,
    installCommand,
    isDowngrade,
    isExactVersion,
    overrideTarget,
    planUpgrade,
    prereleaseChannel,
    resolveTarget,
    pinsNotInstalled,
    rewriteLegacyImports,
    rewriteLegacyRuntimeImage,
    UpgradeError
} from "./upgrade";

let root: string;

beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "corabase-upgrade-")));
});

afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

function write(relative: string, content: string): string {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
}

function read(relative: string): string {
    return fs.readFileSync(path.join(root, relative), "utf8");
}

function git(cwd: string, ...args: string[]): void {
    execFileSync("git", ["-c", "init.defaultBranch=main", ...args], { cwd, stdio: "ignore" });
}

const notARepository = (): string => {
    throw new Error("fatal: not a git repository");
};

describe("classifySpec", () => {
    it.each([
        ["0.19.1", "", "0.19.1"],
        ["^0.19.1", "^", "0.19.1"],
        ["~0.19.1", "~", "0.19.1"],
        ["0.21.1-canary.g8c5a265", "", "0.21.1-canary.g8c5a265"],
        ["^1.0.0+build.7", "^", "1.0.0+build.7"]
    ])("moves %s, keeping its prefix", (spec, prefix, version) => {
        expect(classifySpec(spec)).toEqual({ kind: "movable", prefix, version });
    });

    it.each([
        ["link:../packages/types", "link:"],
        ["file:../packages/types", "file:"],
        ["portal:../packages/types", "portal:"]
    ])("reads %s as a local path", (spec, protocol) => {
        expect(classifySpec(spec)).toEqual({ kind: "local", protocol });
    });

    it.each([
        ["workspace:*", /workspace/],
        ["workspace:^0.19.1", /workspace/],
        ["git+https://github.com/corabase/corabase.git", /git or URL/],
        ["github:corabase/corabase", /git or URL/],
        ["https://example.com/cms.tgz", /git or URL/],
        ["*", /wildcard/],
        ["", /wildcard/],
        ["latest", /dist-tag/],
        ["canary", /dist-tag/],
        [">=0.19.0", /comparator/],
        ["^0.19.0 || ^0.20.0", /union/],
        ["^0.19", /MAJOR\.MINOR\.PATCH/],
        ["v0.19.1", /MAJOR\.MINOR\.PATCH/],
        ["npm:@other/cms@1.0.0", /alias/]
    ])("leaves %s alone, and says why", (spec, reason) => {
        const cls = classifySpec(spec);
        expect(cls.kind).toBe("other");
        expect(cls.kind === "other" ? cls.reason : "").toMatch(reason);
    });
});

describe("isExactVersion", () => {
    it("accepts a release and a prerelease, and nothing looser", () => {
        expect(isExactVersion("0.21.0")).toBe(true);
        expect(isExactVersion("0.21.1-canary.g8c5a265")).toBe(true);
        expect(isExactVersion("^0.21.0")).toBe(false);
        expect(isExactVersion("0.21")).toBe(false);
        expect(isExactVersion("latest")).toBe(false);
        expect(isExactVersion("01.2.3")).toBe(false);
    });
});

describe("overrideTarget", () => {
    it.each([
        ["@corabase/types", "@corabase/types"],
        ["@corabase/types@<0.20", "@corabase/types"],
        ["some-parent>@corabase/server", "@corabase/server"],
        ["**/@corabase/client", "@corabase/client"],
        ["some-parent/@corabase/client", "@corabase/client"]
    ])("finds the framework package %s targets", (key, target) => {
        expect(overrideTarget(key)).toBe(target);
    });

    it("ignores everything else", () => {
        expect(overrideTarget("hono")).toBeNull();
        expect(overrideTarget("@corabase/server>hono")).toBeNull();
    });
});

describe("the pin rewrite", () => {
    it("moves exact, caret and tilde pins and changes no other byte", () => {
        const original = [
            "{",
            "  \"name\": \"shop\",",
            "  \"dependencies\": {",
            "    \"@corabase/server\": \"0.19.1\",",
            "    \"@corabase/client\":\"^0.19.1\",",
            "    \"hono\": \"^4.10.0\"",
            "  },",
            "  \"devDependencies\": {",
            "    \"@corabase/cli\":   \"~0.19.1\",",
            "    \"@corabase/server\": \"0.19.1\"",
            "  },",
            "  \"optionalDependencies\": { \"@corabase/plugin-ai\": \"0.19.1\" },",
            "  \"peerDependencies\": {",
            "    \"@corabase/server\": \"0.19.1\"",
            "  }",
            "}",
            ""
        ].join("\n");
        write("package.json", original);

        const plan = planUpgrade(root, "0.21.0");
        applyUpgradePlan(plan);

        const expected = original
            .replace("\"@corabase/server\": \"0.19.1\",", "\"@corabase/server\": \"0.21.0\",")
            .replace("\"@corabase/client\":\"^0.19.1\"", "\"@corabase/client\":\"^0.21.0\"")
            .replace("\"@corabase/cli\":   \"~0.19.1\"", "\"@corabase/cli\":   \"~0.21.0\"")
            // The devDependencies entry — the second occurrence of this exact pair.
            .replace("\"@corabase/server\": \"0.19.1\"\n  },\n  \"optionalDependencies\"",
                "\"@corabase/server\": \"0.21.0\"\n  },\n  \"optionalDependencies\"")
            .replace("\"@corabase/plugin-ai\": \"0.19.1\"", "\"@corabase/plugin-ai\": \"0.21.0\"");
        expect(read("package.json")).toBe(expected);
        // peerDependencies is a statement about what a CONSUMER may bring, and
        // is not this project's pin to move.
        expect(JSON.parse(read("package.json")).peerDependencies["@corabase/server"]).toBe("0.19.1");

        expect(plan.changed).toEqual([
            { file: "package.json", name: "@corabase/server", field: "dependencies", from: "0.19.1", to: "0.21.0" },
            { file: "package.json", name: "@corabase/client", field: "dependencies", from: "^0.19.1", to: "^0.21.0" },
            { file: "package.json", name: "@corabase/cli", field: "devDependencies", from: "~0.19.1", to: "~0.21.0" },
            { file: "package.json", name: "@corabase/server", field: "devDependencies", from: "0.19.1", to: "0.21.0" },
            { file: "package.json", name: "@corabase/plugin-ai", field: "optionalDependencies", from: "0.19.1", to: "0.21.0" }
        ]);
    });

    it("keeps tabs, a missing trailing newline and CRLF line endings", () => {
        const tabs = "{\n\t\"dependencies\": {\n\t\t\"@corabase/types\": \"0.19.1\"\n\t}\n}";
        const crlf = "{\r\n  \"dependencies\": {\r\n    \"@corabase/types\": \"^0.19.1\"\r\n  }\r\n}\r\n";
        write("a/package.json", tabs);
        write("b/package.json", crlf);

        applyUpgradePlan(planUpgrade(root, "0.21.0"));

        expect(read("a/package.json")).toBe(tabs.replace("0.19.1", "0.21.0"));
        expect(read("b/package.json")).toBe(crlf.replace("0.19.1", "0.21.0"));
    });

    it("moves to a prerelease the same way", () => {
        write("package.json", JSON.stringify({ dependencies: { "@corabase/cms": "^0.19.1" } }, null, 2));
        const plan = planUpgrade(root, "0.21.1-canary.g8c5a265");
        expect(plan.changed[0].to).toBe("^0.21.1-canary.g8c5a265");
    });

    it("reports what it leaves alone, with the reason, and never writes it", () => {
        const original = JSON.stringify({
            dependencies: {
                "@corabase/types": "workspace:*",
                "@corabase/editor": "link:../../packages/editor",
                "@corabase/cms": "latest",
                "@corabase/client": ">=0.19.0",
                "@corabase/ui": "^0.19.0 || ^0.20.0",
                "@corabase/app": "github:corabase/corabase"
            }
        }, null, 2);
        write("package.json", original);

        const plan = planUpgrade(root, "0.21.0");

        expect(plan.changed).toEqual([]);
        expect(plan.writes).toEqual([]);
        expect(plan.skipped.map(s => [s.name, s.spec])).toEqual([
            ["@corabase/types", "workspace:*"],
            ["@corabase/editor", "link:../../packages/editor"],
            ["@corabase/cms", "latest"],
            ["@corabase/client", ">=0.19.0"],
            ["@corabase/ui", "^0.19.0 || ^0.20.0"],
            ["@corabase/app", "github:corabase/corabase"]
        ]);
        for (const skip of plan.skipped) {
            expect(skip.file).toBe("package.json");
            expect(skip.field).toBe("dependencies");
            expect(skip.reason.length).toBeGreaterThan(10);
        }
        expect(plan.skipped[1].reason).toContain("link:");
    });

    it("leaves packages outside the scope alone", () => {
        write("package.json", JSON.stringify({ dependencies: { hono: "0.19.1", "rebasepro-thing": "0.19.1" } }));
        expect(planUpgrade(root, "0.21.0").writes).toEqual([]);
    });

    it("does nothing to a project already on the target", () => {
        write("package.json", JSON.stringify({ dependencies: { "@corabase/server": "^0.21.0" } }));
        const plan = planUpgrade(root, "0.21.0");
        expect(plan.changed).toEqual([]);
        expect(plan.writes).toEqual([]);
    });

    it("reports a package.json it cannot parse, and carries on", () => {
        write("fixtures/broken/package.json", "{ \"dependencies\": ");
        write("package.json", JSON.stringify({ dependencies: { "@corabase/server": "0.19.1" } }));

        const plan = planUpgrade(root, "0.21.0");

        expect(plan.unreadable).toEqual([
            { file: "fixtures/broken/package.json", reason: expect.stringContaining("not valid JSON") }
        ]);
        expect(plan.changed).toHaveLength(1);
    });

    it("refuses a target that is not one exact version", () => {
        expect(() => planUpgrade(root, "latest")).toThrow(UpgradeError);
    });
});

describe("finding the package.json files", () => {
    it("walks the whole project, and skips installs, build output and hidden directories", () => {
        const pin = JSON.stringify({ dependencies: { "@corabase/types": "0.19.1" } });
        for (const file of [
            "package.json",
            "frontend/package.json",
            "packages/editor/package.json",
            "apps/site/nested/package.json",
            // Never entered:
            "node_modules/@corabase/types/package.json",
            "frontend/node_modules/x/package.json",
            "dist/package.json",
            "dist-bundle/package.json",
            "dist-bundle-admin/package.json",
            ".git/package.json",
            ".corabase/package.json",
            ".claude/worktrees/copy/package.json"
        ]) write(file, pin);

        const found = discoverProjectFiles(root).packageJsons.map(f => path.relative(root, f).split(path.sep).join("/"));
        expect(found.sort()).toEqual([
            "apps/site/nested/package.json",
            "frontend/package.json",
            "package.json",
            "packages/editor/package.json"
        ]);

        applyUpgradePlan(planUpgrade(root, "0.21.0"));
        expect(read("dist-bundle/package.json")).toBe(pin);
        expect(read(".claude/worktrees/copy/package.json")).toBe(pin);
        expect(read("node_modules/@corabase/types/package.json")).toBe(pin);
        expect(read("apps/site/nested/package.json")).toContain("0.21.0");
    });

    it("reports every path relative to the project root, with forward slashes", () => {
        write("frontend/package.json", JSON.stringify({ dependencies: { "@corabase/cms": "0.19.1" } }));
        expect(planUpgrade(root, "0.21.0").changed[0].file).toBe("frontend/package.json");
    });
});

/**
 * A repository's `.gitignore` says what is not the project: a stale copy of the
 * build context under `scratch/`, a vendored package. Rewriting those changes
 * files nobody committed, and a dry run that lists them is listing the wrong
 * project.
 */
describe("finding the package.json files in a git repository", () => {
    const pin = JSON.stringify({ dependencies: { "@corabase/server": "0.19.1" } }, null, 2) + "\n";
    const workspace = "packages:\n  - backend\noverrides:\n  \"@corabase/types\": \"0.19.1\"\n";

    beforeEach(() => {
        git(root, "init", "-q");
        write(".gitignore", "scratch/\nvendor/\n");
        write("backend/package.json", pin);
        write("pnpm-workspace.yaml", workspace);
        git(root, "add", "-A");
        // Untracked, and ignored by nothing: still the project's.
        write("package.json", pin);
        write("frontend/package.json", pin);
        // Ignored: a copy of the build context, and a vendored package.
        write("scratch/build-ctx/shop/package.json", pin);
        write("scratch/build-ctx/shop/backend/package.json", pin);
        write("scratch/build-ctx/shop/pnpm-workspace.yaml", workspace);
        write("scratch/broken/package.json", "{ \"dependencies\": ");
        write("vendor/lib/package.json", pin);
        // Ignored by pattern, but tracked: git counts it, so the upgrade does too.
        write("vendor/kept/package.json", pin);
        git(root, "add", "-f", "vendor/kept/package.json");
    });

    it("leaves a gitignored package.json and pnpm-workspace.yaml alone, and never reads them", () => {
        const readdir = vi.spyOn(fs, "readdirSync");

        const plan = planUpgrade(root, "0.21.0");
        applyUpgradePlan(plan);

        expect(plan.changed.map(pin => pin.file)).toEqual([
            "backend/package.json",
            "frontend/package.json",
            "package.json",
            "vendor/kept/package.json"
        ]);
        expect(plan.overrides.map(o => o.file)).toEqual(["pnpm-workspace.yaml"]);
        // An ignored manifest that does not parse is not the project's problem either.
        expect(plan.unreadable).toEqual([]);
        // The walk does not enter an ignored directory, however large it is.
        const entered = readdir.mock.calls.map(([dir]) => path.relative(root, String(dir)).split(path.sep).join("/"));
        expect(entered).toContain("vendor/kept");
        expect(entered.filter(dir => dir.startsWith("scratch") || dir === "vendor/lib")).toEqual([]);

        expect(read("scratch/build-ctx/shop/package.json")).toBe(pin);
        expect(read("scratch/build-ctx/shop/backend/package.json")).toBe(pin);
        expect(read("scratch/build-ctx/shop/pnpm-workspace.yaml")).toBe(workspace);
        expect(read("vendor/lib/package.json")).toBe(pin);
    });

    it("still rewrites a package.json nobody has added to git yet", () => {
        applyUpgradePlan(planUpgrade(root, "0.21.0"));

        expect(read("package.json")).toBe(pin.replace("0.19.1", "0.21.0"));
        expect(read("frontend/package.json")).toBe(pin.replace("0.19.1", "0.21.0"));
        expect(read("vendor/kept/package.json")).toBe(pin.replace("0.19.1", "0.21.0"));
    });

    it("keeps skipping installs, build output and hidden directories that git does not ignore", () => {
        write("node_modules/@corabase/server/package.json", pin);
        write("dist-bundle/package.json", pin);
        write(".claude/worktrees/copy/package.json", pin);

        const found = discoverProjectFiles(root).packageJsons.map(f => path.relative(root, f).split(path.sep).join("/"));

        expect(found).toEqual(["backend/package.json", "frontend/package.json", "package.json", "vendor/kept/package.json"]);
    });

    it("walks a project its repository ignores as a whole, when the upgrade is run in it", () => {
        const copy = path.join(root, "scratch", "build-ctx", "shop");

        const plan = planUpgrade(copy, "0.21.0");

        expect(plan.changed.map(pin => pin.file)).toEqual(["backend/package.json", "package.json"]);
        expect(plan.overrides.map(o => o.file)).toEqual(["pnpm-workspace.yaml"]);
    });
});

describe("finding the package.json files outside a git repository", () => {
    it("walks every directory, whatever a .gitignore says", () => {
        const pin = JSON.stringify({ dependencies: { "@corabase/types": "0.19.1" } });
        write(".gitignore", "scratch/\n");
        for (const file of [
            "package.json",
            "scratch/copy/package.json",
            // Never entered, repository or not:
            "node_modules/@corabase/types/package.json",
            "dist-bundle/package.json",
            ".corabase/package.json"
        ]) write(file, pin);

        const found = discoverProjectFiles(root, notARepository).packageJsons
            .map(f => path.relative(root, f).split(path.sep).join("/"));
        expect(found).toEqual(["package.json", "scratch/copy/package.json"]);
    });

    it("rewrites what the walk finds when git answers that there is no repository", () => {
        write("scratch/copy/package.json", JSON.stringify({ dependencies: { "@corabase/types": "0.19.1" } }));
        write(".gitignore", "scratch/\n");
        // The real git, kept from finding a repository above the temporary directory.
        vi.stubEnv("GIT_CEILING_DIRECTORIES", path.dirname(root));

        applyUpgradePlan(planUpgrade(root, "0.21.0"));

        expect(read("scratch/copy/package.json")).toContain("0.21.0");
    });
});

describe("overrides in pnpm-workspace.yaml", () => {
    const workspace = [
        "packages:",
        "  - \"frontend\"",
        "  - \"backend\"",
        "# Pins everything to one build.",
        "overrides:",
        "  \"@corabase/server\": \"0.19.1\"",
        "  '@corabase/client': ^0.19.1  # the SDK",
        "  \"@corabase/types\": \"link:../packages/types\"",
        "  \"@corabase/cms\": link:../packages/cms",
        "  \"hono\": \"4.10.0\"",
        "linkWorkspacePackages: true",
        ""
    ].join("\n");

    it("bumps a plain version, keeping its quotes and comment, and reports local links", () => {
        write("pnpm-workspace.yaml", workspace);
        const plan = planUpgrade(root, "0.21.0");
        applyUpgradePlan(plan);

        expect(read("pnpm-workspace.yaml")).toBe(workspace
            .replace("\"@corabase/server\": \"0.19.1\"", "\"@corabase/server\": \"0.21.0\"")
            .replace("'@corabase/client': ^0.19.1  # the SDK", "'@corabase/client': ^0.21.0  # the SDK"));
        expect(plan.overrides).toEqual([
            { file: "pnpm-workspace.yaml", name: "@corabase/server", spec: "0.19.1", action: "bumped", to: "0.21.0" },
            { file: "pnpm-workspace.yaml", name: "@corabase/client", spec: "^0.19.1", action: "bumped", to: "^0.21.0" },
            { file: "pnpm-workspace.yaml", name: "@corabase/types", spec: "link:../packages/types", action: "kept-local" },
            { file: "pnpm-workspace.yaml", name: "@corabase/cms", spec: "link:../packages/cms", action: "kept-local" }
        ]);
    });

    it("removes local links with --drop-local-overrides, and nothing else", () => {
        write("pnpm-workspace.yaml", workspace);
        const plan = planUpgrade(root, "0.21.0", { dropLocalOverrides: true });
        applyUpgradePlan(plan);

        const after = read("pnpm-workspace.yaml");
        expect(after).not.toContain("link:");
        expect(after).toContain("  \"hono\": \"4.10.0\"\n");
        expect(after).toContain("overrides:\n");
        expect(after).toContain("linkWorkspacePackages: true\n");
        expect(plan.overrides.filter(o => o.action === "removed-local").map(o => o.name))
            .toEqual(["@corabase/types", "@corabase/cms"]);
    });

    it("removes the key too when the block is left empty", () => {
        const onlyLinks = [
            "packages:",
            "  - \"frontend\"",
            "overrides:",
            "  \"@corabase/types\": \"link:../packages/types\"",
            "  \"@corabase/server\": \"link:../packages/server\"",
            "minimumReleaseAge: 0",
            ""
        ].join("\n");
        write("pnpm-workspace.yaml", onlyLinks);

        applyUpgradePlan(planUpgrade(root, "0.21.0", { dropLocalOverrides: true }));

        expect(read("pnpm-workspace.yaml")).toBe("packages:\n  - \"frontend\"\nminimumReleaseAge: 0\n");
    });

    it("keeps the links, and the file, without the flag", () => {
        const onlyLinks = "overrides:\n  \"@corabase/types\": \"link:../packages/types\"\n";
        write("pnpm-workspace.yaml", onlyLinks);
        const plan = planUpgrade(root, "0.21.0");
        expect(plan.writes).toEqual([]);
        expect(plan.overrides[0].action).toBe("kept-local");
    });

    it("does not touch a workspace file with no overrides", () => {
        write("pnpm-workspace.yaml", "packages:\n  - \"frontend\"\n");
        expect(planUpgrade(root, "0.21.0").writes).toEqual([]);
    });

    it("reports an inline overrides map rather than guessing at it", () => {
        write("pnpm-workspace.yaml", "overrides: { \"@corabase/types\": \"0.19.1\" }\n");
        const plan = planUpgrade(root, "0.21.0");
        expect(plan.writes).toEqual([]);
        expect(plan.skipped[0]).toMatchObject({ file: "pnpm-workspace.yaml", field: "overrides" });
    });
});

/**
 * pnpm catalogs.
 *
 * A `catalog:` pin names no version — the version is in `pnpm-workspace.yaml`'s
 * `catalog:` or `catalogs:` block — and both were missed: the pins were
 * reported as "a dist-tag, not a version", the catalog was never moved, and a
 * catalog-based project stayed on its old release while the command said it
 * was already on the new one.
 */
describe("pnpm catalogs", () => {
    it.each([
        ["catalog:", "default"],
        ["catalog:default", "default"],
        ["catalog:legacy", "legacy"]
    ])("reads %s as a reference to the %s catalog", (spec, catalog) => {
        expect(classifySpec(spec)).toEqual({ kind: "catalog", catalog });
    });

    const workspace = [
        "packages:",
        "  - backend",
        "catalog:",
        "  \"@corabase/server\": 0.19.0",
        "  '@corabase/server-postgres': ^0.19.0  # the driver",
        "  hono: 4.10.0",
        "catalogs:",
        "  # Kept for the old admin.",
        "  legacy:",
        "    \"@corabase/client\": ~0.19.0",
        "    react: ^18.0.0",
        "  next:",
        "    \"@corabase/client\": \"0.19.0\"",
        "linkWorkspacePackages: true",
        ""
    ].join("\n");
    const pkg = JSON.stringify({
        dependencies: {
            "@corabase/server": "catalog:",
            "@corabase/server-postgres": "catalog:default",
            "@corabase/client": "catalog:legacy"
        }
    }, null, 2) + "\n";

    it("moves the default catalog and the named ones, and leaves the references as written", () => {
        write("pnpm-workspace.yaml", workspace);
        write("backend/package.json", pkg);

        const plan = planUpgrade(root, "0.22.0");
        applyUpgradePlan(plan);

        expect(read("backend/package.json")).toBe(pkg);
        expect(read("pnpm-workspace.yaml")).toBe(workspace
            .replace("\"@corabase/server\": 0.19.0", "\"@corabase/server\": 0.22.0")
            .replace("'@corabase/server-postgres': ^0.19.0  # the driver", "'@corabase/server-postgres': ^0.22.0  # the driver")
            .replace("\"@corabase/client\": ~0.19.0", "\"@corabase/client\": ~0.22.0")
            .replace("\"@corabase/client\": \"0.19.0\"", "\"@corabase/client\": \"0.22.0\""));
        expect(plan.skipped).toEqual([]);
        expect(plan.changed).toEqual([
            { file: "pnpm-workspace.yaml", name: "@corabase/server", field: "catalog", from: "0.19.0", to: "0.22.0" },
            { file: "pnpm-workspace.yaml", name: "@corabase/server-postgres", field: "catalog", from: "^0.19.0", to: "^0.22.0" },
            { file: "pnpm-workspace.yaml", name: "@corabase/client", field: "catalogs.legacy", from: "~0.19.0", to: "~0.22.0" },
            { file: "pnpm-workspace.yaml", name: "@corabase/client", field: "catalogs.next", from: "0.19.0", to: "0.22.0" }
        ]);
    });

    it("reports a catalog entry it cannot move, with the reason", () => {
        write("pnpm-workspace.yaml", "packages:\n  - backend\ncatalog:\n  \"@corabase/server\": latest\n");
        write("backend/package.json", JSON.stringify({ dependencies: { "@corabase/server": "catalog:" } }));

        const plan = planUpgrade(root, "0.22.0");

        expect(plan.writes).toEqual([]);
        expect(plan.skipped).toEqual([
            { file: "pnpm-workspace.yaml", name: "@corabase/server", field: "catalog", spec: "latest", reason: "a dist-tag, not a version" }
        ]);
    });

    it("reports a reference to a catalog entry it cannot find, rather than passing over it", () => {
        // A project inside a larger workspace keeps its catalog above the
        // project root, where this does not look.
        write("backend/package.json", JSON.stringify({ dependencies: { "@corabase/server": "catalog:" } }));

        const plan = planUpgrade(root, "0.22.0");

        expect(plan.changed).toEqual([]);
        expect(plan.skipped).toEqual([expect.objectContaining({
            file: "backend/package.json",
            name: "@corabase/server",
            spec: "catalog:",
            reason: expect.stringMatching(/no catalog under this project defines it/)
        })]);
    });
});

describe("overrides in package.json", () => {
    it("bumps pnpm.overrides, npm overrides and yarn resolutions", () => {
        const original = JSON.stringify({
            pnpm: { overrides: { "@corabase/server": "0.19.1", hono: "4.10.0" } },
            overrides: { "@corabase/client@<0.20": "^0.19.1" },
            resolutions: { "**/@corabase/types": "~0.19.1" }
        }, null, 4) + "\n";
        write("package.json", original);

        const plan = planUpgrade(root, "0.21.0");
        applyUpgradePlan(plan);

        expect(read("package.json")).toBe(original
            .replace("\"@corabase/server\": \"0.19.1\"", "\"@corabase/server\": \"0.21.0\"")
            .replace("\"^0.19.1\"", "\"^0.21.0\"")
            .replace("\"~0.19.1\"", "\"~0.21.0\""));
        expect(plan.overrides.map(o => [o.name, o.action, o.to])).toEqual([
            ["@corabase/server", "bumped", "0.21.0"],
            ["@corabase/client@<0.20", "bumped", "^0.21.0"],
            ["**/@corabase/types", "bumped", "~0.21.0"]
        ]);
        // An override is not a pin, and is reported as one kind of thing.
        expect(plan.changed).toEqual([]);
    });

    it("drops local overrides, the emptied block, and an emptied pnpm", () => {
        const original = [
            "{",
            "  \"name\": \"shop\",",
            "  \"pnpm\": {",
            "    \"overrides\": {",
            "      \"@corabase/types\": \"link:../packages/types\",",
            "      \"@corabase/server\": \"link:../packages/server\"",
            "    }",
            "  },",
            "  \"resolutions\": {",
            "    \"hono\": \"4.10.0\",",
            "    \"@corabase/client\": \"file:../packages/client\"",
            "  },",
            "  \"private\": true",
            "}",
            ""
        ].join("\n");
        write("package.json", original);

        const plan = planUpgrade(root, "0.21.0", { dropLocalOverrides: true });
        applyUpgradePlan(plan);

        expect(read("package.json")).toBe([
            "{",
            "  \"name\": \"shop\",",
            "  \"resolutions\": {",
            "    \"hono\": \"4.10.0\"",
            "  },",
            "  \"private\": true",
            "}",
            ""
        ].join("\n"));
        expect(plan.overrides.map(o => o.action)).toEqual(["removed-local", "removed-local", "removed-local"]);
    });

    it("keeps pnpm's other settings when its overrides go", () => {
        const original = JSON.stringify({
            pnpm: {
                overrides: { "@corabase/types": "link:../packages/types" },
                onlyBuiltDependencies: ["esbuild"]
            }
        }, null, 2);
        write("package.json", original);

        applyUpgradePlan(planUpgrade(root, "0.21.0", { dropLocalOverrides: true }));

        expect(JSON.parse(read("package.json"))).toEqual({ pnpm: { onlyBuiltDependencies: ["esbuild"] } });
        expect(read("package.json")).toBe("{\n  \"pnpm\": {\n    \"onlyBuiltDependencies\": [\n      \"esbuild\"\n    ]\n  }\n}");
    });

    it("reports a local override without the flag, and leaves it", () => {
        write("package.json", JSON.stringify({ pnpm: { overrides: { "@corabase/types": "link:../t" } } }));
        const plan = planUpgrade(root, "0.21.0");
        expect(plan.writes).toEqual([]);
        expect(plan.overrides).toEqual([
            { file: "package.json", name: "@corabase/types", spec: "link:../t", action: "kept-local" }
        ]);
    });

    it("reports a nested npm override instead of rewriting it", () => {
        write("package.json", JSON.stringify({ overrides: { "@corabase/server": { ".": "0.19.1" } } }));
        const plan = planUpgrade(root, "0.21.0");
        expect(plan.writes).toEqual([]);
        expect(plan.skipped[0]).toMatchObject({ name: "@corabase/server", field: "overrides" });
    });
});

describe("a dry run", () => {
    it("plans everything and writes nothing", () => {
        const original = JSON.stringify({ dependencies: { "@corabase/server": "0.19.1" } }, null, 2);
        write("package.json", original);
        write("pnpm-workspace.yaml", "overrides:\n  \"@corabase/types\": \"link:../t\"\n");

        const plan = planUpgrade(root, "0.21.0", { dropLocalOverrides: true });

        expect(plan.changed).toHaveLength(1);
        expect(plan.writes).toHaveLength(2);
        expect(read("package.json")).toBe(original);
        expect(read("pnpm-workspace.yaml")).toContain("link:");
    });
});

describe("resolveTarget", () => {
    it("uses an exact version as written, without asking the registry", async () => {
        const npmView = vi.fn(async () => "9.9.9");
        expect(await resolveTarget("0.21.0", npmView)).toBe("0.21.0");
        expect(await resolveTarget("0.21.1-canary.g8c5a265", npmView)).toBe("0.21.1-canary.g8c5a265");
        expect(await resolveTarget("v0.21.0", npmView)).toBe("0.21.0");
        expect(npmView).not.toHaveBeenCalled();
    });

    it("asks the registry what a tag points at, for the CLI package", async () => {
        const npmView = vi.fn(async () => "0.21.1-canary.g8c5a265\n");
        expect(await resolveTarget("canary", npmView)).toBe("0.21.1-canary.g8c5a265");
        expect(npmView).toHaveBeenCalledWith("@corabase/cli@canary");
    });

    it("refuses when the registry cannot be asked", async () => {
        const npmView = vi.fn(async () => {
            throw new Error("npm error code E404\nnpm error 404 Not Found");
        });
        await expect(resolveTarget("nope", npmView)).rejects.toMatchObject({
            code: "target_unresolved",
            message: expect.stringContaining("E404")
        });
    });

    it("refuses an answer that is not one version", async () => {
        await expect(resolveTarget("beta", async () => "")).rejects.toMatchObject({ code: "target_unresolved" });
        await expect(resolveTarget("beta", async () => "@corabase/cli@0.20.0 '0.20.0'\n@corabase/cli@0.21.0 '0.21.0'"))
            .rejects.toMatchObject({ code: "target_unresolved" });
    });

    it("refuses a range, which is neither a version nor a tag", async () => {
        const npmView = vi.fn(async () => "0.21.0");
        await expect(resolveTarget("^0.21", npmView)).rejects.toMatchObject({ code: "target_invalid" });
        expect(npmView).not.toHaveBeenCalled();
    });
});

describe("detectInstaller", () => {
    it.each([
        ["pnpm-lock.yaml", "pnpm"],
        ["package-lock.json", "npm"],
        ["yarn.lock", "yarn"],
        ["bun.lockb", "bun"],
        ["bun.lock", "bun"]
    ])("reads %s as %s", (lockfile, installer) => {
        write(".git/HEAD", "ref: refs/heads/main\n");
        write(lockfile, "");
        expect(detectInstaller(root)).toBe(installer);
    });

    it("takes pnpm from a workspace file when there is no lockfile, and npm otherwise", () => {
        write(".git/HEAD", "");
        expect(detectInstaller(root)).toBe("npm");
        write("pnpm-workspace.yaml", "packages: []\n");
        expect(detectInstaller(root)).toBe("pnpm");
    });

    it("finds the lockfile of the workspace a project sits in", () => {
        write(".git/HEAD", "");
        write("pnpm-lock.yaml", "");
        fs.mkdirSync(path.join(root, "apps", "shop"), { recursive: true });
        expect(detectInstaller(path.join(root, "apps", "shop"))).toBe("pnpm");
    });

    it("does not look above the repository", () => {
        write("pnpm-lock.yaml", "");
        write("repo/.git/HEAD", "");
        expect(detectInstaller(path.join(root, "repo"))).toBe("npm");
    });

    it("installs with each one's own command", () => {
        expect(installCommand("pnpm")).toEqual(["pnpm", ["install"]]);
        expect(installCommand("npm")).toEqual(["npm", ["install"]]);
        expect(installCommand("yarn")).toEqual(["yarn", ["install"]]);
        expect(installCommand("bun")).toEqual(["bun", ["install"]]);
    });
});

describe("isDowngrade", () => {
    it("orders releases and prereleases the way SemVer does", () => {
        expect(isDowngrade("0.22.0", "0.21.0")).toBe(true);
        expect(isDowngrade("^0.19.1", "^0.21.0")).toBe(false);
        expect(isDowngrade("0.21.0", "0.21.0-canary.1")).toBe(true);
        expect(isDowngrade("0.21.0-canary.1", "0.21.0")).toBe(false);
        expect(isDowngrade("0.21.1-canary.10", "0.21.1-canary.9")).toBe(true);
        expect(isDowngrade("0.21.0", "0.21.0")).toBe(false);
        expect(isDowngrade("0.25.0-beta.1", "0.25.0-alpha.3")).toBe(true);
    });

    it("does not order two builds of one channel by their hashes", () => {
        // SemVer compares `gcb918fc` and `g8c5a265` as text, which says nothing
        // about which canary was published first — and read as an order, it
        // refused half of all canary-to-canary upgrades as downgrades.
        expect(isDowngrade("0.24.1-canary.gcb918fc", "0.24.1-canary.g8c5a265")).toBe(false);
        expect(isDowngrade("0.24.1-canary.g8c5a265", "0.24.1-canary.gcb918fc")).toBe(false);
        expect(isDowngrade("0.24.1-canary.gcb918fc", "0.24.0")).toBe(true);
        expect(isDowngrade("0.24.1-canary.gcb918fc", "0.24.1")).toBe(false);
    });
});

describe("prereleaseChannel", () => {
    it("names the channel the pins are on", () => {
        expect(prereleaseChannel(["0.24.1-canary.gcb918fc", "^0.24.1-canary.gcb918fc"])).toBe("canary");
        expect(prereleaseChannel(["0.24.0", "0.24.1-canary.gcb918fc"])).toBe("canary");
    });

    it("is null on a release, on two channels, or on a bare number", () => {
        expect(prereleaseChannel(["0.24.0", "~0.23.1"])).toBeNull();
        expect(prereleaseChannel(["0.25.0-beta.1", "0.24.1-canary.gcb918fc"])).toBeNull();
        expect(prereleaseChannel(["0.25.0-1"])).toBeNull();
        expect(prereleaseChannel([])).toBeNull();
    });
});

describe("a project from before the rename to Corabase", () => {
    it("moves each @rebasepro pin to @corabase at the target, in place", () => {
        write("package.json", [
            "{",
            "  \"dependencies\": {",
            "    \"@rebasepro/server\": \"^0.38.1\",",
            "    \"hono\": \"^4.0.0\"",
            "  },",
            "  \"devDependencies\": { \"@rebasepro/cli\": \"0.38.1\" }",
            "}",
            ""
        ].join("\n"));
        applyUpgradePlan(planUpgrade(root, "0.39.0"));
        expect(read("package.json")).toBe([
            "{",
            "  \"dependencies\": {",
            "    \"@corabase/server\": \"^0.39.0\",",
            "    \"hono\": \"^4.0.0\"",
            "  },",
            "  \"devDependencies\": { \"@corabase/cli\": \"0.39.0\" }",
            "}",
            ""
        ].join("\n"));
    });

    it("rewrites its imports and tsconfig paths, and nothing under node_modules", () => {
        write("backend/schema/posts.ts", "import { defineTable, col } from \"@rebasepro/server/schema\";\nexport const x = import('@rebasepro/client');\n");
        write("tsconfig.json", "{ \"compilerOptions\": { \"paths\": { \"@rebasepro/*\": [\"./x/*\"] } } }\n");
        write("node_modules/@rebasepro/server/index.js", "export * from \"@rebasepro/types\";\n");
        expect(rewriteLegacyImports(root, true)).toEqual(["backend/schema/posts.ts", "tsconfig.json"]);
        expect(rewriteLegacyImports(root)).toEqual(["backend/schema/posts.ts", "tsconfig.json"]);
        expect(read("backend/schema/posts.ts")).toBe("import { defineTable, col } from \"@corabase/server/schema\";\nexport const x = import('@corabase/client');\n");
        expect(read("node_modules/@rebasepro/server/index.js")).toContain("@rebasepro/types");
    });
});

/**
 * A 0.38 scaffold's stylesheet imports the UI kit's CSS and points Tailwind at
 * the installed packages: `@import "@rebasepro/ui/index.css"` and
 * `@source "../node_modules/@rebasepro"`. An upgrade that rewrote the
 * TypeScript but not those left a project whose build failed on its first run.
 */
describe("the runtime image from before the rename", () => {
    it("points compose files, Dockerfiles, .env files and Helm values at corabase/server", () => {
        write("docker-compose.yml", "services:\n  api:\n    image: rebasepro/server:${CORABASE_VERSION:-latest}\n");
        write("Dockerfile", "FROM rebasepro/server:0.41.0\nCOPY dist-bundle /bundle\n");
        write(".env.example", "# The runtime image tag the compose file runs: `rebasepro/server:${CORABASE_VERSION}`.\n");
        write("deploy/values.prod.yaml", "image:\n  repository: rebasepro/server\n");

        expect(rewriteLegacyRuntimeImage(root, true)).toEqual([".env.example", "Dockerfile", "deploy/values.prod.yaml", "docker-compose.yml"]);
        expect(read("Dockerfile")).toContain("FROM rebasepro/server:0.41.0");

        expect(rewriteLegacyRuntimeImage(root)).toEqual([".env.example", "Dockerfile", "deploy/values.prod.yaml", "docker-compose.yml"]);
        expect(read("docker-compose.yml")).toContain("image: corabase/server:${CORABASE_VERSION:-latest}");
        expect(read("Dockerfile")).toBe("FROM corabase/server:0.41.0\nCOPY dist-bundle /bundle\n");
        expect(read(".env.example")).toContain("`corabase/server:${CORABASE_VERSION}`");
        expect(read("deploy/values.prod.yaml")).toContain("repository: corabase/server");
        expect(rewriteLegacyRuntimeImage(root)).toEqual([]);
    });

    it("leaves another registry's path, longer names and other files alone", () => {
        const compose = [
            "services:",
            "  api:",
            "    image: europe-west1-docker.pkg.dev/p/rebase-saas-images/rebasepro/server:1.2.3",
            "  other:",
            "    image: rebasepro/server-tools:1",
            ""
        ].join("\n");
        write("docker-compose.yml", compose);
        write("README.md", "Runs rebasepro/server.\n");

        expect(rewriteLegacyRuntimeImage(root)).toEqual([]);
        expect(read("docker-compose.yml")).toBe(compose);
        expect(read("README.md")).toBe("Runs rebasepro/server.\n");
    });
});

describe("stylesheets and HTML from before the rename", () => {
    const css = [
        "@import \"tailwindcss\";",
        "@import \"@rebasepro/ui/index.css\" layer(base);",
        "",
        "@source \"../node_modules/@rebasepro\";",
        "@source '../node_modules/@rebasepro/app/dist';",
        "/* The @rebasepro scope, rebasepro/ and node_modules/@rebaseproish stay as written. */",
        ""
    ].join("\n");

    it("rewrites @import and @source in CSS, SCSS and Less, and leaves unrelated text alone", () => {
        write("frontend/src/index.css", css);
        write("frontend/src/theme.scss", "@use \"@rebasepro/ui/tokens\";\n");
        write("frontend/src/legacy.less", "@import (css) '@rebasepro/ui/index.css';\n");

        expect(rewriteLegacyImports(root)).toEqual(["frontend/src/index.css", "frontend/src/legacy.less", "frontend/src/theme.scss"]);

        expect(read("frontend/src/index.css")).toBe([
            "@import \"tailwindcss\";",
            "@import \"@corabase/ui/index.css\" layer(base);",
            "",
            "@source \"../node_modules/@corabase\";",
            "@source '../node_modules/@corabase/app/dist';",
            "/* The @rebasepro scope, rebasepro/ and node_modules/@rebaseproish stay as written. */",
            ""
        ].join("\n"));
        expect(read("frontend/src/theme.scss")).toBe("@use \"@corabase/ui/tokens\";\n");
        expect(read("frontend/src/legacy.less")).toBe("@import (css) '@corabase/ui/index.css';\n");
    });

    it("rewrites an HTML entry, and a node_modules/@rebasepro path in a config file", () => {
        write("frontend/index.html", "<link rel=\"stylesheet\" href=\"/node_modules/@rebasepro/ui/index.css\">\n");
        write("frontend/vite.config.ts", "const ui = path.resolve(__dirname, \"node_modules/@rebasepro/ui\");\n");

        expect(rewriteLegacyImports(root)).toEqual(["frontend/index.html", "frontend/vite.config.ts"]);
        expect(read("frontend/index.html")).toBe("<link rel=\"stylesheet\" href=\"/node_modules/@corabase/ui/index.css\">\n");
        expect(read("frontend/vite.config.ts")).toBe("const ui = path.resolve(__dirname, \"node_modules/@corabase/ui\");\n");
    });
});

/**
 * pnpm catalogs keyed by the old scope. The imports were rewritten to
 * `@corabase/*` while `catalog: "@rebasepro/client": 0.38.1` and the
 * `"@rebasepro/client": "catalog:"` reference stayed, so the project imported
 * packages its catalog never installed.
 */
describe("pnpm catalogs from before the rename", () => {
    const workspace = [
        "packages:",
        "  - \"apps/*\"",
        "catalog:",
        "  \"@rebasepro/client\": 0.38.1",
        "  hono: 4.10.0",
        "catalogs:",
        "  rebase:",
        "    '@rebasepro/app': ^0.38.1  # the admin",
        ""
    ].join("\n");
    const pkg = [
        "{",
        "  \"name\": \"web\",",
        "  \"dependencies\": {",
        "    \"@rebasepro/client\": \"catalog:\",",
        "    \"@rebasepro/app\": \"catalog:rebase\",",
        "    \"lib\": \"workspace:*\"",
        "  }",
        "}",
        ""
    ].join("\n");

    it("renames the catalog entries and the references, and moves the versions", () => {
        write("pnpm-workspace.yaml", workspace);
        write("apps/web/package.json", pkg);

        const plan = planUpgrade(root, "0.40.0");
        applyUpgradePlan(plan);

        expect(read("pnpm-workspace.yaml")).toBe(workspace
            .replace("\"@rebasepro/client\": 0.38.1", "\"@corabase/client\": 0.40.0")
            .replace("'@rebasepro/app': ^0.38.1  # the admin", "'@corabase/app': ^0.40.0  # the admin"));
        expect(read("apps/web/package.json")).toBe(pkg
            .replace("\"@rebasepro/client\": \"catalog:\"", "\"@corabase/client\": \"catalog:\"")
            .replace("\"@rebasepro/app\": \"catalog:rebase\"", "\"@corabase/app\": \"catalog:rebase\""));
        expect(plan.skipped).toEqual([]);
        expect(plan.changed).toEqual([
            { file: "pnpm-workspace.yaml", name: "@corabase/client", field: "catalog", from: "@rebasepro/client@0.38.1", to: "0.40.0" },
            { file: "pnpm-workspace.yaml", name: "@corabase/app", field: "catalogs.rebase", from: "@rebasepro/app@^0.38.1", to: "^0.40.0" },
            { file: "apps/web/package.json", name: "@corabase/client", field: "dependencies", from: "@rebasepro/client@catalog:", to: "catalog:" },
            { file: "apps/web/package.json", name: "@corabase/app", field: "dependencies", from: "@rebasepro/app@catalog:rebase", to: "catalog:rebase" }
        ]);
    });

    it("renames a reference to a catalog that already uses the new name", () => {
        write("pnpm-workspace.yaml", "packages:\n  - \"apps/*\"\ncatalog:\n  \"@corabase/client\": 0.40.0\n");
        write("apps/web/package.json", JSON.stringify({ dependencies: { "@rebasepro/client": "catalog:" } }));

        const plan = planUpgrade(root, "0.40.0");
        applyUpgradePlan(plan);

        expect(JSON.parse(read("apps/web/package.json"))).toEqual({ dependencies: { "@corabase/client": "catalog:" } });
        expect(plan.skipped).toEqual([]);
    });

    it("leaves a reference it cannot resolve under either name as written, and says so", () => {
        write("apps/web/package.json", JSON.stringify({ dependencies: { "@rebasepro/client": "catalog:" } }));

        const plan = planUpgrade(root, "0.40.0");

        expect(plan.writes).toEqual([]);
        expect(plan.skipped).toEqual([expect.objectContaining({
            name: "@rebasepro/client",
            reason: expect.stringMatching(/no catalog under this project defines it/)
        })]);
    });

    it("keeps a legacy catalog entry it cannot move under its own name, with its reference", () => {
        write("pnpm-workspace.yaml", "catalog:\n  \"@rebasepro/client\": latest\n");
        write("apps/web/package.json", JSON.stringify({ dependencies: { "@rebasepro/client": "catalog:" } }));

        const plan = planUpgrade(root, "0.40.0");

        expect(plan.writes).toEqual([]);
        expect(plan.skipped).toEqual([
            { file: "pnpm-workspace.yaml", name: "@rebasepro/client", field: "catalog", spec: "latest", reason: "a dist-tag, not a version" }
        ]);
    });
});

describe("overrides, peers and config files from before the rename", () => {
    it("finds a framework package under the old scope as an override target", () => {
        expect(overrideTarget("@rebasepro/types")).toBe("@rebasepro/types");
        expect(overrideTarget("**/@rebasepro/client")).toBe("@rebasepro/client");
        expect(overrideTarget("parent>@rebasepro/server@<0.39")).toBe("@rebasepro/server");
        expect(overrideTarget("@rebasepro/server>hono")).toBeNull();
    });

    it("renames and moves package.json overrides, and reports local ones", () => {
        const original = [
            "{",
            "  \"name\": \"mono\",",
            "  \"pnpm\": { \"overrides\": { \"@rebasepro/server\": \"0.38.1\", \"@rebasepro/ui\": \"link:../rebase/packages/ui\" } },",
            "  \"overrides\": { \"@rebasepro/types\": \"0.38.1\" },",
            "  \"resolutions\": { \"**/@rebasepro/client\": \"^0.38.1\" }",
            "}",
            ""
        ].join("\n");
        write("package.json", original);

        const plan = planUpgrade(root, "0.40.0");
        applyUpgradePlan(plan);

        expect(read("package.json")).toBe(original
            .replace("\"@rebasepro/server\": \"0.38.1\"", "\"@corabase/server\": \"0.40.0\"")
            .replace("\"@rebasepro/types\": \"0.38.1\"", "\"@corabase/types\": \"0.40.0\"")
            .replace("\"**/@rebasepro/client\": \"^0.38.1\"", "\"**/@corabase/client\": \"^0.40.0\""));
        expect(plan.overrides).toEqual([
            { file: "package.json", name: "@corabase/server", renamedFrom: "@rebasepro/server", spec: "0.38.1", action: "bumped", to: "0.40.0" },
            { file: "package.json", name: "@rebasepro/ui", spec: "link:../rebase/packages/ui", action: "kept-local" },
            { file: "package.json", name: "@corabase/types", renamedFrom: "@rebasepro/types", spec: "0.38.1", action: "bumped", to: "0.40.0" },
            { file: "package.json", name: "**/@corabase/client", renamedFrom: "**/@rebasepro/client", spec: "^0.38.1", action: "bumped", to: "^0.40.0" }
        ]);
    });

    it("removes a local override of the old scope with --drop-local-overrides", () => {
        write("package.json", JSON.stringify({ pnpm: { overrides: { "@rebasepro/ui": "file:../ui" } }, private: true }, null, 2));

        const plan = planUpgrade(root, "0.40.0", { dropLocalOverrides: true });
        applyUpgradePlan(plan);

        expect(JSON.parse(read("package.json"))).toEqual({ private: true });
        expect(plan.overrides).toEqual([{ file: "package.json", name: "@rebasepro/ui", spec: "file:../ui", action: "removed-local" }]);
    });

    it("renames and moves pnpm-workspace.yaml overrides", () => {
        const workspace = "overrides:\n  \"@rebasepro/server\": \"0.38.1\"\n  '@rebasepro/ui': link:../ui\n  hono: 4.10.0\n";
        write("pnpm-workspace.yaml", workspace);

        const plan = planUpgrade(root, "0.40.0");
        applyUpgradePlan(plan);

        expect(read("pnpm-workspace.yaml")).toBe(workspace.replace("\"@rebasepro/server\": \"0.38.1\"", "\"@corabase/server\": \"0.40.0\""));
        expect(plan.overrides.map(o => [o.name, o.action, o.to])).toEqual([
            ["@corabase/server", "bumped", "0.40.0"],
            ["@rebasepro/ui", "kept-local", undefined]
        ]);
    });

    it("renames peerDependencies of the old scope, and leaves the new scope's as written", () => {
        const original = JSON.stringify({
            name: "lib",
            peerDependencies: {
                "@rebasepro/types": "^0.38.0",
                "@rebasepro/client": ">=0.38",
                "@rebasepro/server": "^0.38",
                "@rebasepro/app": "*",
                "@corabase/cms": "^0.39.0",
                react: "^18.0.0"
            },
            devDependencies: { "@corabase/types": "0.40.0" }
        }, null, 2) + "\n";
        write("packages/lib/package.json", original);

        const plan = planUpgrade(root, "0.40.0");
        applyUpgradePlan(plan);

        expect(JSON.parse(read("packages/lib/package.json")).peerDependencies).toEqual({
            // A plain version moves to the target, keeping its prefix.
            "@corabase/types": "^0.40.0",
            // A floor or a wildcard already admits the target.
            "@corabase/client": ">=0.38",
            "@corabase/app": "*",
            // A range no @corabase release satisfies takes the target's caret.
            "@corabase/server": "^0.40.0",
            "@corabase/cms": "^0.39.0",
            react: "^18.0.0"
        });
        // In place: the order of the block is kept.
        expect(Object.keys(JSON.parse(read("packages/lib/package.json")).peerDependencies))
            .toEqual(["@corabase/types", "@corabase/client", "@corabase/server", "@corabase/app", "@corabase/cms", "react"]);
        expect(plan.changed.filter(pin => pin.field === "peerDependencies").map(pin => [pin.name, pin.from, pin.to])).toEqual([
            ["@corabase/types", "@rebasepro/types@^0.38.0", "^0.40.0"],
            ["@corabase/client", "@rebasepro/client@>=0.38", ">=0.38"],
            ["@corabase/server", "@rebasepro/server@^0.38", "^0.40.0"],
            ["@corabase/app", "@rebasepro/app@*", "*"]
        ]);
    });

    it("rewrites imports in dot-directories that hold source, and skips generated ones and nested checkouts", () => {
        const source = "import { Button } from \"@rebasepro/ui\";\n";
        write(".storybook/preview.tsx", source);
        write(".config/vitest.setup.ts", source);
        // Never entered:
        write(".git/hooks/x.js", source);
        write(".corabase/cache/x.js", source);
        write(".corabase/cache/x.js", source);
        write(".next/server/x.js", source);
        write(".svelte-kit/output/x.js", source);
        write(".turbo/x.js", source);
        write(".claude/worktrees/copy/.git", "gitdir: /elsewhere\n");
        write(".claude/worktrees/copy/src/x.ts", source);

        expect(rewriteLegacyImports(root)).toEqual([".config/vitest.setup.ts", ".storybook/preview.tsx"]);
        expect(read(".claude/worktrees/copy/src/x.ts")).toBe(source);
        expect(read(".next/server/x.js")).toBe(source);
    });

    /**
     * A 0.38 scaffold's agent instructions tell every assistant to import from
     * `@rebasepro/server/schema`. Left as they were, the next import an agent
     * wrote named a package the upgrade had just uninstalled, and the build
     * broke on it. Only the scope moves: the rest of each file is the
     * project's, and stays byte for byte.
     */
    it("rewrites the scope in the project's agent instruction files, and nothing else in them", () => {
        const before = [
            "# Project rules",
            "",
            "- Declare a table with `defineTable` from `@rebasepro/server/schema`; guard routes with `requireAuth` from `@rebasepro/server/functions`.",
            "- Import the @rebasepro/ui kit; the @rebasepro scope is the framework. Mail ops@rebasepro.dev, not node_modules/@rebaseproish.",
            "",
            "```ts",
            "import { defineTable } from \"@rebasepro/server/schema\";",
            "```",
            "",
            "Run `cora dev` to start.",
            ""
        ].join("\n");
        const after = [
            "# Project rules",
            "",
            "- Declare a table with `defineTable` from `@corabase/server/schema`; guard routes with `requireAuth` from `@corabase/server/functions`.",
            "- Import the @corabase/ui kit; the @corabase scope is the framework. Mail ops@rebasepro.dev, not node_modules/@rebaseproish.",
            "",
            "```ts",
            "import { defineTable } from \"@corabase/server/schema\";",
            "```",
            "",
            "Run `cora dev` to start.",
            ""
        ].join("\n");
        const files = ["CLAUDE.md", "AGENTS.md", ".cursorrules", ".windsurfrules", ".github/copilot-instructions.md", "ai-instructions.md", "frontend/CLAUDE.md"];
        for (const file of files) write(file, before);
        // Prose that is not an instruction file is the project's to word.
        write("README.md", before);
        write("docs/copilot-instructions.md", before);

        const expected = [...files].sort();
        expect(rewriteLegacyImports(root, true)).toEqual(expected);
        for (const file of files) expect(read(file)).toBe(before);

        expect(rewriteLegacyImports(root)).toEqual(expected);
        for (const file of files) expect(read(file)).toBe(after);
        expect(read("README.md")).toBe(before);
        expect(read("docs/copilot-instructions.md")).toBe(before);
    });

    it("rewrites jsconfig.json paths beside tsconfig.json", () => {
        write("jsconfig.json", "{ \"compilerOptions\": { \"paths\": { \"@rebasepro/*\": [\"./x/*\"] } } }\n");
        expect(rewriteLegacyImports(root)).toEqual(["jsconfig.json"]);
        expect(read("jsconfig.json")).toContain("\"@corabase/*\"");
    });
});

/**
 * Whether node_modules holds what the pins say: how `cora upgrade` tells a
 * project already on the release from one whose last install never finished.
 */
describe("pinsNotInstalled", () => {
    function installed(dir: string, name: string, version: string): void {
        write(path.join(dir, "node_modules", name, "package.json"), JSON.stringify({ name, version }));
    }

    beforeEach(() => {
        write("package.json", JSON.stringify({ devDependencies: { "@corabase/cli": "0.21.0" } }));
        write("backend/package.json", JSON.stringify({ dependencies: { "@corabase/server": "^0.21.0", "@corabase/types": "workspace:*" } }));
    });

    it("names every pinned package that is absent or older, and none a workspace: link pins", () => {
        installed(".", "@corabase/cli", "0.19.1");
        expect(pinsNotInstalled(root, planUpgrade(root, "0.21.0"))).toEqual(["@corabase/cli", "@corabase/server"]);
    });

    it("is empty once the install has completed, wherever Node would find each package", () => {
        installed(".", "@corabase/cli", "0.21.0");
        // A range resolves to a newer patch, and that is installed too.
        installed("backend", "@corabase/server", "0.21.2");
        expect(pinsNotInstalled(root, planUpgrade(root, "0.21.0"))).toEqual([]);
    });

    it("takes a Plug'n'Play project, which keeps no node_modules, as installed", () => {
        write(".pnp.cjs", "");
        expect(pinsNotInstalled(root, planUpgrade(root, "0.21.0"))).toEqual([]);
    });
});
