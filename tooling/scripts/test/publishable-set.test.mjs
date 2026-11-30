/**
 * Tests for the publishable-set derivation and its gate.
 *
 * The failure these exist for produced no error anywhere: `publish.yml` named
 * its packages as literal paths, one of those directories moved, pnpm matched
 * nothing and **exited 0**, and `@rebasepro/agent-skills` fell out of four
 * releases while every job stayed green. The CLI, which depends on it as
 * `workspace:*`, then published a `"0.16.0"` pin nobody wrote.
 *
 * So the assertions are about *completeness* — does the derivation find a
 * package wherever it lives, and does the gate notice one left behind — driven
 * against synthetic workspaces on disk, because the globbing and the YAML
 * parsing are the parts that broke and a mocked filesystem would not exercise
 * them.
 *
 * Run: node --test tooling/scripts/test/publishable-set.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { workspaceGlobs, workspacePackages, publishablePackages, setVersion } from "../publishable-packages.mjs";
import { checkPublishableSet, RELEASE_FILES, WORKFLOW } from "../check-publishable-set.mjs";

/** The one expression every release file must compute its baseline with. */
const DERIVATION = "git describe --tags --abbrev=0 --match 'v[0-9]*.[0-9]*.[0-9]*' 2>/dev/null || true";

/** A workflow that does everything right, so a test can vary one thing. */
const GOOD_WORKFLOW = `
      - name: Determine version
        run: |
          LATEST_TAG=$(${DERIVATION})
      - name: Bump versions
        run: node tooling/scripts/publishable-packages.mjs --set-version "$VERSION"
      - name: Pack
        run: for pkg_dir in $(node tooling/scripts/publishable-packages.mjs --dirs); do :; done
      - name: Publish
        run: pnpm -r publish --no-git-checks --access public
`;

/**
 * Build a workspace on disk.
 *
 * @param {Record<string, object>} pkgs  dir → package.json contents
 * @param {string[]} globs               the `packages:` block
 */
function workspace(pkgs, globs = ["packages/*", "tooling/thing"]) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-pubset-"));
    fs.writeFileSync(
        path.join(root, "pnpm-workspace.yaml"),
        `trustLockfile: true\npackages:\n${globs.map(g => `  - ${g}\n`).join("")}allowBuilds:\n  atlas: true\n`
    );
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ name: "root", private: true }));
    for (const [dir, manifest] of Object.entries(pkgs)) {
        fs.mkdirSync(path.join(root, dir), { recursive: true });
        fs.writeFileSync(path.join(root, dir, "package.json"), `${JSON.stringify(manifest, null, 2)}\n`);
    }
    for (const rel of RELEASE_FILES) {
        fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), GOOD_WORKFLOW);
    }
    return root;
}

/** A well-formed publishable manifest. */
const ok = (name, version = "1.0.0", extra = {}) =>
    ({ name, version, files: ["dist"], ...extra });

test("workspaceGlobs reads the packages block and stops at the next key", () => {
    const root = workspace({}, ["packages/*", "tooling/thing", "app"]);
    assert.deepEqual(workspaceGlobs(root), ["packages/*", "tooling/thing", "app"]);
});

test("workspaceGlobs reads past a comment inside the packages block", () => {
    // `check-eject.mts` had a parser of its own that stopped at the first
    // non-item line, so a comment between two globs hid every glob after it
    // and the check over them passed vacuously. It uses this one now.
    const root = workspace({});
    fs.writeFileSync(
        path.join(root, "pnpm-workspace.yaml"),
        "packages:\n  - \"frontend\"\n  # the API\n  - 'backend'\n\n  - config  # shared\nallowBuilds:\n  esbuild: true\n"
    );
    assert.deepEqual(workspaceGlobs(root), ["frontend", "backend", "config"]);
});

test("workspaceGlobs refuses a shape it might misread rather than guessing", () => {
    const root = workspace({});
    fs.writeFileSync(
        path.join(root, "pnpm-workspace.yaml"),
        "packages:\n  - packages/*\n  nested:\n    - oops\n"
    );
    assert.throws(() => workspaceGlobs(root), /not a plain list item/);
});

test("the derivation finds a package wherever the workspace puts it", () => {
    // The regression in one assertion: the package under `tooling/` must be
    // found by exactly the same call that finds the ones under `packages/`.
    const root = workspace({
        "packages/cli": ok("@rebasepro/cli"),
        "tooling/thing": ok("@rebasepro/agent-skills")
    });
    assert.deepEqual(publishablePackages(root).map(p => p.name),
        ["@rebasepro/agent-skills", "@rebasepro/cli"]);
});

