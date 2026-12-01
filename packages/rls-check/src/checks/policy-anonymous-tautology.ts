import type { Check, DbPolicy, DbRelation, DbSnapshot, Finding, Severity } from "../types";
import { SEVERITIES } from "../types";

import {
    callerIdCall,
    finding,
    isCorabaseManagedPolicy,
    listAnd,
    managedPolicyFix,
    ownerColumnOf,
    policyReachedBy,
    qi,
    qrel,
    relationAt
} from "./util";

const ID = "policy-anonymous-tautology";

/**
 * `auth.uid() IS NOT NULL` and its relatives.
 *
 * What this expression *means* depends entirely on the stack in front of the
 * database, and getting that wrong would fire a critical finding on essentially
 * every Supabase project in existence:
 *
 *   - Supabase: `auth.uid()` reads a JWT claim and returns NULL for an anonymous
 *     caller, so the expression is a legitimate "signed in" test. Its only real
 *     failing is that it does not scope rows to their owner — worth `low`, worded
 *     as a design observation rather than a vulnerability. That is a fact about
 *     `auth.uid()`, not about Supabase: an anonymous caller there still carries
 *     the anon key's JWT, so `auth.role()` and `auth.jwt()` are non-null for it,
 *     and the same shape built on them is a bypass — see {@link CallerCall}.
 *   - Corabase / PostgREST-style stacks that coerce a missing id to a sentinel
 *     (`'anonymous'`, `''`): the expression is true for signed-out callers, so it
 *     is a straight authentication bypass. This exact policy shipped in this
 *     project and granted anonymous access for weeks.
 *   - Anything else: it comes down to whether the stack coerces, which the
 *     database cannot tell us. `medium`, and say so out loud.
 *
 * A guard that excludes the sentinel is the corrected form and clears the policy.
 * A guard that excludes *something else* is the interesting case — see
 * {@link matchTautology}.
 */
export const policyAnonymousTautology: Check = {
    id: ID,
    title: "Policy only checks that a caller id exists",
    description:
        "A policy whose expression is `auth.uid() IS NOT NULL`-shaped: it separates signed-in " +
        "from signed-out callers but scopes no rows.",

    run(snapshot: DbSnapshot): Finding[] {
        const uidCall = callerIdCall(snapshot);
        const findings: Finding[] = [];

        for (const policy of snapshot.policies) {
            if (!snapshot.schemas.includes(policy.schema)) continue;
            if (!policy.permissive) continue;

            const exposed = policyReachedBy(snapshot, policy);
            if (exposed.length === 0) continue;

            const clauses: string[] = [];
            const usingMatch = matchTautology(policy.using);
            const checkMatch = matchTautology(policy.withCheck);
            if (usingMatch) clauses.push("USING");
            if (checkMatch) clauses.push("WITH CHECK");
            if (clauses.length === 0) continue;

            // The worse of the two clauses decides: a WITH CHECK on `auth.jwt()`
            // is not made safe by a USING on `auth.uid()`.
            const matched = worstMatch(snapshot.platform, usingMatch, checkMatch);
            const { severity: baseSeverity, meaning, impactSuffix } = platformReading(snapshot.platform, matched);
            const shape = matched.shape;
            const decoys = [
                ...new Set([...(usingMatch?.decoyGuards ?? []), ...(checkMatch?.decoyGuards ?? [])])
            ];
            const severity = forCommand(baseSeverity, policy.command);
            const written = decoys.map((d) => `\`${shape} <> '${d}'\``);

            findings.push(
                finding({
                    id: ID,
                    severity,
                    confidence: "heuristic",
                    title:
                        decoys.length > 0
                            ? `Policy "${policy.name}" on ${policy.schema}.${policy.table} excludes ` +
                              `${listAnd(decoys.map((d) => `'${d}'`))}, which is not the anonymous sentinel`
                            : `Policy "${policy.name}" on ${policy.schema}.${policy.table} only checks ` +
                              `that ${shape} is not null`,
                    target: { schema: policy.schema, table: policy.table, policy: policy.name },
                    detail:
                        (decoys.length > 0
                            ? `The ${listAnd(clauses)} expression of this ${policy.command} policy reads as ` +
                              `"signed in": it tests that ${shape} is non-null and excludes ` +
                              `${listAnd(written)}. But ` +
                              (matched.call.sentinels.length > 0
                                  ? `the ${matched.call.noun} a signed-out caller actually arrives with is ` +
                                    `${listAnd(matched.call.sentinels.map(describeSentinel))}, and neither is ` +
                                    `${listAnd(decoys.map((d) => `'${d}'`))}`
                                  : `no literal stands for a signed-out caller in ${shape}`) +
                              ` — so the guard excludes nobody and the null test stands on its own. `
                            : `The ${listAnd(clauses)} expression of this ${policy.command} policy tests only ` +
                              `that ${shape} is non-null. `) +
                        `It does not compare anything to a column, so every row of the table satisfies it ` +
                        `equally — the policy distinguishes signed-in from signed-out callers and nothing ` +
                        `else. ${meaning}` +
                        (policy.command === "ALL" || policy.command === "UPDATE" || policy.command === "DELETE"
                            ? ` This policy governs ${policy.command === "ALL" ? "every command, writes included" : policy.command}, ` +
                              `so the same expression decides who may change rows, not only who may read them.`
                            : ""),
                    impact:
                        `Any caller for whom ${shape} is non-null can reach every row this policy covers, ` +
                        `including rows belonging to other users or tenants. ${impactSuffix}` +
                        (decoys.length > 0
                            ? ` A policy in this shape reads as safe on review, which is why it survives: the ` +
                              `guard is present, spelled plausibly, and matches nothing.`
                            : ""),
                    fix: isCorabaseManagedPolicy(snapshot, policy)
                        ? managedPolicyFix(
                            policy,
                            "scope the rule to the row's owner (an `ownerField`) rather than to the existence " +
                            "of an id — `access: \"authenticated\"` compiled to exactly this shape before 1.0, " +
                            "so a database pushed then still carries it"
                        )
                        : scopeToOwnerFix(policy, relationAt(snapshot, policy.schema, policy.table), uidCall) +
                        `-- If the intent really is "any signed-in user", exclude every id your stack has\n` +
                        `-- ever used for "nobody" — one literal is not enough:\n` +
                        // `::text`: Supabase's `auth.uid()` is a uuid, and `uuid <> text` does
                        // not compare — the line failed when uncommented.
                        `--     USING (${uidCall} IS NOT NULL AND ${uidCall}::text <> ALL (ARRAY['anonymous', 'anon']));`
                })
            );
        }

        return findings;
    }
};

