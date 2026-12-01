import { describe, expect, it } from "@jest/globals";
import { aliasLegacyEnvironment, legacyEnvironmentConflicts } from "./legacy-env";

/**
 * `REBASE_*` → `CORABASE_*`, the copy that keeps a pre-rename deployment
 * working. Each test uses its own variable names: the copy remembers what it
 * filled, process-wide.
 */
describe("aliasLegacyEnvironment", () => {
    it("copies a REBASE_ variable to its CORABASE_ name when that is unset, and leaves a set one alone", () => {
        const env: Record<string, string | undefined> = { REBASE_T1_A: "old", REBASE_T1_B: "old", CORABASE_T1_B: "new" };
        expect(aliasLegacyEnvironment(env)).toEqual(["CORABASE_T1_A"]);
        expect(env).toMatchObject({ CORABASE_T1_A: "old", CORABASE_T1_B: "new" });
    });

    it("picks up a REBASE_ value the application set after import, when called again", () => {
        // medicalmotion: `process.env.REBASE_MIGRATE_ON_BOOT = "none"` in its
        // index.ts, after the import that ran the first copy.
        const env: Record<string, string | undefined> = {};
        aliasLegacyEnvironment(env);
        env.REBASE_T2_MIGRATE = "none";
        aliasLegacyEnvironment(env);
        expect(env.CORABASE_T2_MIGRATE).toBe("none");
    });

    it("refreshes a value it copied when the source changes, and removes it with the source", () => {
        const env: Record<string, string | undefined> = { REBASE_T3: "ensure" };
        aliasLegacyEnvironment(env);
        env.REBASE_T3 = "none";
        aliasLegacyEnvironment(env);
        expect(env.CORABASE_T3).toBe("none");
        delete env.REBASE_T3;
        aliasLegacyEnvironment(env);
        expect(env.CORABASE_T3).toBeUndefined();
    });

    it("never overwrites a CORABASE_ value the deployment set, and reports the disagreement by name only", () => {
        const env: Record<string, string | undefined> = { CORABASE_T4: "ensure", REBASE_T4: "none", REBASE_T4_SAME: "x", CORABASE_T4_SAME: "x" };
        aliasLegacyEnvironment(env);
        expect(env.CORABASE_T4).toBe("ensure");
        expect(legacyEnvironmentConflicts(env)).toEqual([{ legacy: "REBASE_T4", current: "CORABASE_T4" }]);
    });
});