test("private packages are workspace members but never publishable", () => {
    const root = workspace({
        "packages/cli": ok("@rebasepro/cli"),
        "packages/app": { name: "@rebasepro/app", version: "1.0.0", private: true }
    });
    assert.equal(workspacePackages(root).length, 2);
    assert.deepEqual(publishablePackages(root).map(p => p.name), ["@rebasepro/cli"]);
});

test("a `!` glob takes matches out of the workspace, as pnpm reads it", () => {
    // `app/*` matched `rebase build`'s output — `app/dist-bundle` has a
    // package.json of its own, and pnpm counted it as a member.
    const root = workspace({
        "app/backend": ok("backend"),
        "app/dist-bundle": { name: "rebase-bundle", private: true },
        "app/dist-bundle-acceptance": { name: "rebase-bundle", private: true }
    }, ["app/*", "'!app/dist-bundle*'"]);
    assert.deepEqual(workspaceGlobs(root), ["app/*", "!app/dist-bundle*"]);
    assert.deepEqual(workspacePackages(root).map(p => p.dir), ["app/backend"]);
});

/**
 * The repository's own globs, against the lockfile's own importers.
 *
 * A build in `app/` writes `app/dist-bundle/package.json` (and the acceptance
 * suite `app/dist-bundle-acceptance/`), and `app/*` made each a workspace
 * member: the lockfile recorded them, and the next build's package.json no
 * longer matched what it recorded, so `pnpm install --frozen-lockfile` failed
 * after any local build. Rebuilt on disk rather than read from this checkout,
 * so the answer does not depend on what happens to be built or checked out
 * here (`saas/` is a private repository).
 */
test("the repository's globs match every lockfile importer, and no build output", () => {
    const repo = path.resolve(import.meta.dirname, "..", "..", "..");
    const lockfile = fs.readFileSync(path.join(repo, "pnpm-lock.yaml"), "utf8");
    const block = lockfile.slice(lockfile.indexOf("\nimporters:\n") + 1);
    const end = block.search(/\n[a-z]/);
    const importers = [...(end === -1 ? block : block.slice(0, end)).matchAll(/^ {2}([^ \n][^:\n]*):/gm)]
        .map(match => match[1])
        .filter(dir => dir !== ".");
    assert.ok(importers.includes("app/backend") && importers.includes("packages/cli"), "read the importers");
    assert.ok(!importers.some(dir => dir.startsWith("app/dist")), "the lockfile records no build output");

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rebase-globs-"));
    fs.copyFileSync(path.join(repo, "pnpm-workspace.yaml"), path.join(root, "pnpm-workspace.yaml"));
    const manifests = Object.fromEntries(importers.map(dir => [dir, { name: dir }]));
    for (const output of ["app/dist-bundle", "app/dist-bundle-acceptance", "app/dist-bundle-staging"]) {
        manifests[output] = { name: "rebase-bundle", private: true };
    }
    for (const [dir, manifest] of Object.entries(manifests)) {
        fs.mkdirSync(path.join(root, dir), { recursive: true });
        fs.writeFileSync(path.join(root, dir, "package.json"), JSON.stringify(manifest));
    }

    assert.deepEqual(workspacePackages(root).map(p => p.dir).sort(), [...importers].sort());
});

test("setVersion moves every publishable package and leaves private ones alone", () => {
    const root = workspace({
        "packages/cli": ok("@rebasepro/cli", "0.17.2"),
        "tooling/thing": ok("@rebasepro/agent-skills", "0.16.0"),
        "packages/app": { name: "@rebasepro/app", version: "0.0.1", private: true }
    });
    const changed = setVersion("0.18.0", root);

    assert.deepEqual(changed.map(c => c.name).sort(), ["@rebasepro/agent-skills", "@rebasepro/cli"]);
    assert.deepEqual([...new Set(publishablePackages(root).map(p => p.version))], ["0.18.0"]);
    const app = JSON.parse(fs.readFileSync(path.join(root, "packages/app/package.json"), "utf8"));
    assert.equal(app.version, "0.0.1", "a private package is not part of the release");
});

test("setVersion refuses something that is not a version", () => {
    const root = workspace({ "packages/cli": ok("@rebasepro/cli") });
    assert.throws(() => setVersion("latest", root), /Not a version/);
});

/* ── The gate ─────────────────────────────────────────────────────── */

