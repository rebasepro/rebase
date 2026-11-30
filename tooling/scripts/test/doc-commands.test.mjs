/**
 * Tests for `docs-verify/check-doc-commands.mjs` and the CLI surface it reads
 * (`docs-verify/cli-commands.mjs`).
 *
 * The check accepted commands the CLI rejects, in four ways:
 *
 *   - Subcommands were every `case "x":` anywhere in a command's module, so an
 *     inner switch counted too: `corabase apps backend` (a `switch (app.type)`
 *     case) and `corabase cloud list` (a case of `cloud projects`) passed, and
 *     both exit 1.
 *   - `telemetry` dispatches subcommands and was not in the map at all.
 *   - A command whose spec declares no flags was "not flag-checked", and the
 *     `generate-sdk` spec lives in `cli.ts`, which was never read — so
 *     `corabase generate-sdk --ouput` passed.
 *   - A fence indented under a list item was never read as commands.
 *
 * Run: node --test tooling/scripts/test/
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkDocCommands } from "../docs-verify/check-doc-commands.mjs";
import { loadCliCommands, loadCliFlags } from "../docs-verify/cli-commands.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const CLI = `
const namespacedCommands = ["apps", "cloud", "telemetry", "generate-sdk", "dev"];
async function dispatch(command) {
    switch (command) {
        case "generate-sdk": {
            const { flags } = parseCommandArgs({
                spec: { "--output": String, "-o": "--output" },
                rawArgs: args
            });
            switch (flags["--output"]) {
                case "stdout":
                    break;
            }
            break;
        }
        case "apps":
            await apps(args);
            break;
    }
}
`;

const APPS = `
export async function apps(rawArgs) {
    const args = arg({ "--json": Boolean }, { argv: rawArgs });
    switch (subcommand) {
        case "list":
            return list();
        case "init":
            return init();
    }
}
function describe(app) {
    switch (app.type) {
        case "backend":
            return "a backend";
        case "static":
            return "a static site";
    }
}
`;

const CLOUD = `
export async function cloud(rawArgs) {
    switch (group) {
        case "projects":
        case "project":
            return projects(rawArgs);
        case "deploy":
            return deploy(rawArgs);
    }
}
async function projects(rawArgs) {
    switch (action) {
        case "list":
            return list();
        case "create":
            return create();
    }
}
`;

const TELEMETRY = `
export async function telemetry(rawArgs) {
    const { positionals } = parseCommandArgs({ spec: {}, rawArgs, command: "telemetry" });
    switch (subcommand) {
        case "status":
        case undefined:
            return status();
        case "enable":
            return enable();
    }
}
`;

const DEV = `
export async function dev(rawArgs) {
    const args = arg({ "--port": Number, "-P": "--port" }, { argv: rawArgs });
}
`;

function fixture(doc) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "doc-commands-"));
    const files = {
        "packages/cli/src/cli.ts": CLI,
        "packages/cli/src/commands/apps.ts": APPS,
        "packages/cli/src/commands/cloud/index.ts": CLOUD,
        "packages/cli/src/commands/telemetry.ts": TELEMETRY,
        "packages/cli/src/commands/dev.ts": DEV,
        "packages/mcp/package.json": JSON.stringify({ name: "@corabase/mcp", bin: { "rebase-mcp": "bin/rebase-mcp.js" } }),
        "tooling/rebase-agent-skills/guide.md": doc
    };
    for (const [file, contents] of Object.entries(files)) {
        fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
        fs.writeFileSync(path.join(root, file), contents);
    }
    return root;
}

const findingsFor = (doc) =>
    checkDocCommands(fixture(doc)).findings
        .filter(f => f.file === "tooling/rebase-agent-skills/guide.md")
        .map(f => `${f.line}: ${f.message.split(" — ")[0]}`);

test("commands the CLI dispatches pass", () => {
    assert.deepEqual(findingsFor(
        "```bash\n" +
        "corabase apps list --json\n" +
        "corabase cloud projects list\n" +
        "corabase cloud deploy\n" +
        "corabase telemetry enable\n" +
        "corabase generate-sdk -o ./sdk\n" +
        "corabase dev -P 3005\n" +
        "```\n"
    ), []);
});

test("a case of an inner switch is not a subcommand", () => {
    assert.deepEqual(findingsFor(
        "```bash\n" +
        "corabase apps backend\n" +
        "corabase cloud list\n" +
        "corabase cloud create my-app\n" +
        "```\n"
    ), [
        "2: `corabase apps backend` is not a subcommand of `apps`",
        "3: `corabase cloud list` is not a subcommand of `cloud`",
        "4: `corabase cloud create` is not a subcommand of `cloud`"
    ]);
});

test("telemetry's subcommands and flags are checked", () => {
    assert.deepEqual(findingsFor(
        "```bash\n" +
        "corabase telemetry frobnicate\n" +
        "corabase telemetry status --frobnicate\n" +
        "```\n"
    ), [
        "2: `corabase telemetry frobnicate` is not a subcommand of `telemetry`",
        "3: `corabase telemetry` does not accept `--frobnicate`"
    ]);
});

test("generate-sdk's flags are read from cli.ts", () => {
    assert.deepEqual(findingsFor("```bash\ncorabase generate-sdk --ouput ./sdk\n```\n"), [
        "2: `corabase generate-sdk` does not accept `--ouput`"
    ]);
});

test("a fence indented under a list item is read", () => {
    assert.deepEqual(findingsFor(
        "1. Start it:\n" +
        "\n" +
        "   ```bash\n" +
        "   corabase dev --bogus\n" +
        "   corabase nosuchcommand\n" +
        "   ```\n"
    ), [
        "4: `corabase dev` does not accept `--bogus`",
        "5: `corabase nosuchcommand` is not a CLI command"
    ]);
});

test("a binary name is refused unless the runner can only run the project's own copy", () => {
    // `rebase-mcp` is `@corabase/mcp`'s binary, and on npm the name belongs
    // to somebody else. `pnpm exec` never installs, and `npx --no` (or
    // `--no-install`) refuses to: both run the pinned devDependency or fail.
    const binary = "`rebase-mcp` is the *binary* name shipped by `@corabase/mcp`, not a package on npm";
    assert.deepEqual(findingsFor(
        "```bash\n" +
        "pnpm exec rebase-mcp\n" +
        "npx --no rebase-mcp\n" +
        "npx --no-install rebase-mcp\n" +
        "npx rebase-mcp\n" +
        "npx -y rebase-mcp\n" +
        "npm i rebase-mcp\n" +
        "pnpm add -D @corabase/mcp\n" +
        "```\n"
    ), [`5: ${binary}`, `6: ${binary}`, `7: ${binary}`]);
});

test("the real CLI's surface is read the same way", () => {
    const { top, sub } = loadCliCommands(ROOT);
    const flags = loadCliFlags(ROOT);
    assert.ok(top.has("telemetry"));
    assert.ok(sub.get("telemetry")?.has("enable"), "telemetry dispatches subcommands");
    assert.ok(!sub.get("apps")?.has("backend"), "`backend` is an app type, not a subcommand");
    assert.ok(!sub.get("cloud")?.has("list"), "`list` belongs to `cloud projects`, not `cloud`");
    assert.ok(sub.get("cloud")?.has("deploy"));
    assert.ok(flags.get("generate-sdk")?.has("--output"), "generate-sdk's spec is in cli.ts");
    assert.ok(flags.has("telemetry"), "a spec with no flags still says which flags are accepted: none");
    assert.ok(sub.get("schema")?.has("reconcile"), "schema.ts answers `reconcile` itself, before the driver");
    assert.ok(sub.get("schema")?.has("generate"), "the driver's schema subcommands are still read");
    assert.ok(flags.get("schema")?.has("--drop"), "`schema reconcile` parses its flags in schema-reconcile.ts");
});

test("a variable the fence fills with `read` is assigned", () => {
    // `cli/cloud.md` reads a secret with `read -rs STRIPE_KEY` so it never
    // reaches the command line, then pipes `$STRIPE_KEY` into `env set --stdin`.
    // Only `NAME=` counted as an assignment, so the page was told to define a
    // variable its own block had just defined.
    const undefinedVar = (name) => `\`$${name}\` is not defined by any shipped \`.env*\` or scaffold file, not assigned ` +
        "in this block, and not explained on this page";
    assert.deepEqual(findingsFor(
        "```bash\n" +
        "read -rs STRIPE_KEY   # paste the value\n" +
        "printf %s \"$STRIPE_KEY\" | corabase cloud deploy\n" +
        "read FIRST SECOND\n" +
        "echo \"$FIRST $SECOND\"\n" +
        "echo \"$NEVER_READ\"\n" +
        "```\n"
    ).map(f => f.replace(/ — .*/, "")).filter(f => f.includes("is not defined")), [`6: ${undefinedVar("NEVER_READ")}`.split(" — ")[0]]);
});