/**
 * Writes are worse than reads.
 *
 * The platform decides whether this expression is a bypass at all; the command
 * decides what it costs when it is. A `FOR ALL` policy in this shape governed
 * `UPDATE` and `DELETE` on a live users table — an anonymous PATCH setting
 * `roles: ["admin"]` was reachable through it — while the same predicate under
 * `FOR SELECT` would only have leaked. One step, not two: the platform reading
 * is still the dominant term.
 */
function forCommand(base: Severity, command: DbPolicy["command"]): Severity {
    if (command !== "ALL" && command !== "UPDATE" && command !== "DELETE") return base;
    return SEVERITIES[Math.min(SEVERITIES.indexOf(base) + 1, SEVERITIES.length - 1)];
}

const describeSentinel = (s: string) => (s === "" ? "the empty string" : `'${s}'`);

interface Reading {
    severity: Severity;
    meaning: string;
    impactSuffix: string;
}

/** Of the USING and WITH CHECK clauses that matched, the one whose reading is worse. */
function worstMatch(
    platform: DbSnapshot["platform"],
    using: TautologyMatch | null,
    check: TautologyMatch | null
): TautologyMatch {
    if (!using) return check!;
    if (!check) return using;
    const rank = (m: TautologyMatch) => SEVERITIES.indexOf(platformReading(platform, m).severity);
    return rank(check) > rank(using) ? check : using;
}

/**
 * What the expression means on this platform, for the call it is built on.
 *
 * The platform alone does not decide it. On Supabase `auth.uid()` is NULL for a
 * signed-out request, so a null test on it is a working "signed in" check — but
 * a signed-out request there still carries a JWT, the project's public anon
 * key, so `auth.role()` is `'anon'` and `auth.jwt()` is that key's claims. A
 * null test on either is true for everyone. This used to be read per platform
 * only, which graded `USING (auth.jwt() IS NOT NULL)` low and told the reader
 * that anonymous callers were correctly excluded.
 */