const messages = (root, workflow) =>
    checkPublishableSet({ root, sources: workflow ? { [WORKFLOW]: workflow } : undefined })
        .map(f => f.message);

test("a workspace in lockstep, derived by the workflow, is clean", () => {
    const root = workspace({
        "packages/cli": ok("@rebasepro/cli", "0.17.2"),
        "tooling/thing": ok("@rebasepro/agent-skills", "0.17.2")
    });
    assert.deepEqual(checkPublishableSet({ root }), []);
});

test("a package left behind by the bump is a finding", () => {
    // Exactly the incident: 21 packages moved, one did not.
    const root = workspace({
        "packages/cli": ok("@rebasepro/cli", "0.17.2"),
        "tooling/thing": ok("@rebasepro/agent-skills", "0.16.0")
    });
    const found = checkPublishableSet({ root });
    assert.equal(found.length, 1);
    assert.match(found[0].message, /not in lockstep/);
    // It has to name the straggler and the version everything else is at,
    // or the person reading CI cannot tell which package to bump.
    assert.match(found[0].detail, /@rebasepro\/agent-skills is at 0\.16\.0, not 0\.17\.2/);
});

test("the straggler is the one left behind, not the one in the minority", () => {
    // A 1-1 split has no majority. The first draft picked by count and named the
    // up-to-date package as the straggler — a message that sends whoever reads
    // CI to edit the one file that was correct.
    const root = workspace({
        "packages/cli": ok("@rebasepro/cli", "0.17.2"),
        "tooling/thing": ok("@rebasepro/agent-skills", "0.16.0")
    });
    const [finding] = checkPublishableSet({ root });
    assert.match(finding.detail, /@rebasepro\/agent-skills is at 0\.16\.0, not 0\.17\.2/);
    assert.doesNotMatch(finding.detail, /@rebasepro\/cli is at/);
});

test("a path filter in the workflow is a finding even when versions agree", () => {
    // The cause, caught one layer before the symptom — this is what would have
    // failed on the commit that moved the directory.
    const root = workspace({ "packages/cli": ok("@rebasepro/cli") });
    const found = messages(root, `
        run: pnpm --filter './packages/*' --filter './rebase-agent-skills' -r publish
        run: node tooling/scripts/publishable-packages.mjs --set-version "$V"
    `);
    assert.equal(found.length, 1);
    assert.match(found[0], /selects packages by path/);
});

test("a path filter is a finding however it is quoted or joined", () => {
    // Only `--filter '<path>'` in single quotes was matched, so the same filter
    // written any other way pnpm accepts passed.
    const root = workspace({ "packages/cli": ok("@rebasepro/cli") });
    for (const filter of [
        "--filter \"./packages/*\"",
        "--filter ./packages/cli",
        "--filter=./packages/cli",
        "--filter='./packages/cli'",
        "--filter  './rebase-agent-skills'"
    ]) {
        const found = messages(root, `
        run: pnpm ${filter} -r publish
        run: node tooling/scripts/publishable-packages.mjs --set-version "$V"
    `);
        assert.deepEqual(found, [`${WORKFLOW} selects packages by path (1 filter(s)).`], filter);
    }
});

test("a hand-written loop is a finding whatever the variable is called", () => {
    // publish.yml looped on `pkg_dir`; the workspace-protocol validator looped
    // on `pkg_json`. Matching only the first name would let the second through,
    // which is how one hand-written list survived the fix for the other.
    const root = workspace({ "packages/cli": ok("@rebasepro/cli") });
    for (const variable of ["pkg_dir", "pkg_json", "p"]) {
        const found = messages(root, `
        run: |
          for ${variable} in packages/*/package.json tooling/rebase-agent-skills/package.json; do :; done
          node tooling/scripts/publishable-packages.mjs --dirs
    `);
        assert.deepEqual(found, [`${WORKFLOW} iterates a hand-written list of packages.`],
            `loop variable ${variable}`);
    }
});

test("a loop over the derivation is not a finding", () => {
    const root = workspace({ "packages/cli": ok("@rebasepro/cli") });
    assert.deepEqual(messages(root, `
        run: for pkg_dir in $(node tooling/scripts/publishable-packages.mjs --dirs); do :; done
    `), []);
});

test("a loop over something that is not packages is left alone", () => {
    // The check must not fire on every `for` in a release script.
    const root = workspace({ "packages/cli": ok("@rebasepro/cli") });
    assert.deepEqual(messages(root, `
        run: |
          for tag in latest canary; do :; done
          node tooling/scripts/publishable-packages.mjs --dirs
    `), []);
});

