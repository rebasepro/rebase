/**
 * `test/e2e/scaffold.sql` is a recording, and a recording goes stale silently.
 *
 * `scaffold-baseline.e2e.test.ts` asserts that a stock Corabase project reports
 * exactly three criticals — a product decision about the scaffold's
 * `defaultRls`. It asserts that against a pg_dump taken once, so editing a
 * template table changes the product and not the test: the
 * suite goes on passing and describes a scaffold nobody ships any more.
 *
 * This pins the recording to its source. It lives in the unit suite on
 * purpose: the e2e suite skips itself without Docker, and this failure has to
 * reach the person editing the template.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/** The tables a `cora init` scaffold actually ships (the blog preset, not `templates/presets/`). */
const TEMPLATE = path.join(__dirname, "../../cli/templates/template/backend/schema");

/**
 * Bump this ONLY together with a re-recorded `scaffold.sql` and a re-checked
 * `EXPECTED_BASELINE` — the header of that file has the recipe.
 */
// Moved 2026-09-07 for the extensionless-import change: the only edit to these
// files was `from "./authors.js"` → `from "./authors"`, verified as the entire
// diff. No collection, property or rule changed, so `scaffold.sql` and
// `EXPECTED_BASELINE` still describe this template and were not re-recorded.
// Moved 2026-10-14: index.ts now applies `defaultSecurityRules` to the
// `collections` array it exports, the step the directory loader already took.
// The rules each collection ends up with are unchanged —
// packages/server/test/collections-array-carries-index-defaults.test.ts holds
// them equal to the loader's — so `scaffold.sql` and `EXPECTED_BASELINE` still
// describe this template and were not re-recorded.
// Moved 2026-11-11, re-recorded: `posts` declares its own rules (published
// rows to everyone, every row to an editor), so its unfiltered-read critical is
// gone from EXPECTED_BASELINE. The recording also picks up what boot has
// provisioned since 0.17.3: `corabase.api_keys`, `corabase.metric_samples`, and the
// `cora_admin` roles and companion policies.
// Moved 2026-11-12, not re-recorded: the template's collections became
// `backend/schema` tables (defineTable / defineAuthTable, written by
// `cora migrate collections-to-tables` and hand-finished). The codemod's SQL
// check, run with the old config/collections beside the new backend/schema,
// found all 25 generated outputs byte-identical — DDL, policies, search,
// vector, triggers, views, the Drizzle schema and the boot plans — so the
// database boot provisions, and therefore `scaffold.sql` and
// `EXPECTED_BASELINE`, are unchanged.
// 2026-11-12, re-recorded with the hash unchanged: `scaffold.sql` was dumped
// again from a boot of this template's `backend/schema` tables. Every scaffold
// table, policy, function and grant is byte-identical to the 11-11 recording;
// boot now also provisions `rebase.cron_*` and `corabase.ui_preferences`, which
// moved the scaffold baseline's table count from 16 to 20 and no finding.
// Moved 2026-11-13, re-recorded: the template's columns are spelled the
// Drizzle way (`.generatedByDefaultAsIdentity()`, `col.timestamp({
// withTimezone: true })`, `col.text({ enum }).array()` — 45323f117c).
// `scaffold.sql` was dumped again from a boot of these tables on PostgreSQL
// 18.6 and is byte-identical to the 11-12 recording below its header (every
// table, policy, function, grant and role), so EXPECTED_BASELINE is unchanged.
// Moved 2026-11-22, re-recorded: users.ts matches `corabase.users` as auth
// creates it (a `text` key, 610bdcfb07), so the uid columns and the self-read
// policy follow; boot also provisions the zero-code catalog and the DDL event
// trigger. rls-check on the new recording reports EXPECTED_BASELINE exactly;
// the table count went from 20 to 25.
// Moved 2026-11-30, not re-recorded: the Corabase rename. The entire diff to
// these files is `from "@rebasepro/server/schema"` → `from "@corabase/server/schema"`
// and two comments naming the `cora` command instead of `rebase`. No table,
// column, relation or rule changed, so `scaffold.sql` and `EXPECTED_BASELINE`
// still describe this template.
// Moved 2026-12-01, re-recorded: the 0.40 cora rename. users.ts declares
// `schema: "cora"` (was "rebase") and its comment names `corabase.users`.
// `scaffold.sql` was dumped again from a boot of these tables: the schema and
// roles are `cora` / `cora_*`, and boot now also makes the `rebase`
// compatibility schema. rls-check reports EXPECTED_BASELINE exactly (only its
// sort order moved, `corabase.users` for `rebase.users`); the scan covers three
// schemas instead of two, with the table and policy counts unchanged.
// Moved 2026-12-02, re-recorded: the corabase table schema. users.ts declares
// `schema: "corabase"` (was "cora"). `scaffold.sql` was dumped again from a
// boot of these tables on PostgreSQL 18.7: the framework's tables are in
// `corabase`, the helpers stay in `cora` beside a `cora.schema_meta` view.
// rls-check reports EXPECTED_BASELINE exactly; the scan covers four schemas,
// with the table (25) and policy (70) counts unchanged.
const RECORDED = "98dfc346154ba5ae";

describe("the recorded scaffold fixture", () => {
    it("was recorded from the template the CLI still ships", () => {
        const files = readdirSync(TEMPLATE).filter((f) => f.endsWith(".ts")).sort();
        expect(files).toEqual(["authors.ts", "index.ts", "posts.ts", "tags.ts", "users.ts"]);

        const digest = createHash("sha256");
        for (const file of files) {
            digest.update(file);
            digest.update(readFileSync(path.join(TEMPLATE, file)));
        }

        expect(
            digest.digest("hex").slice(0, 16),
            "The scaffold template changed since test/e2e/scaffold.sql was recorded. " +
                "Re-record it (recipe in that file's header), re-check EXPECTED_BASELINE " +
                "in scaffold-baseline.e2e.test.ts, then update RECORDED here."
        ).toBe(RECORDED);
    });
});
