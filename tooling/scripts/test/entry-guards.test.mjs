/**
 * Tests for `check-entry-guards.mjs`.
 *
 * The driver CLI's `import.meta.url === \`file://${argv1Real}\`` never held in a
 * project whose path had a space, so every `corabase db | schema | doctor`
 * command exited 0 having done nothing. The gate refuses that comparison and
 * its `endsWith` cousin, and lets through the two that compare like with like.
 *
 * Run: node --test tooling/scripts/test/entry-guards.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { entryGuardProblem, isScanned } from "../check-entry-guards.mjs";

test("a module URL compared with a plain path is refused", () => {
    for (const line of [
        "if (import.meta.url === `file://${argv1Real}`) {",
        "if (import.meta.url === `file://${process.argv[1]}`) {",
        "if (`file://${process.argv[1]}` === import.meta.url) main();",
        "if (import.meta.url.endsWith(process.argv[1])) {",
        "const isMain = import.meta.url == \"file://\" + process.argv[1];"
    ]) {
        assert.ok(entryGuardProblem(line), line);
    }
});

test("URL against URL, and path against path, pass", () => {
    for (const line of [
        "if (isProcessEntry(import.meta.url)) {",
        "if (import.meta.url === pathToFileURL(process.argv[1] ?? \"\").href) main();",
        "if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();",
        "if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {",
        "const here = path.dirname(fileURLToPath(import.meta.url));",
        "readdirSync(new URL(\"../public/\", import.meta.url)).filter((f) => f.endsWith(\".md\"))",
        " * `import.meta.url.endsWith(process.argv[1])`, which was false once bundled"
    ]) {
        assert.equal(entryGuardProblem(line), undefined, line);
    }
});

test("scripts are scanned; built output and declarations are not", () => {
    assert.ok(isScanned("packages/server-postgres/src/cli.ts"));
    assert.ok(isScanned("tooling/scripts/docs-verify/check-portable-imports.mjs"));
    assert.ok(!isScanned("packages/server-postgres/dist/cli.js"));
    assert.ok(!isScanned("packages/types/src/index.d.ts"));
    assert.ok(!isScanned("docs/gates.md"));
});
