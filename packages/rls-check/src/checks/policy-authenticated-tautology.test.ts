import { describe, expect, it } from "vitest";

import { policy, reachable, snapshot, table } from "../../test/fixtures/snapshot";
import type { DbSnapshot } from "../types";
import { policyAuthenticatedTautology as authenticated } from "./policy-authenticated-tautology";
import { policyAnonymousTautology as anonymous } from "./policy-anonymous-tautology";
import { policyAlwaysTrue as alwaysTrue } from "./policy-always-true";

// These tests are about the policy's shape; `reachable` grants every table to
// the exposed roles, because a policy on a table nobody can reach is not reported.
const policyAuthenticatedTautology = { run: (s: DbSnapshot) => authenticated.run(reachable(s)) };
const policyAnonymousTautology = { run: (s: DbSnapshot) => anonymous.run(reachable(s)) };
const policyAlwaysTrue = { run: (s: DbSnapshot) => alwaysTrue.run(reachable(s)) };

const withPolicy = (using: string | null) =>
    snapshot({
        platform: "rebase",
        relations: [table("public", "users")],
        policies: [policy("public", "users", "users_read", { using, roles: ["authenticated"] })]
    });

/**
 * The corrected anonymous tautology, which corrects the wrong half.
 *
 * Adding `<> 'anonymous'` really does exclude signed-out callers, and the
 * scanner treated it as a clean bill of health. What it does not do is scope
 * rows — the policy still says "every registered account may read every row",
 * which is how a customer's `users` table became readable by anyone who could
 * sign up.
 */
