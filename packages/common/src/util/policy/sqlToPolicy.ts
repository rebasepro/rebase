import { ANONYMOUS_USER_ID, ANONYMOUS_USER_IDS, LiteralPolicyOperand, PolicyExpression, policy, rewriteLegacyRlsFunctions } from "@rebasepro/types";
import { toSnakeCase } from "@rebasepro/utils";

/**
 * A tiny, regex-based SQL "parser" for security rules.
 *
 * This is NOT a full SQL parser. It is designed to handle the subset of SQL
 * commonly used in `USING` and `WITH CHECK` clauses, enough to drive the
 * optimistic client-side UI decision.
 *
 * It handles:
 * - `field = 'literal'`
 * - `field != 'literal'`
 * - `field = current_setting('app.uid')` (or the legacy `app.user_id`)
 * - `A AND B`, `A OR B` — only where the keyword is at the top level
 * - `true`
 * - `IN (...)` (as optimistic true)
 *
 * For anything it doesn't understand, it returns a `raw` expression, which
 * the evaluator treats as "unknown" (and usually optimistic true).
 *
 * **This output also round-trips back into DDL** via `compilePolicyExpression` (the
 * schema/policy generators), so decomposing a clause the parser only partly
 * understands is not a cosmetic mistake — it emits invalid SQL. When in doubt,
 * prefer `raw`: it is reproduced verbatim.
 */
/** True when `keyword` starts at `i` as a standalone word. */
function isKeywordAt(upper: string, i: number, keyword: string): boolean {
    if (!upper.startsWith(keyword, i)) return false;
    const before = i === 0 ? " " : upper[i - 1];
    const after = upper[i + keyword.length] ?? " ";
    return /[\s()]/.test(before) && /[\s()]/.test(after);
}

/**
 * Split `sql` on a boolean keyword, but only where it sits at paren depth 0 and
 * outside a string literal. Returns null when it never does, so the caller
 * leaves the clause alone.
 *
 * This used to be `sql.split(/ AND /i)`, which tore subqueries in half: the
 * `AND` inside
 *   `EXISTS (SELECT 1 FROM organization_members m WHERE m.org = t.org AND m.user_id = rebase.uid())`
 * split the expression, and re-emitting the halves produced
 *   `(EXISTS (...) AND m.user_id = rebase.uid())`
 * where `m` is no longer in scope — SQL that Postgres rejects outright with
 * "missing FROM-clause entry for table". Returning null instead keeps such a
 * clause as a `raw` expression, which round-trips verbatim.
 */
function splitTopLevel(sql: string, keyword: "AND" | "OR"): string[] | null {
    const upper = sql.toUpperCase();
    const parts: string[] = [];
    let depth = 0;
    let inString = false;
    let start = 0;

    for (let i = 0; i < sql.length; i++) {
        const ch = sql[i];
        if (inString) {
            if (ch === "'") {
                if (sql[i + 1] === "'") i++; // '' escapes a quote inside a literal
                else inString = false;
            }
            continue;
        }
        if (ch === "'") { inString = true; continue; }
        if (ch === "(") { depth++; continue; }
        if (ch === ")") { depth--; continue; }
        if (depth === 0 && isKeywordAt(upper, i, keyword)) {
            parts.push(sql.slice(start, i));
            i += keyword.length - 1;
            start = i + 1;
        }
    }

    if (parts.length === 0) return null;
    parts.push(sql.slice(start));
    const trimmedParts = parts.map(p => p.trim()).filter(p => p.length > 0);
    return trimmedParts.length > 1 ? trimmedParts : null;
}

/** `SELECT` as the first word of `sql`. */
const STARTS_WITH_SELECT = /^select(?=[\s(])/i;

/**
 * Drop redundant wrapping parens (`(a AND b)` → `a AND b`), never `(a) AND (b)`
 * — and never the parens of a scalar subquery: `(SELECT x)` without them is not
 * an expression at all, and re-emitted bare it is a syntax error inside
 * `USING (…)`.
 */
function stripOuterParens(sql: string): string {
    let s = sql.trim();
    while (wrapsWhole(s) && !STARTS_WITH_SELECT.test(s.slice(1).trim())) {
        s = s.slice(1, -1).trim();
    }
    return s;
}

/** Whether `s` is one parenthesised group: `(a AND b)`, not `(a) AND (b)`. */
function wrapsWhole(s: string): boolean {
    if (!s.startsWith("(") || !s.endsWith(")")) return false;
    let depth = 0;
    let inString = false;
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (inString) {
            if (ch === "'") {
                if (s[i + 1] === "'") i++;
                else inString = false;
            }
            continue;
        }
        if (ch === "'") { inString = true; continue; }
        if (ch === "(") depth++;
        else if (ch === ")") {
            depth--;
            if (depth === 0 && i < s.length - 1) return false;
        }
    }
    return true;
}