function platformReading(platform: DbSnapshot["platform"], match: TautologyMatch): Reading {
    const { shape, call } = match;
    switch (platform) {
        case "supabase":
            if (call.onSupabase === "null") {
                return {
                    severity: "low",
                    meaning:
                        `On Supabase, \`${shape}\` returns NULL for an anonymous request, so this is a ` +
                        `working authenticated-only check rather than a bypass. It is listed because it ` +
                        `only distinguishes signed-in from signed-out; it does not scope rows to their owner.`,
                    impactSuffix:
                        `Anonymous callers are correctly excluded on Supabase, so this is a data-scoping ` +
                        `gap between signed-in users, not an anonymous-access hole.`
                };
            }
            if (call.onSupabase === "present") {
                return {
                    severity: "critical",
                    meaning:
                        `On Supabase a signed-out request still carries a JWT — the project's anon key, which ` +
                        `ships in every client — and for it \`${shape}\` is ${call.signedOutValue}, not NULL. ` +
                        `So this expression is true for signed-out callers too: it authorises everyone.`,
                    impactSuffix:
                        `That includes unauthenticated callers: the anon key is public, and a request ` +
                        `carrying nothing else satisfies the expression.`
                };
            }
            return unknownReading(shape);
        case "corabase":
        case "postgrest":
            return {
                severity: "critical",
                meaning:
                    `On this stack a request without a session is given a sentinel id (an 'anonymous' ` +
                    `string rather than NULL), so this expression is true for signed-out callers too — ` +
                    `it authorises everyone.`,
                impactSuffix:
                    `Because signed-out requests arrive with a sentinel id rather than NULL, this ` +
                    `includes unauthenticated callers.`
            };
        default:
            return unknownReading(shape);
    }
}

function unknownReading(shape: string): Reading {
    return {
        severity: "medium",
        meaning:
            `Whether this excludes anonymous callers depends on the layer in front of the ` +
            `database: if it leaves \`${shape}\` unset for signed-out requests the expression is ` +
            `false and this is merely loose; if it gives them a value — a sentinel id such as an ` +
            `empty string or 'anonymous', or the claims of a public anon key — the expression is ` +
            `true and this authorises everyone.`,
        impactSuffix:
            `Whether unauthenticated callers are included depends on whether your stack coerces ` +
            `a missing caller id to a sentinel value — check that before judging the severity.`
    };
}

/**
 * Both schema spellings, deliberately.
 *
 * This runs over policy bodies read back from a live database, and those outlive
 * the release that wrote them: Corabase moved its helpers from `auth` to `rebase`
 * at 1.0, so a database mid-migration holds both, and a Supabase database holds
 * `auth.*` for good. A security check that stops recognising a dangerous clause
 * because a schema was renamed is a check that silently turned itself off.
 */