test("a workflow that never derives the set at all is a finding", () => {
    const root = workspace({ "packages/cli": ok("@rebasepro/cli") });
    const found = messages(root, "        run: pnpm -r publish\n");
    assert.deepEqual(found, [`${WORKFLOW} never consults publishable-packages.mjs.`]);
});

test("release.sh is held to the same rule as the workflow", () => {
    // It carried the identical two filters, under a comment asking them to
    // "MUST match" the workflow's — so checking only the workflow would have
    // left half the release still enumerating itself by hand.
    const root = workspace({ "packages/cli": ok("@rebasepro/cli") });
    const found = checkPublishableSet({
        root,
        sources: { "tooling/scripts/release.sh": "pnpm --filter './packages/*' -r publish\n" }
    });
    assert.equal(found.length, 2, "one for the path filter, one for never deriving");
    assert.ok(found.every(f => f.message.startsWith("tooling/scripts/release.sh")),
        `both findings name release.sh, got: ${found.map(f => f.message).join(" | ")}`);
});

/**
 * The version derivation.
 *
 * `release.sh` was fixed to walk back from HEAD; the two `publish.yml` steps
 * kept scanning the tag namespace, where 436 pre-restart `v3.*` tags outrank
 * every current release. One `git push --tags` and the next stable release
 * would have computed 3.4.0 and published it.
 */
test("a version read out of the tag namespace is a finding", () => {
    const root = workspace({ "packages/cli": ok("@rebasepro/cli") });
    const found = messages(root, GOOD_WORKFLOW.replace(
        DERIVATION,
        "git tag -l 'v[0-9]*.[0-9]*.[0-9]*' --sort=-v:refname | head -n1"
    ));
    assert.deepEqual(found, ["1 release step(s) read a version out of the tag namespace."]);
});

test("a tag-namespace scan is a finding however the assignment is written", () => {
    // Only a bare `VAR=$(git tag …)` at the start of a line was read, so a quoted
    // substitution or an `export`/`local` in front of it was not a derivation at
    // all — neither checked for the namespace scan nor compared with the others.
    const root = workspace({ "packages/cli": ok("@rebasepro/cli") });
    const scan = "git tag -l 'v[0-9]*.[0-9]*.[0-9]*' --sort=-v:refname | head -n1";
    for (const assignment of [
        `LATEST_TAG="$(${scan})"`,
        `export LATEST_TAG=$(${scan})`,
        `local LATEST_TAG="$(${scan})"`,
        `readonly LATEST_TAG=$( ${scan} )`
    ]) {
        const found = messages(root, GOOD_WORKFLOW.replace(`LATEST_TAG=$(${DERIVATION})`, assignment));
        assert.deepEqual(found, ["1 release step(s) read a version out of the tag namespace."], assignment);
    }
});

test("a quoted derivation is still the derivation", () => {
    const root = workspace({ "packages/cli": ok("@rebasepro/cli") });
    assert.deepEqual(messages(root, GOOD_WORKFLOW.replace(`LATEST_TAG=$(${DERIVATION})`, `export LATEST_TAG="$(${DERIVATION})"`)), []);
});

test("two release files deriving the version differently is a finding", () => {
    // The state the repository was actually in: one file walking the history,
    // the other scanning the namespace, both green.
    const root = workspace({ "packages/cli": ok("@rebasepro/cli") });
    const found = checkPublishableSet({
        root,
        sources: {
            "tooling/scripts/release.sh":
                "node tooling/scripts/publishable-packages.mjs --dirs\n"
                + "LATEST_TAG=$(git describe --tags --abbrev=0 --match 'v[0-9]*')\n"
        }
    });
    assert.deepEqual(found.map(f => f.message),
        ["2 different version derivations across the release files."]);
});

test("the same expression in several files passes", () => {
    const root = workspace({ "packages/cli": ok("@rebasepro/cli") });
    assert.deepEqual(checkPublishableSet({
        root,
        sources: {
            "tooling/scripts/release.sh":
                "node tooling/scripts/publishable-packages.mjs --dirs\n"
                + `LATEST_TAG=$(${DERIVATION})\n`
        }
    }), []);
});