/** `x` when `s` is exactly `(SELECT x)`, otherwise null. */
function scalarSubqueryBody(s: string): string | null {
    if (!wrapsWhole(s)) return null;
    const inner = s.slice(1, -1).trim();
    return STARTS_WITH_SELECT.test(inner) ? inner.slice("select".length).trim() : null;
}

/**
 * The names in a role array's body — `'admin', 'editor'`, each with or without
 * Postgres's `::text` — or `null` when an element is anything else. A quote
 * or a comma inside a name is not split into roles that were never there: the
 * clause stays raw and round-trips verbatim.
 */
function roleArrayElements(list: string): string[] | null {
    const roles: string[] = [];
    for (const element of list.split(",")) {
        const match = /^'([^',]*)'(?:::text)?$/.exec(element.trim());
        if (!match) return null;
        roles.push(match[1]);
    }
    return roles;
}

/** Whether any part of `expr` fell through to `raw`. */
function containsRaw(expr: PolicyExpression): boolean {
    switch (expr.kind) {
        case "raw":
            return true;
        case "and":
        case "or":
            return expr.operands.some(containsRaw);
        case "not":
            return containsRaw(expr.operand);
        case "existsIn":
            return containsRaw(expr.where);
        default:
            return false;
    }
}

export function sqlToPolicy(sql: string): PolicyExpression {
    // Normalised before anything else looks at it, so every pattern below only
    // has to know the current spelling. A database migrated by a pre-1.0 release
    // still holds `auth.uid()` in its policy bodies until the next push or boot
    // recompiles them — and until then the admin UI reads those bodies back
    // through here. Without this they parse as opaque `raw`, and the framework's
    // own policies get badged as hand-written drift.
    //
    // Normalising rather than accepting both spellings throughout is deliberate:
    // it also means a legacy policy that falls through to `raw` is stored in the
    // new spelling, so editing and saving one in the Studio migrates it.
    const trimmed = stripOuterParens(rewriteLegacyRlsFunctions(sql).trim());

    // `(SELECT x)` — how the compiler spells a part of a policy that does not
    // read the row, so Postgres evaluates it once per statement. Read back as
    // `x` when `x` is understood completely: without a FROM a scalar subquery
    // is one row holding x's value, so the two mean the same. Anything less —
    // a FROM, a LIMIT, an alias, a clause the parser does not know — stays
    // `raw`, parens included, and is reproduced verbatim.
    const subqueryBody = scalarSubqueryBody(trimmed);
    if (subqueryBody !== null) {
        const inner = sqlToPolicy(subqueryBody);
        return containsRaw(inner) ? policy.raw(trimmed) : inner;
    }

    if (trimmed.toLowerCase() === "true") return policy.true();
    if (trimmed.toLowerCase() === "false") return policy.false();

    // Handle roles overlap (&&) and containment (@>), as the compiler writes
    // them and as Postgres stores them:
    //   string_to_array(rebase.roles(), ',') && ARRAY['admin', 'editor']
    //   string_to_array(rebase.roles(), ','::text) && ARRAY['admin'::text, 'editor'::text]
    // The second is what `pg_policies` holds, so what `schema introspect`
    // writes as a rule's `using`. Read as raw, a junction could not inherit
    // the rule, and its derived edge-write policies were left with none.
    const rolesMatch = trimmed.match(/^string_to_array\s*\(\s*rebase\.roles\(\)\s*,\s*','(?:::text)?\s*\)\s*(&&|@>)\s*ARRAY\s*\[(.+)\]$/i);
    const roles = rolesMatch ? roleArrayElements(rolesMatch[2]) : null;
    if (rolesMatch && roles) {
        return rolesMatch[1] === "&&" ? policy.rolesOverlap(roles) : policy.rolesContain(roles);
    }

    // OR binds looser than AND, so it splits first.
    const orParts = splitTopLevel(trimmed, "OR");
    if (orParts) return policy.or(...orParts.map(sqlToPolicy));

    const andParts = splitTopLevel(trimmed, "AND");
    if (andParts) return policy.and(...andParts.map(sqlToPolicy));

    // Handle = and !=
    const match = trimmed.match(/^(.+?)\s*(!?=)\s*(.+)$/);
    if (match) {
        const [, leftStr, op, rightStr] = match;
        const left = parseOperand(leftStr.trim());
        const right = parseOperand(rightStr.trim());
        if (left && right) {
            return policy.compare(left, op === "=" ? "eq" : "neq", right);
        }
    }

    // Fallback to raw — the NORMALISED text, not the input. Storing the input
    // verbatim would mean a legacy policy read out of a database, edited in the
    // Studio and saved, writes `auth.uid()` back into the project's config: a
    // call to a function 1.0 no longer creates.
    return policy.raw(trimmed);
}