describe("policy-authenticated-tautology", () => {
    it("flags the sentinel-guarded caller-id test", () => {
        const findings = policyAuthenticatedTautology.run(
            withPolicy("((auth.uid() IS NOT NULL) AND (auth.uid() <> 'anonymous'::text))")
        );

        expect(findings).toHaveLength(1);
        expect(findings[0].severity).toBe("high");
        expect(findings[0].impact).toContain("every row");
    });

    it("reads `auth.role() <> 'anon'` as the role guard it is", () => {
        // A signed-out Supabase request arrives as the role 'anon', so excluding
        // it does exclude signed-out callers — and leaves every account reading
        // every row, which is this finding.
        const findings = policyAuthenticatedTautology.run(
            snapshot({
                platform: "supabase",
                relations: [table("public", "users")],
                policies: [
                    policy("public", "users", "users_read", {
                        using: "((auth.role() IS NOT NULL) AND (auth.role() <> 'anon'::text))",
                        roles: ["authenticated"]
                    })
                ]
            })
        );

        expect(findings).toHaveLength(1);
        expect(findings[0].detail).toContain("auth.role()");
        expect(findings[0].detail).toContain("is not the anonymous");
    });

    /**
     * `policy.authenticated()` as Postgres stores it (read back from
     * `pg_policies`): the compiler's `NOT IN ('anonymous', 'anon')` comes back
     * as `<> ALL (ARRAY['anonymous'::text, …])`, with no space after `ARRAY`.
     * The parser wanted `array [`, so this check never fired on the most common
     * policy Corabase writes.
     */
    it("flags Corabase's own authenticated(), as the database stores it", () => {
        for (const using of [
            "((rebase.uid() IS NOT NULL) AND (rebase.uid() <> ALL (ARRAY['anonymous'::text, 'anon'::text])))",
            "((( SELECT rebase.uid() AS uid) IS NOT NULL) AND (( SELECT rebase.uid() AS uid) <> ALL (ARRAY['anonymous'::text, 'anon'::text])))"
        ]) {
            expect({ using, findings: policyAuthenticatedTautology.run(withPolicy(using)).length }).toEqual({ using, findings: 1 });
            expect({ using, findings: policyAnonymousTautology.run(withPolicy(using)).length }).toEqual({ using, findings: 0 });
        }
    });

    /**
     * `policy.registered()` is `authenticated()` plus "not a guest", and the
     * database stores the extra conjunct as `NOT ( SELECT rebase.is_anonymous()
     * …)`. The parser did not know it, so it stayed quiet on the whole clause —
     * both checks did — though every account that is not a guest reads every
     * row: exactly this finding, one notch narrower.
     */
    it("flags Corabase's own registered(), as the database stores it and as the compiler writes it", () => {
        for (const using of [
            "((( SELECT rebase.uid() AS uid) IS NOT NULL) AND (( SELECT rebase.uid() AS uid) <> ALL (ARRAY['anonymous'::text, 'anon'::text])) AND (NOT ( SELECT rebase.is_anonymous() AS is_anonymous)))",
            "((rebase.uid() IS NOT NULL) AND (rebase.uid() <> ALL (ARRAY['anonymous'::text, 'anon'::text])) AND (NOT rebase.is_anonymous()))",
            "(SELECT rebase.uid()) IS NOT NULL AND (SELECT rebase.uid()) NOT IN ('anonymous', 'anon') AND NOT (SELECT rebase.is_anonymous())",
            "((rebase.uid() IS NOT NULL) AND (rebase.uid() <> 'anonymous'::text) AND (rebase.is_anonymous() = false))"
        ]) {
            const findings = policyAuthenticatedTautology.run(withPolicy(using));
            expect({ using, findings: findings.length }).toEqual({ using, findings: 1 });
            expect(findings[0].detail).toContain("not a guest");
            expect({ using, findings: policyAnonymousTautology.run(withPolicy(using)).length }).toEqual({ using, findings: 0 });
        }
    });

    it("stays quiet when registered() is joined by a condition that scopes rows or names a role", () => {
        for (const using of [
            "((( SELECT rebase.uid() AS uid) IS NOT NULL) AND (( SELECT rebase.uid() AS uid) <> ALL (ARRAY['anonymous'::text, 'anon'::text])) AND (NOT ( SELECT rebase.is_anonymous() AS is_anonymous)) AND (owner_id = ( SELECT rebase.uid() AS uid)))",
            "( SELECT ((rebase.uid() IS NOT NULL) AND (rebase.uid() <> ALL (ARRAY['anonymous'::text, 'anon'::text])) AND (NOT rebase.is_anonymous()) AND (string_to_array(rebase.roles(), ','::text) && ARRAY['admin'::text])))",
            "((rebase.uid() IS NOT NULL) AND (rebase.uid() <> 'anonymous'::text) AND (NOT rebase.is_anonymous()) AND (org_id = (rebase.jwt() ->> 'org'::text)))"
        ]) {
            expect({ using, findings: policyAuthenticatedTautology.run(withPolicy(using)).length }).toEqual({ using, findings: 0 });
            expect({ using, findings: policyAnonymousTautology.run(withPolicy(using)).length }).toEqual({ using, findings: 0 });
        }
    });

    /**
     * A guest is a signed-in account, so `NOT rebase.is_anonymous()` does not
     * keep a signed-out caller out: one arrives with the uid `'anonymous'` and
     * `is_anonymous()` false. Without the sentinel guard the null test stands
     * on its own — the anonymous tautology, not this one.
     */
    it("leaves a guest exclusion without the sentinel guard to the anonymous check", () => {
        const unguarded = withPolicy("((rebase.uid() IS NOT NULL) AND (NOT rebase.is_anonymous()))");
        expect(policyAuthenticatedTautology.run(unguarded)).toEqual([]);
        expect(policyAnonymousTautology.run(unguarded)).toHaveLength(1);
    });

    it("stays quiet when the stored form also scopes rows or names a role", () => {
        for (const using of [
            "((rebase.uid() IS NOT NULL) AND (rebase.uid() <> ALL (ARRAY['anonymous'::text, 'anon'::text])) AND (owner_id = rebase.uid()))",
            "( SELECT ((rebase.uid() IS NOT NULL) AND (rebase.uid() <> ALL (ARRAY['anonymous'::text, 'anon'::text])) AND (string_to_array(rebase.roles(), ','::text) && ARRAY['admin'::text])))"
        ]) {
            expect({ using, findings: policyAuthenticatedTautology.run(withPolicy(using)).length }).toEqual({ using, findings: 0 });
            expect({ using, findings: policyAnonymousTautology.run(withPolicy(using)).length }).toEqual({ using, findings: 0 });
        }
    });

    it("recognises the reversed order", () => {
        expect(policyAuthenticatedTautology.run(
            withPolicy("(auth.uid() <> 'anonymous' AND auth.uid() IS NOT NULL)")
        )).toHaveLength(1);
    });

    /**
     * `'anon'` is a decoy, not a guard — which makes it the *worse* finding.
     *
     * This case asserted the opposite when it was written, on the reasonable
     * assumption that any `<>` against an anonymous-looking literal excludes
     * signed-out callers. It does not. `'anon'` is the id the request path
     * reported before the sentinel was unified, so on every server shipping
     * today a policy excluding only `'anon'` excludes nobody: the null test
     * stands on its own and signed-out callers read every row. That is the
     * anonymous tautology at `critical`, not the authenticated one at `high`.
     *
     * Reporting it here would understate a policy open to the internet as one
     * merely open to every account, so the clearing list stays narrow and this
     * check stays quiet.
     */
    it("treats 'anon' as a decoy and leaves it to the anonymous check", () => {
        const decoyGuarded = withPolicy("(auth.uid() IS NOT NULL AND auth.uid() <> 'anon')");

        expect(policyAuthenticatedTautology.run(decoyGuarded)).toEqual([]);

        const anonymous = policyAnonymousTautology.run(decoyGuarded);
        expect(anonymous).toHaveLength(1);
        expect(anonymous[0].severity).toBe("critical");
        expect(anonymous[0].title).toContain("'anon'");
    });

    it("recognises the empty-string sentinel", () => {
        expect(policyAuthenticatedTautology.run(
            withPolicy("((auth.uid() IS NOT NULL) AND (auth.uid() <> ''))")
        )).toHaveLength(1);
    });

    /** The whole point of the "entire expression" rule: a scoped policy is fine. */
    it("says nothing about a policy that scopes rows to their owner", () => {
        expect(policyAuthenticatedTautology.run(
            withPolicy("((auth.uid() IS NOT NULL) AND (auth.uid() <> 'anonymous') AND (user_id = auth.uid()))")
        )).toEqual([]);

        expect(policyAuthenticatedTautology.run(
            withPolicy("(user_id = auth.uid())")
        )).toEqual([]);
    });

    it("leaves the bare form to the anonymous check", () => {
        expect(policyAuthenticatedTautology.run(withPolicy("(auth.uid() IS NOT NULL)"))).toEqual([]);
    });

    /**
     * The two checks partition the space rather than overlapping: the guarded
     * form is one finding, the bare form is the other, and never both. Two
     * findings for one policy would make the fix ambiguous.
     */
    it("does not double-report with the anonymous check", () => {
        const guarded = withPolicy("(auth.uid() IS NOT NULL AND auth.uid() <> 'anonymous')");
        expect(policyAnonymousTautology.run(guarded)).toEqual([]);
        expect(policyAuthenticatedTautology.run(guarded)).toHaveLength(1);

        const bare = withPolicy("(auth.uid() IS NOT NULL)");
        expect(policyAnonymousTautology.run(bare)).toHaveLength(1);
        expect(policyAuthenticatedTautology.run(bare)).toEqual([]);
    });

    /**
     * `auth.role() = 'authenticated'` is `TO authenticated USING (true)` spelled
     * as an expression: it lets in every signed-in caller and scopes no row.
     * The scanner graded the second critical and said nothing about the first.
     */
    describe("a role test that only says \"signed in\"", () => {
        const supabase = (using: string | null, command: "SELECT" | "UPDATE" | "ALL" = "SELECT", withCheck: string | null = null) =>
            snapshot({
                platform: "supabase",
                relations: [table("public", "users")],
                policies: [policy("public", "users", "users_read", { using, withCheck, command, roles: ["public"] })]
            });

        it("reports each spelling, either way round, at the severity USING (true) gets", () => {
            const equivalent = policyAlwaysTrue.run(
                snapshot({
                    platform: "supabase",
                    relations: [table("public", "users")],
                    policies: [policy("public", "users", "users_read", { using: "true", roles: ["authenticated"] })]
                })
            );
            expect(equivalent[0].severity).toBe("critical");

            for (const using of [
                "(auth.role() = 'authenticated'::text)",
                "('authenticated'::text = auth.role())",
                "(( SELECT auth.role() AS role) = 'authenticated'::text)",
                "((auth.jwt() ->> 'role'::text) = 'authenticated'::text)",
                "('authenticated'::text = (auth.jwt() ->> 'role'::text))",
                "(current_setting('request.jwt.claim.role'::text, true) = 'authenticated'::text)"
            ]) {
                const findings = policyAuthenticatedTautology.run(supabase(using));
                expect({ using, ids: findings.map((f) => f.id) }).toEqual({ using, ids: ["policy-authenticated-tautology"] });
                expect({ using, severity: findings[0].severity }).toEqual({ using, severity: "critical" });
                expect(findings[0].detail).toContain("'authenticated'");
                expect({ using, anonymous: policyAnonymousTautology.run(supabase(using)).length }).toEqual({ using, anonymous: 0 });
            }
        });

        it("says nothing once the clause also scopes rows", () => {
            for (const using of [
                "((auth.role() = 'authenticated'::text) AND (user_id = auth.uid()))",
                "(auth.role() = 'authenticated' AND user_id = auth.uid())",
                "((auth.role() = 'authenticated'::text) OR (is_public = true))",
                "(auth.role() = 'service_role'::text)"
            ]) {
                expect({ using, findings: policyAuthenticatedTautology.run(supabase(using)).length }).toEqual({ using, findings: 0 });
            }
        });

        it("downgrades a check-only UPDATE the way policy-always-true does", () => {
            const findings = policyAuthenticatedTautology.run(
                supabase("(user_id = auth.uid())", "UPDATE", "(auth.role() = 'authenticated'::text)")
            );
            expect(findings).toHaveLength(1);
            expect(findings[0].severity).toBe("high");
        });
    });
});