test("a publishable @rebasepro package outside the workspace is a finding", () => {
    // The next version of this bug: a package added where no glob reaches it.
    const root = workspace({ "packages/cli": ok("@rebasepro/cli") });
    fs.mkdirSync(path.join(root, "tools/newthing"), { recursive: true });
    fs.writeFileSync(path.join(root, "tools/newthing/package.json"),
        JSON.stringify(ok("@rebasepro/newthing")));

    const found = checkPublishableSet({ root });
    assert.equal(found.length, 1);
    assert.match(found[0].message, /not workspace members/);
    assert.match(found[0].detail, /@rebasepro\/newthing/);
});

test("node_modules, dist and scaffold templates are not strays", () => {
    const root = workspace({ "packages/cli": ok("@rebasepro/cli") });
    for (const dir of ["node_modules/@rebasepro/x", "packages/cli/dist", "packages/cli/templates/template"]) {
        fs.mkdirSync(path.join(root, dir), { recursive: true });
        fs.writeFileSync(path.join(root, dir, "package.json"), JSON.stringify(ok("@rebasepro/whatever")));
    }
    assert.deepEqual(checkPublishableSet({ root }), []);
});

test("a new package with no `files` is a finding", () => {
    const root = workspace({
        "packages/cli": ok("@rebasepro/cli"),
        "tooling/thing": { name: "@rebasepro/agent-skills", version: "1.0.0" }
    });
    const found = messages(root);
    assert.deepEqual(found, ["@rebasepro/agent-skills declares no `files`"]);
});

test("a stale repository.directory is a finding", () => {
    // The same move left this pointing at a directory that no longer existed.
    const root = workspace({
        "tooling/thing": ok("@rebasepro/agent-skills", "1.0.0", {
            repository: { type: "git", url: "…", directory: "rebase-agent-skills" }
        })
    });
    const found = messages(root);
    assert.deepEqual(found, ['@rebasepro/agent-skills declares repository.directory "rebase-agent-skills"']);
});

test("a correct repository.directory passes", () => {
    const root = workspace({
        "tooling/thing": ok("@rebasepro/agent-skills", "1.0.0", {
            repository: { type: "git", url: "…", directory: "tooling/thing" }
        })
    });
    assert.deepEqual(checkPublishableSet({ root }), []);
});

test("an empty derivation throws rather than reporting clean", () => {
    // A derivation that finds nothing must never read as "nothing is wrong" —
    // that is the failure mode this whole file exists to remove.
    const root = workspace({});
    assert.throws(() => checkPublishableSet({ root }), /empty publishable set/);
});

/* ── The MCP Registry manifest ────────────────────────────────────── */

/**
 * A package that publishes to the MCP Registry: a `server.json` beside the
 * manifest, and the `mcpName` in package.json that proves ownership of the
 * name it claims.
 *
 * The registry reads that field out of the *published npm tarball*, which is
 * why every disagreement below is a release-time failure rather than a build
 * one — by the time the registry looks, npm has already been written.
 */
function withRegistry(root, dir, { name, version, mcpName, ...overrides } = {}) {
    const file = path.join(root, dir, "package.json");
    const manifest = JSON.parse(fs.readFileSync(file, "utf8"));
    if (mcpName !== null) {
        manifest.mcpName = mcpName ?? "io.github.rebasepro/rebase";
        fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
    }
    fs.writeFileSync(path.join(root, dir, "server.json"), `${JSON.stringify({
        $schema: "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json",
        name: name ?? "io.github.rebasepro/rebase",
        description: "Tools for a Corabase backend project.",
        version: version ?? manifest.version,
        packages: [{
            registryType: "npm",
            identifier: manifest.name,
            version: version ?? manifest.version,
            transport: { type: "stdio" }
        }],
        ...overrides
    }, null, 2)}\n`);
    return root;
}

test("a server.json that agrees with its package is clean", () => {
    const root = workspace({ "packages/mcp": ok("@rebasepro/mcp", "1.0.0") });
    withRegistry(root, "packages/mcp");
    assert.deepEqual(checkPublishableSet({ root }), []);
});

test("mcpName with no server.json is a name nothing publishes", () => {
    // The state `@rebasepro/mcp` shipped in for its whole life: the field was
    // on npm, and no manifest ever claimed the name it reserved.
    const root = workspace({
        "packages/mcp": ok("@rebasepro/mcp", "1.0.0", { mcpName: "io.github.rebasepro/rebase" })
    });
    assert.deepEqual(messages(root),
        ['@rebasepro/mcp declares mcpName "io.github.rebasepro/rebase" but has no server.json']);
});

test("a server.json with no mcpName cannot prove ownership", () => {
    const root = workspace({ "packages/mcp": ok("@rebasepro/mcp", "1.0.0") });
    withRegistry(root, "packages/mcp", { mcpName: null });
    assert.deepEqual(messages(root), ["@rebasepro/mcp has a server.json but no mcpName in package.json"]);
});