/**
 * Literals from other BaaS platforms that people compare `rebase.uid()` against
 * out of habit. Mirrors the driver's `FOREIGN_CONVENTION_ROLES` guard on
 * `pgRoles`, one surface over: the same muscle memory inside a `using:` string
 * is the more dangerous spelling, because it inverts a rule instead of
 * emptying a table.
 */
/**
 * A `Map`, not an object literal.
 *
 * As `Record<string, string>` this was indexed with a literal taken straight
 * out of a policy, so every key on `Object.prototype` answered: a rule
 * comparing `rebase.uid()` to `"valueOf"`, `"toString"`, `"constructor"` or
 * `"hasOwnProperty"` found a truthy "platform" and reported an anonymous-grant
 * risk that does not exist — with the matched function interpolated into the
 * explanation as the platform's name. A security warning that fires on
 * innocent input is worse than none: it is what teaches people to skip the
 * warnings that are real.
 *
 * Same shape as the prototype-pollution class swept out of `setIn`, `getIn`,
 * `mergeDeep` and `unflattenObject` — a data-derived key reaching a plain
 * object. Found by a property test, on the input `"valueOf"`.
 */
const FOREIGN_CONVENTION_UIDS = new Map<string, string>([
    ["anon", "Supabase"],
    ["authenticated", "Supabase"],
    ["service_role", "Supabase"]
]);

/**
 * The same foreign literals, as a pattern for SQL that could not be parsed
 * back into structure.
 */
const FOREIGN_UID_LITERAL_SQL = new RegExp(
    String.raw`rebase\.uid\(\)\s*=\s*'(${[...FOREIGN_CONVENTION_UIDS.keys()].join("|")})'`,
    "i"
);

/** A clause that reads as a lockdown but admits anonymous callers. */
export interface AnonymousGrantRisk {
    /** Which spelling was found. */
    pattern: "foreign-uid-literal" | "uid-not-null";
    /** The offending fragment — the literal, or the SQL that is a tautology. */
    detail: string;
    /** Why it admits anonymous callers, and what to write instead. */
    explanation: string;
}

/**
 * `rebase.uid() IS NOT NULL` in raw SQL, the clause that is always true.
 *
 * Both schema spellings, because this runs over policy bodies read back from a
 * database, and one migrated by a pre-1.0 release still holds `auth.uid()`.
 * A security check that stops recognising a dangerous clause because the
 * framework renamed a function is a check that silently turns off.
 */
const UID_NOT_NULL = /\b(?:rebase|auth)\.uid\(\)\s+IS\s+NOT\s+NULL/i;

/**
 * Find clauses that read as "signed-in users only" but admit anonymous callers.
 *
 * Both spellings come from the same place — Supabase, where its own `auth.uid()`
 * really is NULL for an anonymous request. Corabase substitutes
 * {@link ANONYMOUS_USER_ID} instead (a blank id would read back as NULL, which
 * is how the trusted *server* context is recognised), so:
 *
 *  - `rebase.uid() IS NOT NULL` is a tautology on the user path, and
 *  - `rebase.uid() != 'anon'` excludes one spelling of anonymous and admits the
 *    other. This one is not hypothetical and was not only a foreign habit:
 *    rebase's own request path reported `'anon'` while everything that compiled
 *    or checked a policy used `'anonymous'`, so whichever literal an author
 *    picked, half the anonymous callers walked through. See
 *    {@link ANONYMOUS_USER_IDS}.
 *
 * Either one turns a lockdown into a full grant, and neither looks wrong. No
 * real user id is ever one of these literals, and a user-context request is
 * never NULL, so a match is always a mistake rather than a deliberate check.
 *
 * Structured expressions are checked too, not just parsed SQL: `policy.compare`
 * can spell the same mistake.
 */