const CALLER_ID_CALLS: { re: RegExp; label: (m: RegExpExecArray) => string; call: (m: RegExpExecArray) => CallerCall }[] = [
    { re: /(?:cora|rebase|auth)\.uid\s*\(\s*\)/g, label: (m) => m[0].replace(/\s+/g, ""), call: () => CALLER_ID },
    { re: /auth\.role\s*\(\s*\)/g, label: () => "auth.role()", call: () => CALLER_ROLE },
    { re: /(?:cora|rebase|auth)\.roles\s*\(\s*\)/g, label: (m) => m[0].replace(/\s+/g, ""), call: () => CALLER_ROLE_LIST },
    { re: /(?:cora|rebase|auth)\.jwt\s*\(\s*\)/g, label: (m) => m[0].replace(/\s+/g, ""), call: () => CALLER_CLAIMS },
    {
        re: /current_setting\s*\(\s*('[^']*')\s*(?:,\s*[a-z]+\s*)?\)/g,
        label: (m) => `current_setting(${m[1]})`,
        call: (m) => settingCall(m[1].slice(1, -1))
    }
];

/**
 * What a caller call hands a signed-out request, which is what decides whether
 * `<call> IS NOT NULL` keeps that request out.
 */
export interface CallerCall {
    /**
     * On Supabase, a signed-out request carries the project's anon key — a real
     * JWT with `role: "anon"` and no user in it. So:
     *
     *   - `null`: the call reads something that JWT does not carry (`auth.uid()`
     *     reads `sub`), and a null test on it does exclude signed-out callers;
     *   - `present`: the call reads something it does carry, and a null test on
     *     it excludes nobody;
     *   - `unknown`: Supabase does not set it, so whatever does decides.
     */
    onSupabase: "null" | "present" | "unknown";
    /** What the call returns for that request, in prose, when it is `present`. */
    signedOutValue?: string;
    /** What the call names — "id", "role" — for the sentence about its sentinels. */
    noun: string;
    /** Values a signed-out caller arrives with, so a guard excluding one is real. */
    sentinels: string[];
}

/**
 * The ids that a signed-out caller can actually arrive with, so excluding one of
 * them is a real guard.
 *
 * `'anonymous'` is Corabase's `ANONYMOUS_USER_ID`; the empty string is what a
 * PostgREST-shaped stack leaves an unset claim as. Deliberately **not** the whole
 * of Corabase's `ANONYMOUS_USER_IDS`: that list also carries `'anon'`, the id the
 * request path reported before the sentinel was unified, and a policy excluding
 * only `'anon'` does not exclude anyone on any server shipping today. Treating
 * `'anon'` as clearing is exactly the mistake this check now exists to catch.
 */
const CLEARING_SENTINELS = ["anonymous", ""];

const CALLER_ID: CallerCall = { onSupabase: "null", noun: "id", sentinels: CLEARING_SENTINELS };

/**
 * `auth.role()`, and the claim it reads. `'anon'` is a decoy for an *id* — no
 * signed-out caller arrives with that id — but it is precisely the *role* one
 * arrives as on Supabase (`web_anon` on a stock PostgREST), so excluding it is
 * the real guard here.
 */
const CALLER_ROLE: CallerCall = {
    onSupabase: "present",
    signedOutValue: "'anon'",
    noun: "role",
    sentinels: ["anon", "web_anon"]
};

/** Corabase's `roles()`, which coalesces an unset list to the empty string. */
const CALLER_ROLE_LIST: CallerCall = {
    onSupabase: "present",
    signedOutValue: "the empty string",
    noun: "role list",
    sentinels: CLEARING_SENTINELS
};

const CALLER_CLAIMS: CallerCall = {
    onSupabase: "present",
    signedOutValue: "the anon key's claims",
    noun: "claim set",
    sentinels: []
};

/** A setting nothing on Supabase defines: whatever sets it decides. */
const CALLER_SETTING: CallerCall = { onSupabase: "unknown", noun: "id", sentinels: CLEARING_SENTINELS };

/** The claims Supabase's anon key carries. Every other claim is unset for it. */
const ANON_KEY_CLAIMS = ["role", "iss", "ref", "iat", "exp"];

/**
 * `current_setting('…')` by the setting it reads. PostgREST publishes the JWT as
 * `request.jwt.claims`, and older releases also as one `request.jwt.claim.<name>`
 * per claim — so the claim name decides whether the anon key fills it.
 */
function settingCall(name: string): CallerCall {
    if (name === "request.jwt.claims") return CALLER_CLAIMS;
    const claim = /^request\.jwt\.claim\.(.+)$/.exec(name)?.[1];
    if (claim === undefined) return CALLER_SETTING;
    if (claim === "sub") return CALLER_ID;
    if (claim === "role") return CALLER_ROLE;
    if (ANON_KEY_CLAIMS.includes(claim)) {
        return {
            onSupabase: "present",
            signedOutValue: `the anon key's \`${claim}\` claim`,
            noun: "claim",
            sentinels: []
        };
    }
    return { onSupabase: "null", noun: "claim", sentinels: CLEARING_SENTINELS };
}

export interface TautologyMatch {
    /** How to name the caller-id expression in prose, e.g. `auth.uid()`. */
    shape: string;
    /** What that call hands a signed-out request. */
    call: CallerCall;
    /** Literals the policy excludes that exclude nobody. Empty for a bare null test. */
    decoyGuards: string[];
    /**
     * Whether the clause excludes an id a signed-out caller can actually arrive
     * with — the *corrected* form of this shape.
     *
     * This is the fork between two findings. `false` is
     * {@link policyAnonymousTautology}: the null test stands on its own, so
     * signed-out callers satisfy it. `true` is `policy-authenticated-tautology`:
     * signed-out callers really are excluded, and still no row is scoped, so
     * every registered account reads every row — the shape that left a
     * customer's `users` table readable by anyone who could sign up.
     *
     * Returning the distinction rather than treating the guarded form as a clean
     * bill of health is the whole point: the previous version answered `null`
     * here, which is why the policy that actually shipped passed silently.
     */
    guardsSentinel: boolean;
    /**
     * Whether the clause also keeps guests out — `NOT cora.is_anonymous()`,
     * the conjunct `policy.registered()` adds to `authenticated()`. It scopes
     * no rows, so it does not change which finding this is; only the sentence
     * that describes who is admitted.
     */
    excludesGuests: boolean;
}

/**
 * Recognise "the policy tests that a caller id exists, and nothing that narrows
 * which rows" — and report which no-op guards it wears while doing so.
 *
 * Two rules keep this honest.
 *
 * **Every conjunct has to be accounted for.** `auth.uid() IS NOT NULL AND user_id
 * = auth.uid()` contains the shape and is a perfectly scoped policy; a substring
 * match would flag it, and flagging correct Supabase policies is the fastest way
 * to get this tool deleted. So the expression is split on `AND`, each conjunct is
 * classified, and a single conjunct this function does not recognise means it
 * stays quiet. An `OR` anywhere means the same — the shape no longer describes
 * what the policy admits.
 *
 * **A guard only clears if it excludes an id somebody can actually arrive with.**
 * The version before this one bailed on the literal string `<> 'anonymous'`, which
 * meant `<> 'anon'` fell past the bail and then failed to match the bare-null-test
 * shape, so the function returned null and the check said nothing at all. That is
 * not a near miss: it is the precise predicate that left a production `users`
 * table — password hashes included — readable by the entire internet for three and
 * a half weeks, and this tool was run against that database and reported clean.
 * A guard naming the wrong literal is now the *loudest* case, not the silent one,
 * because it is the one that survives code review.
 */
export function callerIdOnlyClause(clause: string | null | undefined): TautologyMatch | null {
    if (!clause) return null;

    const flat = clause
        .toLowerCase()
        // Casts first: `'anonymous'::text`, `array[...]::text[]`.
        .replace(/::\s*[a-z0-9_]+(?:\s*\[\s*\])*/g, "")
        .replace(/\s+/g, " ")
        .trim();

    for (const { re, label, call: callFor } of CALLER_ID_CALLS) {
        const first = new RegExp(re.source).exec(flat);
        if (!first) continue;
        const call = callFor(first);

        const substituted = flat.replace(new RegExp(re.source, "g"), " callerid ");
        // `OR` changes what the policy admits; this shape no longer describes it.
        if (/\bor\b/.test(substituted)) return null;

        let sawNullTest = false;
        const decoys: string[] = [];
        let cleared = false;
        let excludesGuests = false;

        for (const raw of splitTopLevelAnd(substituted)) {
            const conjunct = canon(raw);
            if (conjunct === "") continue;

            if (conjunct === "callerid is not null") {
                sawNullTest = true;
                continue;
            }

            // Accounted for, and narrows nothing: whether the *caller* is a
            // guest says nothing about which rows they reach. It also keeps no
            // signed-out caller out — one arrives with `is_anonymous()` false —
            // so it is not a guard either.
            if (GUEST_EXCLUSION.test(conjunct)) {
                excludesGuests = true;
                continue;
            }

            const excluded = excludedLiterals(conjunct);
            if (!excluded) return null; // something we do not understand: stay quiet
            if (excluded.some((lit) => call.sentinels.includes(lit))) cleared = true;
            decoys.push(...excluded);
        }

        if (!sawNullTest) continue;
        return { shape: label(first), call, decoyGuards: [...new Set(decoys)], guardsSentinel: cleared, excludesGuests };
    }

    return null;
}

/**
 * The expressions that read the caller's *role*, for {@link signedInRoleOnlyClause}:
 * `auth.role()`, the `role` claim of `auth.jwt()` / `cora.jwt()`, and the
 * settings PostgREST publishes it in. After {@link callerIdOnlyClause}'s
 * flattening, so casts are gone and whitespace is single.
 */
const CALLER_ROLE_READS: { re: RegExp; label: string }[] = [
    { re: /auth\.role\s*\(\s*\)/g, label: "auth.role()" },
    { re: /(cora|rebase|auth)\.jwt\s*\(\s*\)\s*->>\s*'role'/g, label: "jwt() ->> 'role'" },
    {
        re: /current_setting\s*\(\s*'request\.jwt\.claims'\s*(?:,\s*[a-z]+\s*)?\)\s*->>\s*'role'/g,
        label: "current_setting('request.jwt.claims') ->> 'role'"
    },
    {
        re: /current_setting\s*\(\s*'request\.jwt\.claim\.role'\s*(?:,\s*[a-z]+\s*)?\)/g,
        label: "current_setting('request.jwt.claim.role')"
    }
];

/**
 * `auth.role() = 'authenticated'` — and nothing that narrows which rows.
 *
 * That is `TO authenticated USING (true)` written as an expression: every
 * signed-in caller passes it, for every row. The policy-level spelling was
 * graded critical by `policy-always-true` while this one gave no finding at
 * all, which is the gap a scanner must not have. The same two rules as
 * {@link callerIdOnlyClause}: every conjunct must be accounted for (the role
 * test, or the guest exclusion, which scopes nothing either), and any `OR`
 * means the shape no longer describes what the policy admits.
 *
 * Returns how to name the role read in prose, or `null`.
 */
export function signedInRoleOnlyClause(clause: string | null | undefined): { shape: string } | null {
    if (!clause) return null;

    const flat = clause
        .toLowerCase()
        .replace(/::\s*[a-z0-9_]+(?:\s*\[\s*\])*/g, "")
        .replace(/\s+/g, " ")
        .trim();

    for (const { re, label } of CALLER_ROLE_READS) {
        const first = new RegExp(re.source).exec(flat);
        if (!first) continue;
        const shape = label.startsWith("jwt()") ? `${first[1]}.${label}` : label;

        const substituted = flat.replace(new RegExp(re.source, "g"), " callerid ");
        if (/\bor\b/.test(substituted)) return null;

        let sawRoleTest = false;
        for (const raw of splitTopLevelAnd(substituted)) {
            const conjunct = canon(raw);
            if (conjunct === "") continue;
            if (conjunct === "callerid = 'authenticated'" || conjunct === "'authenticated' = callerid") {
                sawRoleTest = true;
                continue;
            }
            if (GUEST_EXCLUSION.test(conjunct)) continue;
            return null; // something we do not understand: stay quiet
        }

        if (sawRoleTest) return { shape };
    }

    return null;
}

/**
 * "The caller is not a guest" — `policy.registered()`'s conjunct, in the
 * spellings it reaches a policy in, after {@link canon}: the compiler's
 * `NOT (SELECT cora.is_anonymous())`, the stored
 * `(NOT ( SELECT cora.is_anonymous() AS is_anonymous))`, the unwrapped
 * `NOT cora.is_anonymous()`, and the comparisons a hand-written policy
 * uses. `auth.` as well as `rebase.`, for the reason {@link CALLER_ID_CALLS}
 * gives.
 */
const GUEST_EXCLUSION =
    /^(?:not \(? ?(?:cora|rebase|auth)\.is_anonymous\(\s*\) ?\)?|\(? ?(?:cora|rebase|auth)\.is_anonymous\(\s*\) ?\)? (?:= false|is false|is not true))$/;

/**
 * The subset of {@link callerIdOnlyClause} that *this* check reports: a bare
 * null test wearing no guard that excludes a real signed-out id.
 *
 * A clause that does exclude the sentinel is not clean, it is a different
 * finding with a different severity and a different fix, and
 * `policy-authenticated-tautology` reports it from the same parse.
 */
function matchTautology(clause: string | null | undefined): TautologyMatch | null {
    const matched = callerIdOnlyClause(clause);
    return matched && !matched.guardsSentinel ? matched : null;
}

/**
 * Split on `AND`, counting parens.
 *
 * A plain `.split(/\band\b/)` is what the first attempt used and it does not
 * survive contact with Postgres, which reads an expression back fully
 * parenthesised: `((uid() IS NOT NULL) AND (uid() <> 'anon'))` splits into two
 * fragments with unbalanced parens, neither of which matches anything, so the
 * check goes quiet on precisely the input it exists for. Depth is tracked, quoted
 * literals are skipped so an `and` inside a string is not a separator, and each
 * part is re-split so nested conjunctions flatten.
 */
function splitTopLevelAnd(expr: string): string[] {
    const s = peel(expr);
    const parts: string[] = [];
    let depth = 0;
    let inQuote = false;
    let start = 0;

    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch === "'") {
            inQuote = !inQuote;
            continue;
        }
        if (inQuote) continue;
        if (ch === "(") depth++;
        else if (ch === ")") depth--;
        else if (depth === 0 && s.startsWith("and", i) && isWord(s, i, 3)) {
            parts.push(s.slice(start, i));
            i += 2;
            start = i + 1;
        }
    }
    parts.push(s.slice(start));

    return parts.length === 1 ? parts : parts.flatMap(splitTopLevelAnd);
}