test("mcpName and the manifest name must be the same string", () => {
    const root = workspace({ "packages/mcp": ok("@rebasepro/mcp", "1.0.0") });
    withRegistry(root, "packages/mcp", { name: "io.github.someone-else/rebase" });
    assert.deepEqual(messages(root), ["@rebasepro/mcp: mcpName and server.json name disagree"]);
});

test("a manifest left behind by the bump is a finding", () => {
    // The `agent-skills` shape, in the one place where being left behind fails
    // the release outright instead of going quiet: the registry refuses a
    // version that is not on npm.
    const root = workspace({ "packages/mcp": ok("@rebasepro/mcp", "1.0.0") });
    withRegistry(root, "packages/mcp", { version: "0.9.0" });
    assert.deepEqual(messages(root), [
        "packages/mcp/server.json is at 0.9.0, the package at 1.0.0",
        "packages/mcp/server.json points at @rebasepro/mcp@0.9.0, not 1.0.0"
    ]);
});

test("a manifest that points at some other package installs the wrong thing", () => {
    const root = workspace({ "packages/mcp": ok("@rebasepro/mcp", "1.0.0") });
    withRegistry(root, "packages/mcp");
    const file = path.join(root, "packages/mcp/server.json");
    const server = JSON.parse(fs.readFileSync(file, "utf8"));
    server.packages[0].identifier = "@rebasepro/cli";
    fs.writeFileSync(file, JSON.stringify(server, null, 2));
    assert.deepEqual(messages(root), ["packages/mcp/server.json lists no npm package for @rebasepro/mcp"]);
});

test("a description over the registry's limit is caught before the release", () => {
    const root = workspace({ "packages/mcp": ok("@rebasepro/mcp", "1.0.0") });
    withRegistry(root, "packages/mcp", { description: "x".repeat(101) });
    assert.deepEqual(messages(root),
        ["packages/mcp/server.json description is 101 characters, over the registry's 100"]);
});

test("a stale repository.subfolder is the same class as repository.directory", () => {
    const root = workspace({ "packages/mcp": ok("@rebasepro/mcp", "1.0.0") });
    withRegistry(root, "packages/mcp", {
        repository: { url: "https://github.com/rebasepro/rebase", source: "github", subfolder: "mcp" }
    });
    assert.deepEqual(messages(root), ['packages/mcp/server.json declares repository.subfolder "mcp"']);
});

test("setVersion moves the manifest, both copies of the number", () => {
    const root = workspace({ "packages/mcp": ok("@rebasepro/mcp", "1.0.0") });
    withRegistry(root, "packages/mcp");

    const changed = setVersion("1.1.0", root);
    assert.equal(changed[0].manifest, "server.json");

    const server = JSON.parse(fs.readFileSync(path.join(root, "packages/mcp/server.json"), "utf8"));
    assert.equal(server.version, "1.1.0");
    assert.equal(server.packages[0].version, "1.1.0", "the package entry is the copy that gets forgotten");
    assert.deepEqual(checkPublishableSet({ root }), []);
});

test("setVersion reaches a stale manifest whose package.json is already current", () => {
    // The early return that skips an unchanged package.json must not take the
    // file beside it with it — "this one is current" says nothing about that one.
    const root = workspace({ "packages/mcp": ok("@rebasepro/mcp", "1.0.0") });
    withRegistry(root, "packages/mcp", { version: "0.9.0" });

    const changed = setVersion("1.0.0", root);
    assert.deepEqual(changed.map(c => [c.name, c.manifest]), [["@rebasepro/mcp", "server.json"]]);
    assert.deepEqual(checkPublishableSet({ root }), []);
});

test("setVersion leaves an artifact on its own cadence alone", () => {
    const root = workspace({ "packages/mcp": ok("@rebasepro/mcp", "1.0.0") });
    withRegistry(root, "packages/mcp");
    const file = path.join(root, "packages/mcp/server.json");
    const server = JSON.parse(fs.readFileSync(file, "utf8"));
    server.packages.push({
        registryType: "oci", identifier: "ghcr.io/rebasepro/mcp", version: "3.2.1",
        transport: { type: "stdio" }
    });
    fs.writeFileSync(file, JSON.stringify(server, null, 2));

    setVersion("1.1.0", root);
    const after = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(after.packages[1].version, "3.2.1", "a version nobody built must not be asserted");
});
