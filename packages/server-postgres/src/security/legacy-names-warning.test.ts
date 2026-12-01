import { describe, expect, it, jest, afterEach } from "@jest/globals";
import { logger } from "@corabase/server";
import type { SecurityRule } from "@corabase/types";

import { warnOnLegacyRlsFunctions, type TableRules } from "./rls-enforcement";

/**
 * The boot's word about rules that still name the pre-0.40 schema: which rule,
 * and what it still names through `rebase.`.
 *
 * Every unnamed rule used to print as "(unnamed rule)", and two of them on one
 * table collapsed into one line, so a table with several raw rules said nothing
 * about which to edit (seen rehearsing Dadaki on 0.40).
 */
function captureWarning(fn: () => void): string | null {
    const spy = jest.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
        fn();
        return spy.mock.calls.length > 0 ? String(spy.mock.calls[0][0]) : null;
    } finally {
        spy.mockRestore();
    }
}

const tableWith = (slug: string, ...rules: SecurityRule[]): TableRules => ({
    slug,
    rls: { posture: "rules", rules, defaultPolicies: true }
});

afterEach(() => { jest.restoreAllMocks(); });

describe("warnOnLegacyRlsFunctions", () => {
    it("names each unnamed rule by its operation and position, with what it still reaches through rebase.", () => {
        const warning = captureWarning(() => warnOnLegacyRlsFunctions([tableWith("team_members",
            { operation: "select", using: "user_id = rebase.uid()" },
            { operations: ["insert", "update"], using: "rebase.owns_team(team_id) OR rebase.is_team_manager(team_id)" },
            { name: "members_delete", operation: "delete", using: "rebase.owns_team(team_id)" }
        )]));
        expect(warning).toContain("team_members → rule 1 (select, unnamed): rebase.uid");
        expect(warning).toContain("team_members → rule 2 (insert/update, unnamed): rebase.owns_team, rebase.is_team_manager");
        expect(warning).toContain('team_members → "members_delete": rebase.owns_team');
        expect(warning).not.toContain("(unnamed rule)");
    });

    it("says nothing about rules that already say cora", () => {
        expect(captureWarning(() => warnOnLegacyRlsFunctions([tableWith("teams", { operation: "select", using: "cora.owns_team(id)" })]))).toBeNull();
    });
});