/** `and` as a whole word, not the tail of `brand` or the head of `android`. */
function isWord(s: string, at: number, length: number): boolean {
    const before = at === 0 ? "" : s[at - 1];
    const after = s[at + length] ?? "";
    return !/[a-z0-9_]/.test(before) && !/[a-z0-9_]/.test(after);
}

/** Remove balanced wrapping parens: `((x))` -> `x`, but `(a) and (b)` is left alone. */
function peel(fragment: string): string {
    let s = fragment.trim();
    while (s.startsWith("(") && s.endsWith(")") && balanced(s.slice(1, -1))) {
        s = s.slice(1, -1).trim();
    }
    return s;
}

/** Strip the noise Postgres adds when it rewrites an expression. */
function canon(fragment: string): string {
    let s = peel(
        fragment
            .replace(/\bselect\b/g, " ")
            // `( SELECT cora.uid() AS uid)` is how a wrapped call reads back.
            .replace(/\bas [a-z0-9_]+/g, " ")
            .replace(/\s+/g, " ")
    );

    let previous: string;
    do {
        previous = s;
        s = peel(s.replace(/\(\s*(callerid)\s*\)/g, "$1").trim());
    } while (s !== previous);

    return s.replace(/\s+/g, " ").trim();
}

function balanced(s: string): boolean {
    let depth = 0;
    for (const ch of s) {
        if (ch === "(") depth++;
        else if (ch === ")" && --depth < 0) return false;
    }
    return depth === 0;
}

