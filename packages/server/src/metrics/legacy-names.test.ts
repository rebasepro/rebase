import { afterEach, describe, it, expect } from "@jest/globals";
import { MetricsRegistry } from "./index";

/**
 * The series are named `corabase_*` since the rename. A self-hosted scraper
 * whose dashboards still say `rebase_*` opts back in with
 * CORABASE_METRICS_LEGACY_NAMES=true, which repeats every family under the old
 * name rather than replacing it.
 */
describe("metric names across the rename to Corabase", () => {
    afterEach(() => {
        delete process.env.CORABASE_METRICS_LEGACY_NAMES;
    });

    it("names every series corabase_* and nothing rebase_* by default", () => {
        const text = new MetricsRegistry().render();
        expect(text).toContain("# TYPE corabase_uptime_seconds gauge");
        expect(text).not.toMatch(/^(# (HELP|TYPE) )?rebase_/m);
    });

    it("repeats every corabase_* family under its rebase_* name when asked, each family contiguous", () => {
        process.env.CORABASE_METRICS_LEGACY_NAMES = "true";
        const text = new MetricsRegistry().render();
        const lines = text.trim().split("\n");
        const modern = lines.filter((l) => /^(# (HELP|TYPE) )?corabase_/.test(l));
        const legacy = lines.filter((l) => /^(# (HELP|TYPE) )?rebase_/.test(l));
        expect(legacy).toEqual(modern.map((l) => l.replace(/^((?:# (?:HELP|TYPE) )?)corabase_/, "$1rebase_")));
        // The legacy copy is one block after the modern one, so no family is split.
        const firstLegacy = lines.findIndex((l) => /^(# (HELP|TYPE) )?rebase_/.test(l));
        expect(lines.slice(firstLegacy).every((l) => !/^(# (HELP|TYPE) )?corabase_/.test(l))).toBe(true);
    });
});