export function findAnonymousGrants(expr: PolicyExpression): AnonymousGrantRisk[] {
    const found: AnonymousGrantRisk[] = [];

    const visit = (e: PolicyExpression): void => {
        switch (e.kind) {
            case "and":
            case "or":
                e.operands.forEach(visit);
                return;
            case "not":
                visit(e.operand);
                return;
            case "existsIn":
                visit(e.where);
                return;
            case "raw": {
                if (UID_NOT_NULL.test(e.sql)) {
                    found.push({
                        pattern: "uid-not-null",
                        detail: e.sql,
                        explanation: "`rebase.uid() IS NOT NULL` is true for every request that came from a client, " +
                            `including anonymous ones — they carry '${ANONYMOUS_USER_ID}', not NULL. ` +
                            "Use `condition: policy.authenticated()` to mean \"signed in\"."
                    });
                }
                // The foreign literals have to be looked for here too, not only
                // in `compare`. `sqlToPolicy` falls back to `raw` for anything
                // it cannot structure — an `EXISTS (...)` subquery always does —
                // so a policy read back from the database arrives as one opaque
                // string. Checking only the tautology meant a genuine
                // `rebase.uid() = 'anon'` inside an `existsIn` was structurally
                // undetectable once round-tripped, and the caller read the empty
                // result as "no risks found".
                const foreign = FOREIGN_UID_LITERAL_SQL.exec(e.sql);
                if (foreign) {
                    const literal = foreign[1];
                    found.push({
                        pattern: "foreign-uid-literal",
                        detail: literal,
                        explanation: `'${literal}' is a ${FOREIGN_CONVENTION_UIDS.get(literal)} convention. Corabase ` +
                            `reports an anonymous request as '${ANONYMOUS_USER_ID}', so comparing against ` +
                            `'${literal}' passes for every caller. Use \`condition: policy.authenticated()\` to ` +
                            "mean \"signed in\"."
                    });
                }
                return;
            }
            case "compare": {
                const literal = [e.left, e.right].find(o => o.kind === "literal") as LiteralPolicyOperand | undefined;
                const comparesUid = e.left.kind === "authUid" || e.right.kind === "authUid";
                if (!comparesUid || typeof literal?.value !== "string") return;
                const platform = FOREIGN_CONVENTION_UIDS.get(literal.value);
                if (!platform) return;
                found.push({
                    pattern: "foreign-uid-literal",
                    detail: literal.value,
                    explanation: `'${literal.value}' is a ${platform} convention. Corabase reports an anonymous ` +
                        `request as '${ANONYMOUS_USER_ID}', so comparing against '${literal.value}' passes for ` +
                        "every caller. Use `condition: policy.authenticated()` to mean \"signed in\" — it " +
                        `compiles to NOT IN (${ANONYMOUS_USER_IDS.map(v => `'${v}'`).join(", ")}), covering ` +
                        "every spelling rebase has reported rather than whichever one you remember."
                });
                return;
            }
            default:
                return;
        }
    };

    visit(expr);
    return found;
}