/**
 * The literals a conjunct excludes the caller id from, or `null` if the conjunct
 * is not an exclusion at all.
 *
 * `null` is the conservative answer and the common one: `user_id = callerid`
 * lands here and silences the whole check, which is correct, because that
 * conjunct scopes rows.
 */
function excludedLiterals(conjunct: string): string[] | null {
    let m = /^callerid (?:<>|!=) '([^']*)'$/.exec(conjunct);
    if (m) return [m[1]];

    m = /^'([^']*)' (?:<>|!=) callerid$/.exec(conjunct);
    if (m) return [m[1]];

    // `ARRAY[` with no space is how Postgres stores it; `NOT IN (…)` reads
    // back as this. Requiring `array [` missed every stored list, Corabase's own
    // `authenticated()` included.
    m = /^callerid (?:<>|!=) all \( ?array ?\[(.*)\] ?\)$/.exec(conjunct);
    if (m) return literalList(m[1]);

    m = /^callerid not in \((.*)\)$/.exec(conjunct);
    if (m) return literalList(m[1]);

    return null;
}

/** `'a', 'b'` -> `["a", "b"]`; `null` if any element is not a plain literal. */
function literalList(inner: string): string[] | null {
    const out: string[] = [];
    for (const part of inner.split(",")) {
        const m = /^ ?'([^']*)' ?$/.exec(part);
        if (!m) return null;
        out.push(m[1]);
    }
    return out.length > 0 ? out : null;
}

/**
 * `ALTER POLICY … USING (<owner> = <uid>)`, by a column the table has. It named
 * `user_id` on every table, which a table without one refused when pasted; with
 * no owner-looking column the statement stays a comment with a blank to fill.
 */
function scopeToOwnerFix(policy: DbPolicy, rel: DbRelation | undefined, uidCall: string): string {
    const owner = ownerColumnOf(rel);
    const clause = policy.command === "INSERT" ? "WITH CHECK" : "USING";
    const statement =
        `ALTER POLICY ${qi(policy.name)} ON ${qrel(policy.schema, policy.table)}\n` +
        `    ${clause} (${owner ? qi(owner) : "<owner_column>"} = ${uidCall});\n`;
    if (owner) return `-- Scope the policy to the row's owner rather than to the existence of an id:\n` + statement;
    return `-- Scope the policy to the row's owner rather than to the existence of an id,\n` +
        `-- naming the column that holds it:\n` +
        statement.split("\n").map((line) => (line ? `-- ${line}` : line)).join("\n");
}
