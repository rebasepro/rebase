/**
 * `pnpm dlx <package>` runs a published package with no install, and it is how
 * a new project starts (`pnpm dlx @corabase/cli init`). With one binary pnpm
 * runs it; with several it runs the one named after the package (`cli` for
 * `@corabase/cli`) and otherwise refuses with ERR_PNPM_DLX_MULTIPLE_BINS.
 *
 * 0.39.0 shipped `@corabase/cli` with `cora`, `corabase` and `rebase` and
 * `@corabase/mcp` with `corabase-mcp` and `rebase-mcp`, and the quickstart's
 * first command failed for everyone. Aliases are fine; a package with more than
 * one binary also has to carry the one pnpm looks for.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";

import { ROOT, publishablePackages } from "../publishable-packages.mjs";

test("every published package with several binaries has the one `pnpm dlx` runs", () => {
    const ambiguous = [];
    let checked = 0;
    for (const { name, dir } of publishablePackages()) {
        const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, dir, "package.json"), "utf8"));
        if (!manifest.bin || typeof manifest.bin === "string") continue;
        const bins = Object.keys(manifest.bin);
        checked++;
        const unscoped = name.split("/").pop();
        if (bins.length > 1 && !bins.includes(unscoped)) ambiguous.push(`${name}: ${bins.join(", ")} (add "${unscoped}")`);
    }
    assert.ok(checked >= 2, "read no package with a bin map — the check is checking nothing");
    assert.deepEqual(ambiguous, []);
});