function parseOperand(str: string) {
    // current_setting('app.uid') or rebase.uid(). `app.user_id` is the
    // pre-rename spelling and stays parseable: policies are data, so a
    // database provisioned before the rename still holds rules written
    // against it, and round-tripping one must not silently drop the operand.
    //
    // ANCHORED, and that is the whole point. These tests used to be
    // unanchored — `.test(str)` rather than `^…$` — so any operand text that
    // merely *contained* a uid call was replaced wholesale by the call itself.
    // Everything else in the expression was discarded with it, including a
    // leading `NOT (`:
    //
    //   NOT (rebase.uid() = rebase.uid())   parsed as   rebase.uid() = rebase.uid()
    //
    // A deny became an unconditional grant. The realistic spelling is a
    // hand-written defensive rule with a uid call on both sides —
    //   COALESCE(rebase.uid(), '') = COALESCE(owner_id, rebase.uid())
    // — which collapsed to the same tautology. This is not confined to the
    // admin UI: `securityRuleToConditions` feeds a rule's raw `using:` string
    // through here, and the Postgres DDL generators compile the result, so the
    // tautology was written into the database as the policy body.
    //
    // An operand this cannot identify exactly must return null, which drops the
    // whole clause to `raw` and reproduces it verbatim. That is the rule the
    // rest of this file already follows: when in doubt, prefer `raw`.
    if (/^current_setting\s*\(\s*'app\.(uid|user_id)'\s*\)$/i.test(str) || /^rebase\.uid\(\)$/i.test(str)) {
        return policy.authUid();
    }
    // The same call as an initPlan — the compiler's spelling, `(SELECT
    // rebase.uid())`, and Postgres's re-rendering of it, `( SELECT rebase.uid()
    // AS uid)`. Anchored like the line above, for the same reason.
    if (/^\(\s*select\s+rebase\.uid\(\)(?:\s+as\s+"?uid"?)?\s*\)$/i.test(str)) {
        return policy.authUid();
    }

    // Literal string: 'value', with `''` decoded back to a single quote.
    //
    // `quoteLiteral` doubles every quote on the way out, and this did not undo
    // it, so a literal containing an apostrophe grew on every trip: O'Brien →
    // O''Brien → O''''Brien, doubling each time a policy was read back and
    // recompiled. Past the first trip the emitted policy compares against a
    // string no row holds.
    const literal = parseSingleQuoted(str);
    if (literal !== null) {
        return policy.literal(literal);
    }

    // Unquoted literals, which must be recognised BEFORE the bare-word branch
    // below or they are read as column names.
    //
    // `quoteLiteral` emits booleans, numbers and null unquoted, so `a = false`
    // came back as a comparison against a *field* called `false`, and `a = 42`
    // against a field called `42`. The recompiled SQL is identical either way,
    // which is why this survived a round-trip check on the SQL — but the
    // expression is now wrong, and the expression is what the admin UI
    // evaluates. Against a row with no `a`, Postgres denies (`NULL = false` is
    // not true) while the JS evaluator compared two missing columns, found them
    // equal, and allowed. That is precisely the client/database drift the
    // shared PolicyExpression model exists to make impossible.
    //
    // Unambiguous in both directions: a SQL identifier cannot begin with a
    // digit, and bare `true`/`false`/`null` are always the literals — a column
    // so named would have to be double-quoted to be referenced at all.
    //
    // Only a number a JS `number` holds exactly. The literal is re-emitted from
    // the parsed value, so `org_id = 1234567890123456789` came back as
    // `org_id = 1234567890123456800` — a comparison against another tenant's
    // id, written into the database as the policy. Anything wider stays `raw`.
    if (/^-?\d+$/.test(str) || /^-?\d*\.\d+$/.test(str)) {
        return isExactNumber(str) ? policy.literal(Number(str)) : null;
    }
    if (/^true$/i.test(str)) return policy.literal(true);
    if (/^false$/i.test(str)) return policy.literal(false);
    if (/^null$/i.test(str)) return policy.literal(null);

    // Bare field name — but only one that survives the snake-casing the
    // compiler will apply to it. `toSnakeCase("_")` is the empty string, and a
    // field that compiles to an empty column reference emits `= 'x'`, which is
    // a syntax error at CREATE POLICY time. Such a name is left to `raw`, where
    // it round-trips verbatim instead. `toSnakeCase` itself is not touched:
    // column names derived by it are already in shipped databases.
    if (/^\w+$/.test(str) && toSnakeCase(str) !== "") {
        return policy.field(str);
    }

    return null;
}

/**
 * Whether the decimal numeral `str` survives a trip through a JS `number` and
 * back to text with its value intact: `0.50` does (as `0.5`), `2^53 + 1` and
 * a twentieth decimal place do not.
 */
function isExactNumber(str: string): boolean {
    const negative = str.startsWith("-");
    const [whole, fraction = ""] = (negative ? str.slice(1) : str).split(".");
    const digits = whole.replace(/^0+(?=\d)/, "") || "0";
    const decimals = fraction.replace(/0+$/, "");
    const canonical = decimals ? `${digits}.${decimals}` : digits;
    const value = Number(str);
    return String(Math.abs(value)) === canonical;
}

/**
 * Decode a single-quoted SQL literal, or null when `str` is not exactly one.
 *
 * Rejecting is as important as decoding: `'a' = 'b'` is two literals and an
 * operator, not one literal whose body contains a quote, and a regex anchored
 * on the outer quotes would happily read it as the latter. Every interior quote
 * must therefore be part of a `''` pair.
 */
function parseSingleQuoted(str: string): string | null {
    if (str.length < 2 || !str.startsWith("'") || !str.endsWith("'")) return null;
    const body = str.slice(1, -1);
    let out = "";
    for (let i = 0; i < body.length; i++) {
        if (body[i] !== "'") {
            out += body[i];
            continue;
        }
        if (body[i + 1] === "'") {
            out += "'";
            i++;
            continue;
        }
        return null; // a bare quote — `str` is not a single literal
    }
    return out;
}
