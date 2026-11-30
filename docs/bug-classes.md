# Bug classes, and how to sweep for them

Every gate this repository runs carries a comment that is a post-mortem. They
live in `tooling/scripts/ci-static.mjs` and `tooling/scripts/ci-build-gates.mjs`
now — one array each, with the rationale beside the script name, printed only
when the gate fails — and [gates.md](gates.md) renders both as a table with what
each one protects. Sixty-odd gates, sixty-odd bugs that had already shipped.
That is a healthy reflex — a bug that becomes a gate cannot come back — but it is
a strictly reactive one: each gate is added *after* an incident and scoped to
that incident's exact shape, so the net grows one hole at a time and the next bug
falls through a hole nobody has patched yet.

This document is the other half. When a bug is found, the fix is the easy part;
the leverage is in naming the **class** and sweeping for its siblings before
closing the ticket. What follows is the classes found so far, the sweep that
finds each one, and what the last sweep turned up.

---

## 1. Starting state

Every suite in this repo builds its own fixture, which means every suite starts
from a database the current code just created. That is one of three states a
deployment is actually in.

| state | who created the schema | covered by |
|---|---|---|
| **empty** — provisioned, zero rows | this code | `bootstrap-e2e.test.ts` |
| **fresh** — provisioned and seeded | this code | everything else |
| **aged** — created by an *older release*, then upgraded | a previous release | `upgrade-e2e.test.ts` + `schema-snapshots/` |

**Empty** is where first-run logic lives, and it is invisible to a normal fixture
from both directions at once: a fixture that seeds a user never enters the
bootstrap window, and one that seeds nothing never registers. The first-admin
dead end lived there for months.

**Aged** is where migrations live, and it is unreachable by construction — code
that writes the new shape cannot produce the old one. The `unique_device_session`
outage, the `user_id` → `uid` rename and the out-of-order migration skip all lived
there.

**Sweep:** for any branch on the existence or count of a resource, ask what the
zero side does — and whether any test ever reaches it. `first`, `needsSetup`,
`bootstrap`, `total === 0`, `.length === 0`, `?? []` on a permission or rule list.

**Watch for:** a zero-state branch that opens access rather than closing it. An
empty permission list must mean *no permissions*, never *all permissions*.
`scopeGrants` in `packages/types/src/types/scopes.ts` is the reference: it loops
over the held scopes and returns `false` at the end, so an empty or unparseable
list fails closed by construction rather than by a check someone has to
remember.

---

## 2. One predicate, several implementations

The sharpest form: an endpoint that **advertises** a capability and a route that
**enforces** it, each computing the same rule independently. They agree on the
day they are written and diverge on the first change, and the failure is a user
staring at a form that can only ever 403.

`registrationEnabled` had drifted across *three* implementations. Two had been
fixed for the empty-database case; the third had never had the kill switch at
all — and the third was the live one, because `init.ts` registers
`GET /auth/config` directly and mounts the auth router afterwards, so Hono
resolves the direct registration first and the router's copy never runs.

**Sweep:** enumerate the capability surface — every field of
`AuthAdapterCapabilities` — and for each one find the code that enforces it.
Confirm they read the same function, not merely the same-looking expression.

**Fix shape:** do not correct the outlier. Extract the predicate
(`registration-policy.ts`) and route every caller through it, so the next term
added reaches all surfaces at once. Then pin **agreement** rather than behaviour:
`registration-policy.test.ts` asserts that what `/auth/config` advertises is what
`/auth/register` does, across the whole flag × table-state matrix. Any future
term is covered by that automatically, which a test written against either
endpoint alone is not.

---

## 3. Tests that bypass the wiring

`disableSelfRegistration` was declared on the route module, read by both config
endpoints, and covered by two passing tests — while being entirely unreachable in
production, because `BuiltinAuthAdapterConfig` never carried it. Nothing a user of
the framework could write ever set it. The tests passed because they constructed
`createAuthRoutes` directly, bypassing the adapter, which is the only wiring a
real backend uses.

**Sweep:** for any option, trace it end to end — public config type → the thing
that constructs the implementation → the implementation. A grep that finds an
option only in its consumer and its test is the signature of this bug.

**Fix shape:** test through the outermost constructor a real caller uses. The
replacement tests drive `createBuiltinAuthAdapter`, so the missing plumbing fails
them.

---

## 4. Safety nets that swallow their own failures

`ensureAuthTablesExist` wraps its migrations in `try { … } catch { logger.warn() }`
and continues, deliberately: a limping boot beats a crash loop. The cost is that a
migration which throws raises nothing for a test to catch, so **"it booted" proves
nothing at all**.

The same shape appears wherever a `catch` logs and continues, and wherever a step
is allowed to be skipped: `rls-check` had a "no Docker, skip" escape hatch that
reported success for a scan that never ran, which is why CI now sets
`RLS_CHECK_REQUIRE_DOCKER=1`.

**Sweep:** find every `catch` that logs and continues, and every conditional skip.
For each, ask what test would fail if the guarded work silently did nothing.

**Fix shape:** assert the *outcome*, never the absence of an exception.
`upgrade-e2e.test.ts` reads the catalogue and the rows, and its sharpest assertion
is a write — two live tokens for one session, the exact statement the old
constraint rejected. A vacuity floor helps too: that suite fails if the snapshot
directory has fewer than two files, because `describe.each([])` registers no tests
and reports green.

---

## 5. Remediation text nobody tested

An error that tells the user what to do is a code path, and it is one that no
test in this repo asserts. So the instruction rots — or is wrong from the start —
and the failure mode is the worst kind: the user follows the advice, the state
does not change, and they conclude the product is broken rather than the message.

`corabase db push` said:

> ✗ Could not find atlas binary.
> Install it with: `pnpm add -D @ariga/atlas`

`@ariga/atlas` downloads its binary in a **`preinstall`** script, and pnpm 10+
refuses to run a dependency's scripts unless it is allowlisted. So the common
way to reach that error is to have installed the package already: it sits on
disk with its `install.js`, `node_modules/.bin` is empty, and the install exited
**0**, with `Ignored build scripts: @ariga/atlas` several screens up. Running the
suggested command puts you in precisely the same state. The advice was a loop.

Note the two independent soft failures stacked here: a build step skipped
without a non-zero exit (class 4, in somebody else's tool), and a message that
named the wrong cause.

**Sweep:** grep for user-facing strings that contain a command — `Install it
with`, `Run `, `Try `, `Fix it with`, `pnpm add`, `npm i`. For each, ask: *what
state produces this message, and does the command actually change that state?*
Pay special attention to anything whose cause could be "installed but not
built", "present but not configured", or "cached".

**Fix shape:** diagnose before advising. `diagnoseMissingBin` distinguishes
"never installed" from "installed with its build script blocked" — two states
that look identical from a missing binary and need opposite instructions.

---

## 6. Tests that time an async path by counting ticks

`packages/client/test/auth.test.ts` awaited `Promise.resolve()` exactly eight
times and then asserted that a fatally-rejected token refresh had signed the
user out. Eight was however many microtasks that path took when the test was
written. The path grew — refresh-token rotation became concurrency-safe, which
added awaits — the sign-out stopped landing inside eight ticks, and a code path
that was still correct began reporting as a security regression. CI runs
`pnpm test`, so main was red on it.

The sibling test is what made it hard to read. "The session is NOT null" passes
trivially when nothing has run yet, so a file where *both* tests had stopped
waiting for anything reported exactly one failure, and the failure pointed at
the product rather than at the clock.

**Sweep:** `grep -rn "for (let i = 0; i < [0-9]*; i++) await Promise.resolve()"`
over the test suites, then neutralise each helper (set the loop bound to `0`)
and re-run. A test that still passes was never waiting for the thing it names.
Checked 2026-07-31: `channel-bus.test.ts` and `cdc-realtime.test.ts` both fail
when zeroed — they are genuinely synchronising — and
`packages/client/test/subscription-resilience.test.ts` passes when zeroed, but
its assertions are positive and specific (`onError` called, exactly one
subscribe frame), so growth there fails loudly rather than silently. Left alone.

**Fix shape:** wait for the condition, not for a tick count. Drain the microtask
queue until the predicate holds (positive assertions), or drain a fixed generous
budget before asserting something did *not* happen (negative assertions). Still
no timers and no wall-clock, so determinism is unchanged, and a real regression
fails in milliseconds instead of hanging.

**Watch for:** a negative assertion (`not.toBeNull`, `not.toHaveBeenCalled`)
sitting next to a positive one behind the same wait helper. The negative one
cannot fail early, so it will keep passing long after the helper stopped
working, and it will make the positive one look like the bug.

---

## 7. A test and the code agreeing on a fiction

`MongoConditionBuilder` picked searchable columns with
`prop?.dataType === "string"`. No property in `@corabase/types` has ever had a
`dataType` field — a real collection carries `type` — so the loop matched
nothing for every collection a user could declare, and every search fell
through to `$text`, which needs a text index and throws without one.

The suite was green because its fixtures were written with the same wrong key.
The test data agreed with the bug, and neither ever met a real collection.

This is the failure mode `tsconfig.tests.json` was created to stop, and its own
docblock records an earlier instance. But it covers only two packages: measured
2026-08-01, including every test directory yields **1,668** type errors
(server-postgres 974, client 266, server 122, common 106, admin 80, app 52,
then a tail of nine packages with 21 or fewer). Everything outside those two is
invisible to tsc, and the runners strip types without checking them.

A second instance sits in `common/test/collection_registry_property_gates.test.ts`,
which declares collections with `driver:` instead of `engine:` — so the engine
gates it exists to test are never exercised at all.

A third instance, found 2026-08-22 and the most expensive of them, is not a key
but a **filename**. `fetch-bundle.ts` decided whether an unpacked directory was
a bundle by looking for `rebase-bundle.json`. Nothing has ever written that file
— the CLI writes `manifest.json` and `loadBundle` reads `manifest.json`. The only
producer of `rebase-bundle.json` anywhere in the repository was the fixture in
`fetch-bundle.test.ts`, which wrote the marker it then asserted on.

So `CORABASE_BUNDLE_URL` rejected every real bundle from the day it shipped, with
a message blaming the bundle. It took down the Cloud Run substrate and the Helm
chart's `bundle.mode: url` — both listed as "open" or "unreached" in later
audits, for reasons that were really this — and Kubernetes grew a whole init
container in shell to do the job the broken path was supposed to do. The
duplicate implementation was the *symptom*; six tests were green throughout.

The tell is scope: `bundleRootIn` and its test were the entire population of
that filename. A name that appears only in one module and its own test, but
describes an artifact produced *elsewhere*, has nothing holding it to reality.

**Sweep:** for any fixture key, `grep` it in `packages/types/src`. Zero hits on
a field the production code branches on is this bug. Then check whether that
test directory is in `tsconfig.tests.json`; if not, it cannot warn you.

For filenames and other cross-module identifiers, the same grep with a different
question: does anything *write* what this reads? If the only writer is a test,
the feature does not work. Prefer importing the constant from whoever owns the
artifact — `fetch-bundle.ts` now takes `MANIFEST_FILENAME` from `bundle.ts`,
which is where the loader's own definition lives, so the two cannot diverge
again.

**Fix shape:** fix the source, switch the fixtures to the real shape, and earn
the package a line in `include` so it cannot drift again. The tail packages are
cheap — 68 errors across nine of them.

---

## 8. A security-labelled test watching the wrong mechanism

Four tests named "CVE-FIX: registration NEVER assigns admin role, even for
first user" each asserted that `assignDefaultRole` was not called with
`"admin"`. The first user is promoted through a different call —
`setUserRoles(id, ["admin"])`, on both the password and OAuth paths — and in
that branch `assignDefaultRole` is never reached at all.

So they watched a function the escalation path does not use, and passed by
construction. Measured: changing `if (isFirstUser)` to `if (true)`, so that
*every* registrant becomes an admin, left three of the four green; the fourth
failed only incidentally, because that mutation also skips the `defaultRole`
branch.

Their names were also simply wrong about the system. Registration *does* make
the first user an admin — the documented bootstrap, asserted 1,100 lines
earlier in the same file. A reader of that block was told the opposite, under a
CVE label.

**Sweep:** for any test whose name contains NEVER, CVE, or a vulnerability id,
find the line of source that would have to change for the claim to break, and
check the test observes *that* line. A spy on a neighbouring function is the
signature.

**Fix shape:** assert the property, not a proxy for it — here, "no non-first
registration reaches admin **by any mechanism**", which reads every route to
the role rather than one of them. Pair it with a positive test that the
bootstrap still works, or the negatives can go green on a build where the
feature quietly died.

---

## 9. `toBeDefined()` on an API that returns `null`

`Headers.get` and `FormData.get` return `null` for a missing key, and `null`
*is* defined. So `expect(res.headers.get("Retry-After")).toBeDefined()` cannot
fail: the header could be dropped entirely and the rate-limiter test would stay
green. The same shape appeared on `formData.get("file")`, and on
`auth.getSession()`, which is typed `RebaseSession | null`.

**Sweep:** `grep -rn "toBeDefined()" ` over the test suites and, for each,
answer what the expression returns when the thing is absent. `null`, `[]`, `""`
and `0` all pass `toBeDefined()`.

**Fix shape:** `toBeTruthy()`, or better, assert the value. The nearby
`rate-limit-data.test.ts` already got this right, which is the tell that the
weaker one was a slip rather than a decision.

---

## 10. A flag whose `false` grants instead of skipping

`requireAuth` on both realtime sockets was resolved as

```ts
const requireAuth = authConfig?.requireAuth !== false && !!authConfig?.jwtSecret;
```

and the connection handler then seeded each session with
`authenticated: !requireAuth`. So the flag does not gate a check — it *is* the
check, inverted. Computing `false` did not skip authentication, it granted it to
everyone who connected, at connect time, silently. `requireAuth: true` on a
server whose auth came from an adapter rather than a local `jwtSecret`
evaluated to `false`: asking for authentication was what turned it off.

**Sweep:** grep for a boolean derived from config that is later consumed
*negated* — `!flag`, `flag ? x : y` where `y` is the permissive branch, or a
default assignment like `authenticated: !requireAuth`, `allowed: !restricted`,
`isPublic: !requireX`. For each, ask what the value is when the feature is
requested but its prerequisite is absent. If that state grants rather than
refuses, it is this class.

**Fix shape:** fail closed, and say so. An explicit request for a restriction is
honoured on its own; when there is no credential to enforce it with, refuse
everyone and log at boot. Refusing is visible and gets reported; admitting is
not, and does not.

### One layer down: `"false"` is a truthy string — 2026-09-14

The production storage guard was
`if (isProduction && conf.type === "local" && !process.env.FORCE_LOCAL_STORAGE)`.
That tests whether the variable is *set*, not whether it is *true*, and every
non-empty string is truthy — so `FORCE_LOCAL_STORAGE=false`, written to say "there
is no durable volume here", stood the guard down, registered the local backend,
and sent uploads to a container filesystem the next redeploy erased. `=0`, `=no`
and `=off` did the same. `app/.env.example` shipped the trap commented out,
`# FORCE_LOCAL_STORAGE=false`. The boot schema parsed the same variable correctly
(`optionalBoolString`); the reader that decided never asked it.

It had a twin. The `bucket` resolver behind `corabase status` read
`!env.FORCE_LOCAL_STORAGE` from an `EnvBag` — also the raw string, not the parsed
value — so status and the guard agreed with each other and both were wrong.

This is also §2: seven readers spelled "is this true" seven ways (`=== "true"`,
`=== "1"`, `!== "false"`, `!== "0"`, `1|true|yes`, `1|true|yes|on`, bare
truthiness), no two agreeing on `0`, `yes` or `TRUE`.

**Fix shape:** `parseEnvBoolean` in `@corabase/types` — `true|1|yes|on` is
true, `false|0|no|off` is false, anything else is `undefined` so the caller's
default decides. Default-off flags read `=== true`, default-on flags `!== false`.
The boot schemas stay strict (`true|false|""`, anything else refuses the boot)
and agree with it on that set. `FORCE_LOCAL_STORAGE` has one reader,
`localStorageForced`, called by both the guard and the resolver.

**Gate:** `check-env-booleans.mjs`, a `verify:docs` stage. It flags any env read
compared with a spelled boolean, and any `process.env.NAME` read of a variable a
boot schema declares as boolean, or that any reader parses as one, outside
`parseEnvBoolean(…)`. Against the pre-fix tree it reports 21 findings, the guard
among them. It cannot see an injected bag tested for truthiness (`env.NAME` is as
often the parsed object) — the resolver's shape — so `init-storage.test.ts` holds
both readers of `FORCE_LOCAL_STORAGE` to one table of twelve spellings. Each
reader, reverted on its own, fails six rows.

**Sweep:** grep for `process.env.X` or `env.X` tested with `!`, `!!`,
`Boolean()`, `if ()`, `&&`, `?`, or compared with a spelled boolean; for each
flag, ask what `=false` and `=0` do.

| checked | result |
|---|---|
| `FORCE_LOCAL_STORAGE` — `init/storage.ts`, `boot/resource-resolvers.ts` | **fixed** — both read raw; one reader now |
| `CORABASE_MCP_OPEN_REGISTRATION` — `init.ts` | **fixed** — `!== "false"`: `=0` left OAuth client registration open |
| `S3_FORCE_PATH_STYLE` — `backup-cli.ts`, `boot/sources.ts` | **fixed** — `=== "true"` turned unset (backup) and `=1` (a suffixed source) into an explicit `false` that overrode the endpoint-derived default, so MinIO was addressed host-style |
| `CORABASE_DEBUG` — `bin/rebase.js`, `cloud/errors.ts`, `cloud/resources.ts` | **fixed** — `=== "1"` beside bare truthiness: `=true` hid the stack, `=0` printed the fallback |
| `DISABLE_DB_ROLE_SWITCHING`, `CORABASE_EXIT_ON_UNHANDLED_REJECTION`, `CORABASE_LIVE_SCHEMA_ALLOW_MACHINE_APPLY`, `CORABASE_METRICS` (static path), `CORABASE_CRON_ALWAYS_ON`, `CORABASE_JSON`, `CORABASE_DEV_NO_DB`, `CORABASE_AUTO_GENERATE`, `CORABASE_GENERATE`, `CORABASE_E2E`, `CORABASE_DEV_PORT_EXPLICIT`, `VERCEL`, `CORABASE_STRICT_COLLECTION_CONFIG` | **routed** — spelling only; each failed closed |
| `DO_NOT_TRACK`, `CORABASE_TELEMETRY_DISABLED`, `CI` — `telemetry/index.ts` | **routed**, presence kept — set to anything but a spelled no refuses; `CI=0` read as a runner |
| the two zod boot schemas | clean — strict, refuse any other value before serving; deliberately not widened |
| `NO_COLOR`, `FORCE_COLOR` (`bin/rebase.js`, `rls-check`) | left — external conventions (presence by spec; colour levels 0–3) |
| `CORABASE_LOG_RAW_QUERIES` — `utils/logger.ts` | left, exempted in the gate — inlined into the portable functions entry, where importing `@corabase/types` would inline its kind registry; `=== "true"` fails closed |
| `CORABASE_MCP_ALLOW_REMOTE_WRITES` — `packages/mcp` | left — no dependency on `@corabase/types`, and a new edge is a lockfile change; `/^(1\|true\|yes)$/i` fails closed, lacks only `on` |
| `CORPUS_SKIP_SKEW` — `verify-bundle-corpus.mts` | left — `=0` would skip the skew pass, but CI never sets it and the skip is printed; `ci-static.mjs`'s `Boolean(process.env.CI)` errs strict |
| string-valued reads tested for truthiness (`CORS_ORIGINS`, `MFA_ENCRYPTION_KEY`, `PORT`, `CORABASE_BUNDLE`, …) | clean — values, not flags |

---

## 11. Two interfaces for one call, disagreeing

`init.ts` passes the AuthAdapter as the fifth argument to
`initializeWebsockets`. `BackendBootstrapper` declares five parameters.
`DatabaseAdapter` — the other type describing the same hop — declared four. The
wrapper in `PostgresAdapter` was written against the shorter one and dropped the
argument. JavaScript discards a surplus argument without complaint, and
TypeScript had nothing to object to, because each side was individually
consistent.

What went missing was the argument that makes the socket secure by default. The
same file already carried a comment explaining that `ensureCollectionSchema` and
`ensureCollectionPolicies` had been dropped at this exact boundary before, with
the same silence — which is the tell that the boundary, not the method, is the
defect.

**Sweep:** for every hop where an object is re-wrapped or forwarded, diff the
two type declarations parameter by parameter, and diff both against the call
site. `grep -n "<method>" packages/types/src` will usually turn up more than one
declaration; if their arities differ, something is being dropped right now.

**Fix shape:** one declaration, or make the narrower one reference the wider.
Then pin it with a test that asserts the forwarded call receives *every*
argument, not that the method exists — a wrapper that drops an argument is still
a function of the right name.

---

## 12. A prop the component does not have

`render(<Alert severity="error">…</Alert>)` in a test named "renders alert with
correct message". `AlertProps` has no `severity`; the prop is `color`. React
drops an unknown prop silently, so the alert rendered in its default blue while
the test — which read only the text — passed. It is class 7 with a JSX face, and
it survived because `packages/ui/test` was not in `tsconfig.tests.json`.

Its neighbour in the same file was the inverse: `<VirtualTable<any> …>` did not
compile, and the reason was a product bug. `React.memo` takes the props type as
its *own* type argument, so `React.memo<VirtualTableProps<Record<string, unknown>>>(…)`
pinned `T` at the boundary and discarded the `<T>` the inner function declares.
The exported component was not generic at all.

**Sweep:** put the test directory in `tsconfig.tests.json` — that is the whole
sweep, and it is why the include list is the unit of progress rather than the
individual fix. Then read what tsc rejects rather than suppressing it: half of
these are the test's mistake and half are the product's.

---

## 13. Generated code, checked by substring

A code generator that emits *source text* has no compiler between it and its
output, so two mistakes are free.

The first is asking questions of the text with `includes`. The introspection
generator decided whether to emit a validation minimum with
`!extra.includes("min:")`. `admin:` ends in `min:`. Every property that had
picked up an admin block therefore claimed to already have a minimum, and
silently dropped the one the database declared — on `varchar` bounds and on
`CHECK (length(slug) >= 3)` alike. A key in generated code is preceded by a
newline, a brace or a comma, never by another identifier character, and the
predicate has to say so.

The second is that nothing typechecks the output. The same generator emitted
`icon` and `propertiesOrder` at the top level of a `PostgresCollectionConfig`,
which declares neither — they belong in the `admin` block, and have since the
BaaS/admin split. Every generated file was a type error, and the panel, which
reads the block, never saw either value. No assertion caught it because every
assertion was about substrings, and the substrings were all present. Two lines
below, a self-referencing foreign key made a file import its own default export
under the name it declares three lines later.

**Sweep:** grep the generators for `.includes("` on emitted text —
`introspect-db-logic.ts` is one; `generate-drizzle-schema`, the DDL emitters and
the ts-morph schema editor are the others — and check whether the needle can
occur as a suffix of a longer identifier. Then, for anything that writes a file
a user will compile, build a `ts.createProgram` over the output and assert zero
diagnostics; `introspect-real-generation.test.ts` does this over four real
schemas and is what surfaced both bugs above.

---

## 14. A field the platform writes and never reads back

A column that nothing downstream consults cannot be wrong in a way anything
notices. It is not dead — it is displayed, and it is billed on — but no code path
compares it to reality, so it drifts silently and forever.

A cloud project's `provider`/`region` are the case. They are a *request*: the
deploy target comes from the project's cluster record or the resolver's ambient
rung, never from these columns. `corabase cloud projects create` defaulted them to
`hetzner`/`nbg1`, and the only writer of the truth — `stampActualTarget` — was
called from the two build paths but not from the managed-bundle path. So projects
that only ever deployed bundles sat in the console reading "Hetzner · Nbg1" while
running on GKE, and billed against a `compute_hetzner_*` Stripe price. Nothing
failed, because nothing asked.

The tell is a field with **no reader that can disagree**. Compare a wrong
`gitBranch`, which fails the next clone: a field the code acts on is corrected by
reality within one deploy. This class survives precisely because it is inert.

**Sweep:** for each column a client can set, grep for a read *other than*
display, serialization or billing. If the only readers render it, ask what writes
the truth and whether every path that learns the truth writes it — the bug here
was one of three paths having the call. Then check the field is not an input to
something that silently accepts anything: `compute_${provider}_${vmSize}` builds
a Stripe lookup key by concatenation, so a wrong half produces a plausible key
for a price that may not exist.

**Watch for:** a "correct it when we find out" stamp that declines to write when
the truth is unknown. `stampActualTarget` skips `region` when the resolved target
has none, which left `gcp · nbg1` — a Hetzner region on a Google target, wrong in
a way that reads as data. Log it, and make the unknown knowable (`MANAGED_REGION`
on the control plane).

---

## 15. A hook that decrypts for whoever asks

Field-level encryption is usually written as a symmetric pair — encrypt in
`beforeSave`, decrypt in `afterRead` — and the second half quietly answers a
question nobody asked out loud: *decrypt for whom?*

`registerEncryptionHooks` decrypted for every reader. A `GET /api/data/clusters`
therefore returned a live kubeconfig — root on the cluster every tenant runs on —
and the S3 secret guarding every tenant's database backups. RLS admitted only the
`admin` role, so the exposure was scoped to platform admins rather than
customers, which is why it survived review: the *row* access was correct, and the
question of what is inside the row was never separately asked.

`env-var-hooks.ts` had already answered it for weaker secrets, and its comment is
the rule: **a page load is not consent** to put a secret in a response body, a
browser cache and a proxy log. Where a person genuinely needs one back there is a
deliberate reveal endpoint that says so at the point of use (`db-info.ts`,
`env-vars.ts POST /reveal`).

**Sweep:** grep for `afterRead` alongside any decrypt/unmask/reveal call, and for
each one ask which identities reach it. `isTrustedServerContext` is the test —
`service` is the platform, everything else is a caller, and an *absent* context is
a caller too (fail closed). Then confirm the withheld value is not load-bearing
for a client: check the console and the CLI for a reader of that field, not just
of the collection. Both proved to want only presence (`secretSet`) and non-secret
columns.

**Watch for:** returning a mask instead of the stored bytes. A mask is what an
edit form reads and writes straight back, storing `••••••` as the secret.

**Gate:** the unit test cannot settle this one, because it *builds* the context it
asserts on — the same trap `saas/backend/src/utils/auth-context.ts` documents.
`encryption-read-scope.test.ts` reads a real row through the real driver and
*observes* the identity the hook was handed. It was verified against three
mutants: the guard removed, the guard inverted, and — the failure mode that
motivated it — `withTransaction` dropping the user from its per-transaction
delegate, which would have refused the platform its own kubeconfig. All three go
red.

---

## 16. A retry that runs inside the failure

A `try` around a fast path with a slower fallback in the `catch` is ordinary, and
it is wrong the moment both run on the same Postgres transaction. The first
statement to raise aborts the transaction; every statement after it returns
`25P02` — *current transaction is aborted, commands ignored until end of
transaction block* — regardless of what it asked. The fallback cannot succeed,
and it overwrites the diagnosis with one about a transaction the user never
mentioned.

Reads here run in a transaction because that is where `SET LOCAL ROLE` binds RLS,
so every read path inherits this. `FetchService` had five of these: catch a
failed `db.query.findFirst/findMany`, log a warning, retry with `db.select`.
Visiting `/c/products/new` in the admin sent `new` to a `uuid` column, which
raised `22P02` — "invalid input syntax for type uuid" — and what reached the
browser was `Database error in "products" [25P02]`. The real cause was in a
`logger.warn` nobody was reading.

The tell is a **`catch` that issues a query**. Ask what the caught error means:
if it came *back from* Postgres, the connection's transaction is already lost and
the retry is guaranteed to fail. If the query was never built — a missing
reciprocal relation, a method that isn't there — nothing was sent, the
transaction is intact, and the fallback is exactly right. `reachedDatabase()` is
that question: `extractPgError(e) !== null`.

**Sweep:** grep the drivers for `catch` blocks containing `db.`, `this.db`, or
`tx.`. Then grep for the second half of the pair — a `logger.warn` describing a
fallback — and check the rethrow guard is there.

**Watch for:** the class hiding a second bug. Here the fallback masked one that
should never have reached Postgres at all: an id no key column can hold names no
row, which is a 404. `parseIdValues` validated numeric keys and let anything
through for `uuid`, so the panel's own URLs could raise `22P02`. Judge that from
the **column**, not the config — `isId: "uuid"` is a claim about a key, and a
`text` column holding ids of some other shape is a working app you must not start
rejecting.

---

## 17. A parameter object re-listed by hand at every hop

A request's parameters cross several boundaries — SDK to transport, transport to
socket, socket to server, server to driver — and at each one somebody wrote out
the fields to forward. Every list is a place a field can be missing, and the
type system does not object: the *source* type still declares the field, the
*destination* type still accepts it, and nothing checks that the value made the
journey.

The failure is silent by construction, and worse than an error. A dropped
`limit` does not fail, it unbounds the read. A dropped `logical` does not fail,
it **widens** the query — `where(or(…)).find()` came back with every row the
caller's policies allowed. A dropped `offset` does not fail, it serves page one
to a caller asking for page three, indefinitely.

`FindParams` has eight fields. The in-process accessor forwarded four. The
realtime chain forwarded six of them at hop one, five at hop two, and stored
seven of nine at the server — losing `offset` and `logical` at every hop, so
they were accepted by four consecutive type-checked boundaries and discarded.

**Sweep:** for every type that describes a request, find each place it is
destructured or rebuilt and diff the field list against the declaration. The
tell is a literal list of names where a spread would do.

**Fix the shape, not the instance.** Forward the object: `const { onUpdate,
onError, ...query } = props`. Where a subset genuinely is required, derive it —
the subscription de-duplication key was a hand-listed subset, so two queries
differing only in `offset` collided and the second listener was handed the first
one's rows. Name the shape once when several places need it
(`StoredCollectionRequest` replaced five inline copies).

**Gate it** by asserting the whole object arrived, not field by field: a test
that checks the seven fields someone remembered will keep passing when the
eighth is added and forgotten.

**The same class runs along a second axis: call sites rather than fields.** A
feature applied by hand wherever it is needed is applied at *most* of them.
`logical` reached two of the three `count()` calls in the REST generator;
`projectResponseFields` was wired into two of the four routes that return rows;
the count inside `find()` was missed while the `count()` beside it was fixed.
Each looks complete from the site you are reading. The sweep is to enumerate
the call sites of the *feature* — every `count()`, every route that returns
rows — and check each one, rather than reading the implementation and assuming
its callers agree with it.

### The same route family, one parameter later — 2026-08-13

`vectorSearch` was the fourth parameter to go missing on the subcollection
routes, after `logical`, `fields` and the `offset`/`orderBy`/`include` group.
The route parses it — it shares `parseQuery` with the root list, so the value
is sitting in `queryOptions` — and then builds `listOptions` without it. Nothing
downstream is at fault: `fetchCollectionForRest` resolves the nested path and
applies the distance ordering, the `_distance` select and the threshold, exactly
as it does for a root read, and had done so the whole time.

What makes this one worth recording is **what the caller is told**. A dropped
`limit` unbounds a read and a dropped `logical` widens one, and both of those
still answer the question that was asked. A dropped `vectorSearch` answers a
*different* question in the same shape: `GET /authors/1/posts?vector_search=…`
came back 200, with rows, ordered by `id DESC`, no `_distance` field, and the
threshold ignored. The caller reads the first row as the nearest neighbour. There
is no signal anywhere — not a status, not a header, not a missing field they
were looking for — that the ranking they are about to act on is arbitrary.

**A downgrade needs both halves wired in the same commit.** Only the
`threshold` narrows a count; ordering does not change how many rows there are.
Fixing the listing alone would have left `meta.total` counting the rows the
threshold excluded, and `hasMore` promising a page that no longer exists — so
the count paths were threaded too, `PostgresBackendDriver.count` →
`dataService.count` → `FetchService.count`, and the root `countRawEntities`
with them, which had the same gap. Before the fix the two disagreed *silently
but consistently* (both ignored it), which is the trap: a half-fix converts a
wrong answer into two answers that contradict each other.

**The alternative was a 400**, and it is the right fix whenever the downstream
support is genuinely absent — refusing `?vector_search=` on a route that cannot
serve it tells the caller something true. It was not needed here only because
the nested read already supported it. Serving the request as though the
parameter were not there is the one option that is never correct.

### Session revocation, applied at two of ten doors — 2026-09-14

The second axis again, in auth. "A password changed, so end every session" was
two lines — `deleteAllRefreshTokensForUser`, then `setTokensValidAfter` —
repeated after `updatePassword` by hand. They followed the self-service reset
and change-password, and none of the admin paths: the ones an administrator
uses *during an incident* (audits 21 H1, 22 M3). A phished account reset from
the panel kept the attacker's refresh token minting access tokens for its full
lifetime.

The pair is now one helper, `replaceUserPassword` (write + `revokeAllSessions`)
in `auth/token-revocation.ts`, beside the watermark's read.
`password-change-revokes-sessions.test.ts` enumerates the feature, not the
routes: every way to set a password on an existing account, each driven through
`createBuiltinAuthAdapter` against a stateful store, on a repository with the
watermark and one without. Running both shapes is what holds each half — with
the watermark, a missing row delete is invisible on refresh. Source guards fail
if anything but the helper calls `updatePassword`, or adds `passwordHash` to an
object after building it. Mutation-tested: each half removed turns ten cases red.

| checked | result |
|---|---|
| admin reset: `{ password }`, no email service, send failed | **BUG** — password written, sessions kept. Fixed. |
| admin reset: link emailed, collection `onResetPassword`, `onAdminResetPassword` | **BUG** — nothing ended until the user opened the link, if ever. Now revokes on every branch. |
| `PUT /admin/users/:uid` with `password` | **BUG** — `updates.passwordHash = …`, then `updateUser`. Fixed. |
| `userManagement.updateUser({ password })` | **BUG** — the same shape. Fixed. |
| admin reset when minting the reset token fails | **BUG** (class 4, audit 38 L2) — shared the email's `try`, so a DB error wrote and returned a new password. Now a 500. |
| self-service reset, change-password, `DELETE /auth/sessions` | clean — now call the helper |
| `POST /auth/anonymous/link` (`updateUser` with `passwordHash`) | clean — the first credential on a guest account, and the route re-mints the caller's session. The guard allowlists it. |
| MongoDB driver | **OPEN** — no watermark, so an access token outlives any revocation until it expires. |
| collection `onResetPassword` returning `temporaryPassword` | **BUG** — the route never wrote it and the hook's context cannot, so the documented example showed the admin a password that did not work. Fixed the same day; see class 21's 2026-09-14 entry. |
| `isAccessTokenRevoked`, same-second token | **OPEN** (class 55) — the comment and the test's title say a token from the watermark's own second is revoked; the code (`<`) and the test's assertion let it through. |

### A deleted account is a revoked one — 2026-10-02

The watermark lives on the user row, so deleting the row deleted the
revocation: a token its owner had signed out everywhere came back, as an
authenticated principal with no roles, the moment an administrator deleted the
account (identity audit, IDENTITY-2). Four doors asked "does this account still
exist" and the main one — the built-in adapter, i.e. the data plane and the
socket — answered "yes" by reading `[]` roles for nobody.

One judge now, `judgeAccessToken` in `auth/token-revocation.ts`: existence,
watermark and live roles in one repository read (`getAccountAccessState`),
asked by the adapter's `verifyRequest`/`verifyToken`, every `createRequireAuth`
gate with a repository, and the MFA step-up routes. A source guard in
`account-deletion-revokes-tokens.test.ts` fails if anything but the MCP grant
paths (which pair the watermark with `currentRoles`) reads the watermark on its
own. `identity-e2e.test.ts` holds it over real Postgres.

| checked | result |
|---|---|
| adapter `verifyRequest` / `verifyToken` (data plane, socket `AUTHENTICATE`) | **BUG** — fixed |
| admin gates and the auth routes' live-session guard | **BUG** — fixed |
| MFA step-up (`/mfa/verify`, `/mfa/challenge*` with a pending token) | **BUG** — fixed |
| MCP consent (`verifiedSession`) | **BUG** — a deleted account's session could still consent; fixed |
| MCP refresh, personal API keys, `GET /auth/me` | clean — already refused |

---

## 18. A predicate that discriminates nothing

`isRebaseApiError(error)` — `return error instanceof Error`. Used to guard "is
this operational enough to call a 400?", with a comment above it explaining the
distinction it was drawing. It drew none, so an unreachable database was
reported to callers as a bad request, and a 4xx tells both the SDK and whatever
watches the logs that nobody should retry and the user is at fault.

These survive because the name is read instead of the body. A guard called
`isX(v)` is assumed to answer a question; when its body is `v instanceof Error`,
`v != null`, or `true`, every call site is dead weight that reads as a check.

**Sweep:** read the body of every `is*`/`has*`/`can*` function and ask what it
rejects. Then look at the call sites — a guard that never rejects means the
branch behind it always runs, which is often the bug rather than the guard.

**Watch for the information it needed being thrown away lower down.** This
predicate was crude because `toUserFriendlyError` had already flattened the
Postgres error — SQLSTATE and all — into `new Error(message)` one layer below.
The decision belonged where the evidence was. When a classifier looks
impossible, check whether something upstream deleted what it needed.

---

## 19. Check-then-act, in the thing written to prevent a race

The idempotency store recalled a key, and on a miss did the write and then
remembered it. Two requests carrying one key both missed the recall, both wrote,
and the duplicate the mechanism exists to prevent was inserted anyway. The
`ON CONFLICT DO NOTHING` on the key table protected only its own second row —
and the comment above that clause names the very case that defeats the design:
"two tabs replaying the same key at once".

The tell is a mechanism whose stated purpose is *mutual exclusion* implemented
as a read followed by an unrelated write. Handling the secondary symptom of the
race — here, avoiding a `23505` in the bookkeeping — reads as having handled
the race.

**Fix:** claim before acting, in one statement. `INSERT … ON CONFLICT DO UPDATE
… WHERE <expired> RETURNING` claims a free or expired key and refuses a live
one, so `RETURNING` yields a row exactly when this request owns it.

**Watch for what claiming first introduces.** A claim taken and then not
released strands the key: a write that throws would have every retry refused
until the row aged out, turning one reset connection into a day of failures. A
claim needs a release path on every exit.

---

## 20. A value computed and then discarded

Two bugs found the same afternoon, in unrelated files, both invisible to
reading:

* `useBoardDataController` read `searchStringRef.current` into
  `currentSearchString` at the top of two functions and used it in neither. The
  board took a search term, listed it as an effect dependency — so typing tore
  down and rebuilt every column's subscription — and passed it to none of its
  three queries. Searching a kanban board did nothing but make it flicker.
* `CollectionViewBinding` called `useSlot("collection.error")`, selected the
  first view when a load failed, assigned it to `pluginErrorView`, and rendered
  a hardcoded banner instead. `collection.error` is a declared slot with its own
  props interface and a `@group Plugins` docblock; it did nothing at all.

Neither looks wrong on the page. The code that *does* the work is present and
correct; what is missing is an absence, and absences are what reading is worst
at. A reviewer sees `const currentSearchString = …` and their eye supplies the
use.

**This is exactly what `no-unused-vars` reports**, and it was reporting it the
whole time. The rule is configured, correct, and structurally invisible: it
reports at `warn`, and every `test:lint` script — and CI's own lint step — runs
eslint with `--quiet`, which prints errors only. 3,642 warnings are suppressed
workspace-wide.

**Separate the two things the rule reports.** *"'x' is defined but never used"*
is a stale import or an unused parameter: noise, nothing was computed, nothing
is lost. *"'x' is assigned a value but never used"* is work that was done and
thrown away, and that is the one worth a gate — 785 of the former, 155 of the
latter.

**Sweep:** `eslint <path>` **without** `--quiet`, filtered to
`is assigned a value but never used`. Then read each one and ask what the value
was *for*. Most are superseded leftovers — a `useCallback` replaced by a `Set`,
a constant whose consumer moved — and the honest fix is deletion. The dangerous
minority are a parameter that should have been forwarded, which is class 17
wearing different clothes.

**Do not fix these by renaming to `_`.** That silences the only detector of the
next one. Delete it, or use it.

**Gate it as a ratchet, not a cleanup.** `check:unused` pins the 155 and fails
on the 156th, the same shape as `check:hooks` one rule over. The count was never
the problem; 155 ambient findings make the 156th invisible, which is precisely
how both bugs above survived.

---

## 21. A declared extension point that nothing reads

The most expensive kind of absent code, because it is *advertised*. A slot, an
option, a query parameter — declared in a public type, given a props interface
and a docblock, listed in the reference table beside the ones that work — and
read by nothing. The user writes correct code against a correct-looking API and
gets silence, with no way to tell whether the fault is theirs.

Found in one sweep:

* `?fields=` was applied on two of the four routes that return rows. The two
  subcollection routes parsed it and returned every column.
* `collection.error` — a declared plugin slot with its own props interface —
  was computed into a variable and rendered nowhere.
* `admin: { disabled: true }` reached the table's inline editor and was applied
  to nothing, so the cell stayed typeable.
* `CollectionView`'s `canCreate`, documented as "shows the + button", was
  destructured and never read.
* Seven of the twenty-nine plugin slots are rendered nowhere at all, while
  appearing in the public reference in six languages.

**Sweep by enumerating the declaration, not the implementation.** The
declaration is a list — the keys of `SlotRegistry`, the fields of
`AdminPropertyOptions`, the parameters in the OpenAPI — so walk it and ask of
each entry "who reads this?". Reading the implementation cannot find these:
what you are looking for is the absence of a call site, and absence is what
reading is worst at.

Nested access defeats naive greps. `property.admin?.disabled.disabledMessage`
does not match `admin.disabledMessage`, and a cast — `(collection as
AdminCollection & { formView?: … }).formView` — does not match
`collection.formView`. A zero result is a lead, not a verdict.

**The fix is not always to implement it.** Where a feature belongs is a product
decision; the *silence* is the bug, and it is fixable on its own. Name the dead
entries in a constant, warn when something registers for one — saying plainly
that the gap is in the framework, not in the caller — and mark them in the
reference.

**Gate it in both directions.** `slot-render-sites.test.ts` derives the dead set
by scanning for render sites and fails when it disagrees with the constant: a
newly declared-but-unrendered entry fails until it is admitted, and an
implemented one fails until it is removed. Without the second direction the list
keeps warning about something that has started working, which teaches people to
ignore it. And assert the scan found a plausible number of entries, or a broken
parse passes by comparing two empty lists.

### A hook result delivered as a claim — 2026-09-14

`AuthCollectionResetResult.temporaryPassword` was declared, documented ("If set,
shown to the admin") and read: the reset route put it in the response. What
nothing did was *act* on it. That is this class with a twist, because the value
was not ignored. It was delivered as a claim — "this is the password" — that
nothing had made true. The collection hook's context can hash a password and
cannot store one, so no correct hook could be written, and the documented
example returned one. An admin resetting through it handed out a dead password
and left the old one working.

The fix makes the claim true where it is made: a returned `temporaryPassword`
is hashed and written through `replaceUserPassword` by the route, for both reset
hooks. `password-change-revokes-sessions.test.ts` has one case per hook, and
both fail on the old route with the original hash still stored.

Swept by enumerating every field of every auth hook result and asking who acts
on it:

| declared | result |
|---|---|
| `AuthCollectionResetResult.temporaryPassword` | **BUG** — shown, never written. Fixed. |
| `onAdminResetPassword` → `temporaryPassword` | **BUG** — the same shape. This hook *could* write through `authRepo`; nothing held it to that. Same fix. |
| `invitationSent`, on both reset hooks | clean — a report of what the hook did, passed through |
| `AuthCollectionCreateResult.temporaryPassword`, `onAdminCreateUser` | clean — the hook writes `values.passwordHash` itself, as its doc requires. Nothing checks the two agree. |
| `hookHandledEmail` / `invitationSent` from a create hook | **BUG** (class 42) — the REST data path (`api-generator.ts`) honoured them. `POST /admin/users` read neither, so with email configured it sent its own invitation after the hook's and dropped the hook's `temporaryPassword` from the response. Fixed in 8c5a265d8: both create doors call `completeUserCreation`. See class 42's 2026-09-14 entry. |

---

## 22. A dynamic write from a data-derived key

`setIn(values, path, value)` writes a form field at a dotted path. Nothing
stopped the path from naming the prototype chain:

```
setIn({}, "__proto__.polluted", "x")   // every object in the process gains it
setIn({}, "constructor.prototype.y", "x")
setIn({}, "__proto__.0", "x")          // and every array gains [0]
```

`res["__proto__"] = …` is a setter for the object's prototype, not an own
property, so the write leaves the object entirely.

The keys are the point. A path here is a property key, and for a map property —
or a column mapped out of an imported CSV — property keys are *data*. The rule
is that any `obj[key] = value` where `key` came from outside the program is this
class, whether or not the surrounding code looks like parsing.

**What made it exploitable is worth studying, because it looks like the
opposite.** Two copies of this function exist. The one in `@corabase/utils`
survives the write by accident: its `clone` always spreads into a fresh object,
so `clone(Object.prototype)` is a copy and the write lands there. The form
engine's `clone` carries an extra branch — *preserve class instances, don't
spread them* — which returns `Object.prototype` **itself**, since its prototype
is `null` rather than `Object.prototype`. A defensive special case, added to
protect `EntityReference` and `GeoPoint`, is what converted a contained write
into global pollution.

**Sweep:** every `obj[expr] = …` and every `delete obj[expr]` where `expr` is
not a literal. Then ask where the key comes from — a property name in a config
is still data if the config is generated by introspection or edited in a UI.
Grep for `setIn`, `deepSet`, `assignPath`, `merge`, and anything taking a
`path: string`.

**Refuse, do not sanitise.** Stripping the segment writes the value somewhere
the caller did not ask for. Returning the input unchanged is the same no-op the
function already performs when the value has not changed.

**Close the read too.** `getIn(x, "constructor.prototype")` returning
`Object.prototype` is how a polluted value is read back out and rendered, and it
is the half that survived in the copy whose write was safe.

**The sibling the first sweep missed** is the one the paragraph above names out
loud: *a column mapped out of an imported CSV*. `unflattenObject`
(`packages/cms/src/data_import/utils/transforms.ts`) turns the header row of an
uploaded workbook into nested objects one dot-segment at a time, with no guard —
so a column headed `__proto__.polluted` wrote onto `Object.prototype` for the
life of the admin tab, and `constructor.prototype.x` threw `Cannot assign to
read only property 'prototype'`, which the user saw as an unreadable file. It
was the only copy whose keys are attacker-supplied **by design**, and it was
missed because the sweep grepped for the function names (`setIn`, `getIn`,
`mergeDeep`) rather than for the shape. Its three neighbours in the same
pipeline — `mapJsonParse`, `flattenEntry`, and the header loops in
`file_to_json.ts` / `csv.ts` — all write `obj[header] = …` and all needed the
same refusal.
---

## 23. A platform limit that clamps instead of rejecting

`setTimeout` stores its delay in a 32-bit signed integer. Hand it more than
2,147,483,647 ms — about 24.8 days — and Node does not throw and does not wait:
it clamps the delay to **1 ms** and fires immediately. The only signal is a
`TimeoutOverflowWarning` on stderr, which in GKE is scraped as `ERROR` severity,
so the first thing anyone hears is an alert about "application errors" from a pod
whose own logs say `INFO`.

The cron scheduler had a floor on its delay — `Math.max(rawDelay,
MIN_SCHEDULE_INTERVAL_MS)`, added to stop tight loops — and no ceiling. A monthly
job (`0 4 3 * *`) computes its next slot ~30 days out for most of the month, so
it overflowed, fired at once, lost the claim race against the row it had itself
just inserted, logged *claimed by another instance*, rescheduled, and overflowed
again: **112 iterations a second, indefinitely**, 1.9 GB of logs a day and a
`cron_claims` INSERT per iteration. It survived pod restarts, because the claim
that made it skip is a persistent row. A monthly cron is not an edge case; the
overflow window covers most of every month.

The tell is **arithmetic reaching an API with an undocumented range**. A floor
without a ceiling is the specific smell: someone already knew the input was
untrusted and bounded one side of it.

**Sweep:** grep for `setTimeout`/`setInterval` whose delay is an expression
rather than a literal — `grep -rn "set\(Timeout\|Interval\)(" --include=*.ts |
grep -v "[0-9]_\?[0-9]*)"`. For each, ask what the largest value the expression
can produce is, not what it usually produces. Same question for `setSeconds`,
array pre-allocation, and anything typed `int` on the far side of a driver.

**Watch for:** the clamp being only half the damage. Firing early is recoverable;
what made this permanent is that the early fire **claimed the slot**, and claims
are forever, so the real run would have been skipped when it finally came due —
a silent data-staleness bug outliving the noisy one. Any guard that records
"this was handled" must be reached only on the path that genuinely handled it,
and a wall-clock check is cheap next to a timer you cannot trust.

---

## 24. Work that grows faster than the input

A caller sends a few hundred bytes and the process spends a minute on it. Three
in one sweep, all reachable from a query string:

* **`?title=like.%25%25%25…`** — `%` becomes an unbounded quantifier, so a run
  of them is adjacent quantifiers, and on a subject that does not match the
  engine tries every way of splitting the subject between them. Fourteen `%`
  against a forty-eight character value: **87 seconds**. In the browser that
  freezes the tab; in the Mongo driver the expression goes to the database as
  `$regex`, so it is a database thread.
* **`?or=(or(or(…)))`** — a recursive descent parser with no depth limit,
  reaching `RangeError: Maximum call stack size exceeded`, and quadratic below
  that because each level rescans the string it was handed.
* **a token lifetime past 24.8 days** — not superlinear but the same family: a
  value from outside decides how much work happens, and nothing bounds it.
  (That one is class 23.)

**The question is not "how long does this take?" but "what is the worst input
of this size?"** Every one of these is instant on the inputs anyone tries by
hand. The tell is a *transformation from user input into a program* — a regex, a
parse tree, a query — where the input controls the program's shape rather than
just its values.

**Sweep:** `new RegExp(` with a non-literal argument, then ask whether the
argument can contain two adjacent quantifiers. Every recursive function whose
input is a request field. Then any loop whose bound is a length rather than a
constant.

**Do not accept "the HTTP layer stops it" as the bound.** Node's 16 KB header
cap is what keeps the nesting parser below a stack overflow today. That is a
default on a different component, changed by one flag, and it is not a fact
this parser knows.

**Prefer normalising the input to rejecting it, where the semantics allow.** A
run of `%` means exactly what one `%` means, so collapsing it is free and
nothing is refused. Nesting depth has no such collapse, so it is a 400 — and
the message says which parameter, because a `RangeError` about the call stack
tells the caller nothing about their filter.

---

## 25. A floating layer painted under the thing that opened it

A dropdown, popover or tooltip is portalled out of the DOM subtree it belongs to
and re-attached at the document root, where it is a *sibling* of every dialog and
sheet rather than a child of one. Its stacking is then decided by `z-index`
against those siblings, and any value below theirs puts it behind the overlay.
The element is in the DOM, `visibility: visible`, correctly positioned, and
completely invisible and unclickable.

The overflow menu in the entity identity bar carried `z-30`; `Dialog`'s container
is `z-50` and `Sheet` is `z-45`+. So the three-dot menu did nothing in dialog mode
and in the side panel, while working in full screen — where there is no overlay to
lose to. Radix compounds it: `PopperContent` reads the computed `z-index` off the
content and copies it onto the wrapper it portals, so the one class governs both.

**Sweep:** for every portalled floating component, compare its `z-index` with the
overlays it can be opened from. `grep -ln "Portal" packages/ui/src/components/*.tsx`
then read the z-index out of each. The survey found `Menu` at 30, `Popover` at 40
and `MenubarContent` with **none at all** (so, `auto`), against `Select`,
`Tooltip`, `MultiSelect`, `Dialog` and `Sheet` already on 50. The three low ones
were the three that were broken.

**Watch for:** the absent case being the worst one. A missing `z-index` reads as
"no opinion" and is easy to skip while auditing numbers, but it resolves to `auto`
and loses to *everything* positioned. And prefer one shared tier over a ladder:
peers on the same `z-index` stack by mount order, which is already the right
answer — a menu opened from a dialog mounts after it, and a dialog that menu opens
mounts after them both. A ladder has to be re-derived every time a layer is added,
and the stacked-sheet case (`45 + index * 10`) climbs past any fixed value chosen
for the menus.

---

## 26. A flag written and read in one event, through a closure older than the write

`setState` during an event handler does not change anything the handlers already
captured. If the same event then invokes a callback that was built in an earlier
render, that callback reads the **previous** value — and if the flag is written
only from the same button that triggers the read, it is never observed on the
click that set it. It is observed on the *next* one, which is what makes this look
like an intermittent bug rather than a deterministic one.

"Save and close" set `pendingClose = true` and called `formContext.submit()` in
one handler. The form's `onSaved` — captured before that render — read
`pendingClose` as `false`, so the record saved and the panel stayed open. The flag
stayed raised, so the *following* save closed the panel. Both halves are the same
defect, and the second half is worse: the panel closed on a save nobody asked to
close it on.

**Sweep:** find state whose only reads are inside callbacks rather than in JSX.
For each `useState` in a controller or context, ask whether any consumer reads it
outside a render — an `onSaved`, an `onSubmit`, a promise `.then`. Those are refs
misspelled as state. Rendering from the value is what makes it state; nothing
rendered `pendingClose`.

**Watch for:** the flag left raised when the action it was set for never completes.
Once the read is fixed the leak becomes reachable, because a stale `true` now
actually fires. Lower it where the operation settles, not only where it succeeds —
`Promise.resolve(submit()).finally(...)` — or a rejected validation leaves a
"close after save" armed for whatever saves next, including a keyboard ⌘S.

---

## 27. One list, two meanings — a toolchain that reads "everything declared" as "everything I own"

A directory holds every collection a project declares, whatever engine serves
it: that is what `dataSource` routing is *for*. Every stage of the SQL toolchain
read that directory as "the tables". So a Firestore collection declared next to
the Postgres ones got a `pgTable` in the generated schema, a `CREATE TABLE` and
RLS policies at boot, and an entry in the `db push` include list — while the app
went on reading its documents from Firestore, and `corabase doctor` reported the
untouched store as drift.

The symptom that surfaced it was the mildest one: `corabase dev` printing "your
schema may be out of sync, run `corabase schema generate` / `corabase db push`" every
time a `collections/firestore/exercises.ts` was saved. Advice that is wrong on
every edit is worse than none — the same box is the only warning for the Postgres
collection next to it, where it is real.

**Sweep:** for each generator, ask what subset of its input it is entitled to.
`grep -n "for (const collection of collections)"` across the engine-specific
package, and check each entry point takes the filter rather than trusting its
caller. The filter belongs at the exported boundary, not in the caller: these
functions have four callers each (generate, push, boot, doctor) and a rule
applied in three of them is a rule that does not exist.

**Second instance (2026-08-26), `rollbackDeployment`.** It restores a tenant by
finding the newest ReplicaSet whose pod template differs from the current one —
out of `listNamespacedReplicaSet({ namespace })`, every ReplicaSet in the
namespace. A split tenant runs three Deployments in one namespace, their
templates always differ, and the newest belongs to whichever unit deployed last.
So rolling back the api unit would have restated the *worker's* pod template onto
it: the API replaced by a process that serves no HTTP, by the operation whose
whole purpose is restoring a working state. Same question as the sweep above —
what subset of this list am I entitled to — with the same answer: filter at the
read, on `ownerReferences`. It had never fired only because rollback and split
tenants have not met in production.

**Watch for:** the include list. Most of the outputs here were inert — an empty
table nobody writes to. The exclude list `db push` builds is the inverse of the
include list, so a name wrongly *included* is a name Atlas is allowed to **drop**:
a Firestore collection called `exercises` removed a real, unrelated
`public.exercises` table's protection from the next auto-approved push. When a
filter is wrong in one direction the blast radius is waste, and in the other it
is data loss — find out which one you have before deciding it is cosmetic.

**Watch for, too:** the fallback direction, and it is not the same at build time
and at run time. Boot can resolve a collection's engine exactly, because it holds
the initialized data sources; the CLI cannot evaluate the project's backend and
has to read the declaration. Unknown there means "assume SQL": generating a table
nobody writes to is recoverable, silently not generating one the app serves from
is not.

---

## 28. Two navigations for one action, and nothing decides which one lands

One event, two pieces of code that each believe they own where the app goes
next. A component navigates as part of finishing its own job — a post-save
`replace` from `…/edit` onto the record's URL — and in the same handler a
caller-supplied callback navigates somewhere else entirely, because the user
asked to close. Both calls run. Only one destination survives, and which one is
not written down anywhere: it is decided by the order two statements happen to
appear in, across two files that were not written as a pair.

Adding a close button to the split view's edit form landed exactly there. The
form's `onSaved` ran the layout's post-save navigation *and* the close
navigation. The record saved and the panel stayed open. Deferring the close by
one tick fixed it, which is the tell — a fix that only changes *when* a call
happens is a fix to an ordering nobody had chosen.

**Do not assume the router drops one.** The reflex explanation — "the second
navigation arrives while the first is still settling and is silently ignored" —
is wrong for react-router 8, and it is worth knowing which way round it is
before writing a fix that depends on it. Pinned in
`packages/cms/test/components/router_two_navigations_one_handler.test.tsx`:
against a data router (`createBrowserRouter`, which is what the app boots), the
**last call wins** in every shape — push after replace, push after push, `-1`
after replace, replace to the URL you are already on, both from an async
continuation, with an unsaved-changes blocker mounted. So the failure is not a
dropped call; it is the *wrong* call being last. Deferring works because it
moves the close to the end, not because it gives the router room.

**Sweep:** not "two `navigate()`s in one function" — grepping `navigate(` misses
the case twice over. The second navigation is usually a *callback* whose body is
in another file, and the first is often a controller method that never says the
word. Ask instead: for each handler, how many of the things it calls are allowed
to change the URL? Count `navigate`, every controller method that wraps it
(`sidePanelController.replace`, `sideDialogsController.close`,
`urlController.navigate`), and **every caller-supplied callback**, which is
allowed to do anything. Two or more is the smell; the ordering between them then
has to be deliberate and commented, or collapsed to one.

The sweep of `packages/cms/src` found one live sibling and one seam.
`SidePanelBinding.onUpdate` reached three — `props.onUpdate?.()`, then a
`replace` or `closeEditView()`, then `closeAfterSave()`. Its "save and close"
path worked only because the close happened to be last; the reference picker's
path is the same three in the *other* order, so the close lost. It now raises
exactly one panel navigation — closing wins by construction, because moving a
panel to an address it is about to leave has no other effect than fighting the
close — and calls the opener's `onUpdate` last, so the opener's own navigation
is the final word. `packages/app/src` is clean by construction: it contains no
`navigate` call at all.

**Watch for:** a caller-supplied callback counting as a navigation. `onUpdate`,
`onSaved`, `onClose`, `onEntityClick` — a component cannot see what these do,
so a handler that invokes one and then navigates has *already* raced, whether or
not today's callers navigate. `EditViewBinding.onSaved` fans out to two of them
(`onSaved` and `formProps.onSaved`) with no in-repo caller for the second; that
one is unreachable today and reachable by anyone embedding the panel.

**Watch for, too:** the pair that no longer refers to the same thing. Two
navigations for one action tends to come with two *stack* operations, and the
second was written assuming the first had not run. In the reference picker,
`close()` pops the top panel and the `replace()` after it then wrote into the
slot below — so the panel the user asked to close stayed open and the one they
came from was destroyed. Reordering alone would have left that half standing,
which is why the fix removes the pairing instead: the handler either closes or
replaces, never both. Two *closes* in one tick are fine and are now relied on —
they pop two panels, because each reads a ref the previous one already wrote.

---

## 29. The fallback branch that stubs out the contract the primary one honours

One operation, two implementations chosen at runtime: a live one and a one-shot
one. The live implementation returns a real teardown, and everything downstream
is written against that — a `useEffect` cleanup, a `cleanupSubscription()`, a
ref holding "the current unsubscribe". The one-shot implementation returns
`() => {}`, and every one of those mechanisms goes on calling it, getting
nothing, and reporting success.

The contract is satisfied by the type and not by the behaviour, which is why it
survives review: the signatures match, both branches return a function, and the
call sites are identical. What differs is that one of them can actually stop
something.

`useCollection`, `useFetch` and `useRelationSelector` each had this pair. The
live branch (`accessor.listen` / `listenById`) unsubscribes on cleanup; the
fallback fired a promise and returned an empty function. The effects' own
dependencies — the search string, the filters, the sort, the page, the entity
id — all change while a request is in flight, so the surviving result was
whichever response the server happened to finish last, and responses do not
come back in the order they were asked for. Typing into a collection search
could settle on the results for a prefix of what you typed, with the spinner
already cleared and nothing to indicate it.

**Sweep:** grep the stub, not the concept — `return () => {}` and
`= () => {}` in any position where a caller will hold the result as a
cancellation. Four in the workspace, three of them this bug. Then read *both*
sides of every branch that returns a teardown and ask what the empty one was
supposed to stop.

**Watch for:** which branch the deployment actually takes. Both live methods
here are assigned under `if (ws)` — the client defines them only when it has a
websocket — so the guarded path is the one that runs in development and the
stubbed path is the one that runs anywhere realtime is off. The safer-looking
half of the code is the half that gets exercised; the fallback is reached by
the configurations least likely to be tested, which is the same reason it was
written more carelessly.

**Watch for, too:** a promise is not a subscription and cannot be made into
one. The fix is not to find a cancel method — it is for the cleanup to *disown*
the result (`let cancelled = false` … `if (cancelled) return`). The request
still completes and its answer is still paid for; what changes is that it is no
longer allowed to write into a slot that has moved on.

### The same shape in the entity form — 2026-09-13

`EditViewBinding` chose between the record form and a collection's `formView`
Builder. The form branch hands out a live `FormContext`; the formView branch had
no form, so it handed the Builder the read-only stand-in the view keeps for tabs
that are still loading — the same type, with `setFieldValue`, `save` and
`submit` throwing. Builders compiled against it, and the app that found it had
tests passing a writable fake. In production every keystroke was dropped and
there was no Save. A placeholder for "not ready yet" had become permanent,
because the branch that would have made it ready was the one not taken.

The stand-in also said `disabled: false` — the one field a Builder reads to
decide whether to offer controls — while refusing every write.

**Sweep:** `createFormexStub` and hand-built `FormContext` literals across
`packages/*/src`. Three: the detail view's (permanent by design, and
`disabled: true` — clean), `PopupFormField`'s (built on a real formex — clean),
and this one. The Builder now renders through the form, which already took a
`Builder`. Guard: `packages/cms/test/components/form_view_builder_live_context.test.tsx`,
rendered down through the real form, because a fake context is what hid it.

---

## 30. A claim on a shared input that the mechanism cannot actually make

A component knows it is sharing something global — a key, a scroll container, a
drag — and writes the line that claims it. The line is real, the API exists, and
in the position it was written from it does nothing at all. Nothing throws,
because the call is valid; it simply governs a different axis than the one the
author needed.

Escape in the panel: `EntityInspector` claimed the key with `stopPropagation()`
from a `window` listener, while the split view held its own `window` listener
that closes the record. `stopPropagation` governs an event's travel *between*
elements and says nothing about the other listeners on the element it is called
from, so both ran — and pressing Escape to dismiss the inspector navigated the
whole record panel away with it.

The sibling half is worse: `stopImmediatePropagation` *would* have stopped it,
and would still have been wrong, because same-element listeners run in
registration order and the layer that opens later registers later. A component
that only exists while it is open can never claim a key from a component that
has been mounted since the route loaded. Precedence that depends on mount order
is not precedence.

**Sweep:** for every global listener, write down the *element* and the *phase*,
not just the event. `grep -n 'addEventListener("keydown"' -r` gave nine in the
panel across `window` and `document`, capture and bubble. Owners on the same
element in the same phase cannot arbitrate between themselves at all; a capture
listener on `document` runs before every bubble listener on `window`, and there
`stopPropagation` is sufficient and mount-order-independent. That is the idiom
the relation and user selectors already used, so the fix was to stop inventing
a second one. Pinned in `escape_key_ownership.test.tsx`.

**Watch for:** the ad-hoc precedence rule that is already there. The split view
skips its Escape handling when `document.querySelector('[role="dialog"][data-state="open"]')`
matches — a real rule, hard-coded, and silent about every overlay that is not a
Radix dialog. The inspector is `role="complementary"`, so it was invisible to
the one guard written to protect it. A precedence rule expressed as a selector
against someone else's markup only covers the cases its author could enumerate.

**Watch for, too:** proving the mechanism before fixing the instance. The first
harness written for this dispatched the event on `window`, where the event's
path is one element long and never reaches `document` — every capture listener
in the app looks dead under it, and the "fix" it endorses is the wrong one. A
keystroke targets the focused element. Test the propagation path you actually
have.

**Then the selector failed exactly as predicted (2026-10-01).** A kit `Menu` is
`role="menu"` and a `Select` list `role="listbox"`: Escape to dismiss either
inside the split record view closed the record too, and the inspector's
document-capture listener — registered when it opened, before the dropdown —
ran ahead of the dropdown's and closed itself as well. The rule now is one
property of the event rather than a list of markup: **a handler that acts on a
key calls `preventDefault()`; a global handler checks `isKeyHandled(event)`
(from `@corabase/ui`) first and does nothing if it is true, and listens in the
bubble phase.** Every Radix layer already claims the Escape it consumes that
way, from `document` in the capture phase, so it has run before any bubble
listener whatever the mount order. Shortcuts other than Escape follow focus: a
key whose target is inside a dialog, menu or list is that layer's. Pinned in
`escape_yields_to_open_layer.test.tsx` and the last case of
`escape_key_ownership.test.tsx`; the rule is in `.agent/workflows/ui-components.md`.

---

## 31. A quantity read from outside, parsed but never checked

`parseInt`, `parseFloat`, `Number` and `JSON.parse` all answer *something* for
input they cannot read: `NaN`, or a value of the wrong shape. None of them
throws, so the check has to be written, and it is the kind of line that reads
like noise next to the parse that "obviously" worked.

Three properties make this class worth sweeping as one rather than fixing one at
a time. The input is almost always **aged** — a port file, a `localStorage`
entry, a spreadsheet column, a query parameter — so it was written by something
that is no longer running and no longer agrees with the reader. The failure is
**silent**, because `NaN` and `undefined` flow onward and fail somewhere else.
And the sites come in **pairs**, one checked and one not, because the check gets
written the first time somebody is bitten and not propagated to its twin:

| checked | its unchecked twin |
|---|---|
| the dev-server port *file* — range-checked, with a test naming "0", "-1", "65536", "not-a-port" | `process.env.PORT`, one line above, straight to `parseInt` |
| `SplitListView.getSavedPanelSize` — `!isNaN(val) && val > 0 && val < 100` | two other stored pane sizes, bare `parseFloat` |
| `?where=` — malformed is a 400, and the docblock says why | `?orderBy=`, six lines below, whatever `JSON.parse` returned |
| the `vector` import branch — empty string to `null`, NaN to a default | the `number` import branch, twelve lines below, bare `Number` |
| `rebase_sql_tabs_*` read inside a `try` | the *same key*, read again in a `useState` initializer |

**Sweep:** `grep -rnE "parseInt\(|parseFloat\(|Number\(|JSON\.parse"` and, for
each hit, ask what the function returns for input it cannot read and whether the
next line can tell. Then look for the sibling: the same value read somewhere
else, the same parameter parsed by the neighbouring branch.

**Watch for:** `Number("")`, which is `0` and perfectly finite. It is the one
value in this class that survives an `isFinite` check, and it turns "nobody
filled this in" into a real quantity — a zero price, a zero quantity, a pane
sized to nothing. `GeopointFieldBinding` carries a comment about exactly this;
the importer did not.

**Watch for, too:** a parse in a `useState` initializer. It runs during render,
so what it throws takes the view down — and the value that threw is still in
storage on reload, so the view stays down. That is the difference between a bad
value and a bricked screen, and it is why the fix is a helper that cannot throw
rather than a `try` at each site.

---

## 32. A portalled layer that escapes a modal's scroll lock

The sibling of class 25, through the same seam and with a different symptom. A
modal — `Dialog`, `Sheet` — wraps itself in `react-remove-scroll`, which adds a
`wheel` listener on `document` and calls `preventDefault()` on every event whose
target is not inside the lock or one of its declared shards. So a popup portalled
to `document.body` while a modal is open is *outside* the lock: it opens, it is
positioned, it is clickable, arrow keys move through it — and the wheel does
nothing. Dragging its scrollbar still works, which is what makes the report
"scrolling is broken sometimes" rather than "the dropdown is broken".

The repo already had the answer: `PortalContainerContext`, which a modal supplies
and every popup reads to portal *inside* the lock. `Sheet` supplied it; `Dialog`
did not, and `RelationSelector` and `UserSelector` ignored it either way —
`const portalContainer = document.body`, under a comment saying "use Sheet portal
container if available". So the relation picker was unscrollable in every dialog
and every side panel, and everything else was unscrollable in dialogs only.

**Sweep:** `grep -rn "document.body" packages/*/src --include=*.tsx` for portal
targets, and check each modal actually *provides* a container as well as
consuming one — `usePortalContainer` without a matching `PortalContainerProvider`
around its own content is a modal that only forwards someone else's host.

**Watch for:** a host that is inside the lock but *behind* the paper. Fixing the
scroll by portalling inward walks straight into class 25 — the paper carries
`z-60`, the popup `z-50`. `Dialog`'s host is `relative z-70 w-0 h-0`: positioned
and stacked so it wins, sized to nothing so it changes no layout.

**Watch for, too:** the global stylesheet that decides *which* element scrolls.
`useInjectStyles` writes to `document.head`, so a rule keyed on a bare
`[cmdk-group]` from one component governs every cmdk list on the page. `MultiSelect`'s
`max-height: 45vh` was landing inside the relation and user pickers, which set
their own height on the list — two nested scroll containers of near-identical
height, so the outer one never overflowed and the infinite-scroll listener bound
to it never fired once.

---

## The discipline

When you find a bug:

1. **Name the class** before fixing it. "Empty user table admits the first
   registration" is a one-line fix. "Zero-state of a counted resource" is a
   half-day sweep that closes the next five.
2. **Sweep for siblings** using the recipes above, and write down what you
   checked *and found clean* — that is what stops the next person re-running the
   same search.
3. **Fix the class, not the instance.** One predicate, one implementation.
4. **Gate the class, not the bug.** Pin agreement or invariants, not the specific
   input that failed.
5. **Prove the gate fails.** Break the fix on purpose and confirm the new test
   goes red. Every gate added in this repo's recent history was verified that way,
   and one of them — an RLS probe — was found to be vacuous precisely because
   nobody had.

### Last sweep — 2026-07-28

Triggered by `732d0b6` (empty user table admits the first registration).

| checked | result |
|---|---|
| `getCapabilities()` vs `/auth/register` | **BUG** — missing the kill switch, and it is the live handler. Fixed. |
| `disableSelfRegistration` plumbing | **BUG** — never reached the adapter, so unreachable in production. Fixed. |
| `passwordReset` capability vs `/auth/forgot-password` | clean — both read `isEmailConfigured()` |
| `magicLink` capability vs magic-link routes | clean — route guards on the same predicate |
| API-key permission guard on an empty list | clean — fails closed by construction |
| `assertKnownWriteFields` on a collection with no properties | clean — documented, and deliberately not read as "deny all" |
| aged-database upgrade path | **UNCOVERED** — no test existed. Added. |
| empty-database first-run path | **UNCOVERED** — no test existed. Added. |
| `harness preflight` migration-order, merge-safety half | **BUG** (class 4) — had never run once. Fixed. |
| every saas gate | **UNCOVERED** — 1606 backend and 685 frontend tests ran in no pipeline. Added. |

The migration-order finding is worth repeating, because it is class 4 in its
purest form. The check reads `saas/backend/drizzle/meta/_journal.json` and
compares it against main, and `saas/` is gitignored in the monorepo and is its
own repository — so `git show <base>:saas/backend/...` at the monorepo root fails
with "exists on disk, but not in HEAD". `sh` swallows that to `""`, the
comparison returned null, the loop was skipped, and the summary line still read
*"strictly ordered, including against main"*. The half that had never run is the
half the check exists for: a lone journal is trivially monotonic, and two
branches racing is the entire failure mode. A green line for work that never
happened, in a gate written specifically to stop a class of silent skipping.

### Last sweep — 2026-07-31

Triggered by a release-readiness pass over the four paths a 0.13 has to keep
working: `init → dev → admin`, self-host, local → cloud, and the client SDK.

| checked | result |
|---|---|
| admin-panel Playwright suite on an **empty** database | **BUG** (class 1) — `globalSetup` waited for a "Sign in with email" button that first-run never renders, failing all ten tests at once. It passed locally only because a developer's database already has the demo user. Fixed, and it now drives the bootstrap form, so first-run is covered. |
| `client.close()` releasing every handle it claims to | **BUG** — released the socket, channels and offline manager, never the scheduled token refresh. Any signed-in Node script hung forever after closing. Fixed; pinned by `client-close.test.ts`. |
| `db push` advice when the atlas binary is missing | **BUG** (class 5) — the suggested command reproduces the state it is meant to fix. Fixed. |
| OSS → cloud breakage detection | **PARTIAL** — saas CI is the only gate on the seam and ran solely on saas's own pushes, so a change merged here is invisible until somebody happens to push there. Added a nightly to saas CI. Deliberately *not* a push-triggered dispatch from this repo: that needs a token with write access to the private repo stored in the public one, and it buys hours of latency against a backstop that already exists — the deploy path builds saas, so the seam cannot break a release silently. |
| end-user auth → RLS → storage → realtime via the SDK | **UNCOVERED** — every tier was tested and their composition was not (client tests mock the transport, `rls-enforcement` has no HTTP, the BaaS e2e uses a service key and so never exercises RLS). Added `client-sdk-e2e.ts`. |
| bundle format / runtime contract / auth schema versioning | clean — all three are stamped, checked, and fail loudly. Written up in `docs/compatibility.md`. |
| `cli-init-e2e` installing from real tarballs | clean — it packs and installs real tarballs, not workspace links |
| undeclared runtime dependencies | clean — `pnpm check:deps` green |
| `AUDIT-2026-07-28` finding A ("21 Playwright tests") | **STALE** — it is 10; the count came from grepping `test(` textually. Corrected. |
| every other user-facing message naming a command (class 5 sweep) | `google-auth-library`, `nodemailer`, `@google-cloud/storage`, `ts-morph` — all advise `pnpm add`, and none of the four declares an install script, so the advice does resolve the state. Clean. The `rebase …` suggestions in `doctor.ts`, `policy-drift.ts`, `bundle.ts` and the cloud commands all name a command that changes the state that produced them. Clean. |
| `init.ts` ts-morph advice | **BUG** (class 5, milder) — said `npm install` inside what is always a pnpm workspace, where npm rewrites `node_modules` into a layout pnpm then disagrees with. Advice that damages the project. Fixed. |

Two of these are the same shape as the migration-order finding above: a gate
that exists, is correct, and never runs. `saas` CI could not see this repo's
commits, and the Playwright suite could not survive CI's database. In both cases
the work had been done and the wiring had not, which is cheaper to find by
asking "when does this actually execute?" than by reading the assertions.

### Last sweep — 2026-08-01

Triggered by a mutation-testing campaign over every package, and a read of all
402 test files. Mutation scores at the start (comment-masked, sampled):
`common` 72%, `client` 59%, `server-postgres` 48%, `inference` 40%,
`server-mongo` 37%, `cli` 31%, `server` 33%, `admin` 12%.

| checked | result |
|---|---|
| `requireAuth` on the Postgres and Mongo sockets | **BUG** (class 10) — an explicit `requireAuth: true` resolved to `false` without a local `jwtSecret`, marking every connecting client authenticated. Both fixed, fail closed, warn at boot. |
| `DatabaseAdapter.initializeWebsockets` arity vs `BackendBootstrapper` | **BUG** (class 11) — four parameters against five, so the AuthAdapter was dropped and secure-by-default was lost through `createPostgresAdapter`. Fixed and pinned. |
| Mongo `clientSessions` map | **BUG** — module-level, shared by every socket in the process; two servers read each other's sessions. Scoped to the factory, as Postgres already was. |
| `parseSubPath` and a literal `undefined` segment | **BUG** — `/authors/123/undefined/posts` was answered with `/authors/123/posts`. Now 404. |
| `S3StorageController.deleteObject` on a missing key | **BUG** — 200 on AWS, 500 on MinIO/Ceph. Idempotent now, matching the local controller. |
| `Bearer` scheme case-sensitivity | **BUG** — against RFC 7235 §2.1; `bearer` was a 401 indistinguishable from a bad token. Fixed. |
| client `where: { f: ["==", undefined] }` | **BUG** — serialized to `f=eq.undefined`, a search for the literal string. Now refused, because silently dropping the condition returns the query *unfiltered*. |
| `count()` forwarding `include` | **BUG** — a non-matching join drops rows, so the total disagreed with the `find()` it describes. |
| enum labels in generated DDL | **BUG** — interpolated unescaped, and emitted twice for two collections on one table. Both fixed. |
| `singularize("knives")` | **BUG** — `"knif"`, and `archives → archif` with it. Closed f/fe map. |
| `getInferenceType(null)` | **BUG** — `"map"`, disagreeing with `inferTypeFromValue` on the same value (class 2). |
| `buildPropertiesOrder` | **BUG** — overwrote the caller's order and sorted it in place. No internal callers. |
| `fromSerializableCollectionConfig` relations | **BUG** — rebuilt property thunks but not the collection-level array; imported tables threw "target is not a function". |
| `<Alert severity="error">` | **BUG** (class 12) — a prop that does not exist, silently dropped by React. |
| `VirtualTable`'s generic | **BUG** (class 12) — discarded by `React.memo`; the exported component was not generic. |
| `packages/app/test/components/useBoardDataController.test.ts` | **BUG** (class 3) — never imported the hook, and could not: it lives in `admin`, which depends on `app`. Rewritten in `admin`. |
| `VirtualTable.performance.test.tsx` | **BUG** (class 3) — ~300 lines that never ran; it triggered a `ResizeObserver` the mocked `react-use-measure` never constructs. |
| `reset-password-admin`, `admin-users-ids-lookup` | **BUG** (class 8) — no 401 or 403 at all, so dropping `requireAdmin` passed. |
| `websocket.test.ts` admin gate | **BUG** (class 8) — stubbed the token verifier to return an admin unconditionally, so only the happy path could ever run. |
| `mfa-service.test.ts` | **BUG** — counted calls without reading the statements; dropping `AND uid = …` from a factor delete passed. |
| every method on `DatabaseAdapter` vs `BackendBootstrapper` (class 11 sweep) | clean apart from the fix above — `initializeRealtime` takes a `config` on one side and not the other, but every implementation names it `_config` and ignores it, so nothing is lost. The other seven agree parameter for parameter. |
| every security flag consumed negated (class 10 sweep) | clean — the only `authenticated: !flag` sites are the two sockets fixed here. `resolveRequireAuth`, `openapi-generator`'s `requireAuth ?? true` and the API-key guard all default closed. |
| the HTTP and socket answers to "is auth required?" | **BUG** (class 2 + 10) — two implementations of one predicate, disagreeing in the open direction: with no auth configured, `/api/data` answered 401 while the socket served the same rows. Extracted to `resolveRequireAuth`; both call it, and the tests pin agreement rather than restating answers. |
| test directories invisible to tsc | **BUG** (class 7/12, systemic) — six more packages added to `tsconfig.tests.json`; 47 errors fixed, no `as any`, no `@ts-ignore`. |

The two socket findings are worth keeping together, because they are the same
bug reached two different ways: once by a boolean expression that inverted its
own meaning, once by a type signature that silently ate the argument which would
have made the expression irrelevant. Neither had a test, and the test that
existed for the gate stubbed the verifier so that it could not have failed.

---

### Last sweep — 2026-08-03

Introspection: reading a schema's structure instead of mirroring its tables. The
work was a feature, but it was done against four databases loaded into a real
PostgreSQL server rather than against built fixtures, and every finding below is
something only a real schema produced.

| checked | result |
|---|---|
| every generated collection, put through `ts.createProgram` | **BUG** (class 13) — `icon` and `propertiesOrder` were emitted at the top level of a `PostgresCollectionConfig`, which declares neither. Every file introspection has ever written was a type error, and the admin panel never read either value. Now nested in `admin`, and pinned by compiling the output of four real schemas. |
| a self-referencing foreign key (`northwind.employees.reports_to`) | **BUG** (class 13) — the file imported its own default export: `TS2440`. Both sample schemas that have a manager column hit it. |
| `!extra.includes("min:")` as a "already set?" guard | **BUG** (class 13) — `admin:` ends in `min:`, so every property with an admin block dropped its declared minimum. |
| `information_schema.tables` against a partitioned table | **BUG** — pagila's `payment` is partitioned by month, and every partition was reported as a base table. 70 tables in, 70 collections out, 26 of them `payment_p2022_*` with their own navigation entries. Reads `pg_class` and excludes `relispartition` now. |
| foreign keys on a partitioned table | **BUG** — pagila declares `payment`'s three keys on each partition and none on the parent, so reading `pg_constraint` at face value left the `payment` collection with no relations at all. Attributed to the partition root, deduplicated. |
| `information_schema.constraint_column_usage` for composite keys | **BUG** — reports the cross product of the constraint's columns, so a two-column key comes back as four rows, two of them pairing the wrong columns. Replaced with `unnest(conkey/confkey) WITH ORDINALITY` joined on the ordinal. |
| `array_agg(a.attname)` through node-pg | **BUG** — no parser exists for an array of `name`, so the driver returns the literal string `{a,b}`. Every consumer indexes it as an array and would have failed silently. `::text` added. |
| `film.fulltext` (`tsvector`, NOT NULL, trigger-maintained) | **BUG** — emitted as a required free-text field, so every create through the panel was impossible. Read-only and hidden from the list now, along with generated columns. |
| the name-based `created_at`/`updated_at` check | replaced for classification purposes by "temporal column with a transaction-clock default", which catches pagila's `last_update` and a schema written in any language. The name-based branch stays for `autoValue`, which is a separate question. |
| `identifyJoinTables`, which decided by column name | superseded for the CLI by structural classification: two single-column keys, unique together, no payload, nothing referencing it. `northwind.order_details` has the key shape and three payload columns — the old rule folded it into a many-to-many and dropped price, quantity and discount from the UI. |

### Sweep continued — 2026-08-03, ten more real databases

The first pass ran against three sample databases. Three is not a sample: they
are all small, all normalized the same way, and all written to teach SQL. The
sweep was repeated against every real Postgres schema that could be fetched and
loaded — GitLab (1049 tables), MusicBrainz (374), Discourse (350), MediaWiki
(64), OpenStreetMap (56), Temporal (37), AdventureWorks (68 across five
schemas), plus the original three. Two more bugs, both of which stop a generated
file compiling.

| checked | result |
|---|---|
| foreign key columns not named `*_id` | **BUG** (class 13) — MusicBrainz names every foreign key after the table it points at (`area_tag (area, tag)`), and both columns are in the primary key, so both stayed as properties *and* claimed the relation's key. `area:` was declared twice: TS1117, in 67 of its 339 collections. The existing guard fired only when the stripped name matched the column, which is not the same condition. Now the relation takes the first free key of three candidates, with a numbered tail so it is total. |
| `multiline` / `markdown` on a `body` column | **BUG** (class 13) — emitted at the top of the property, where `StringProperty` declares neither. Six OpenStreetMap tables have a `body` column; the same defect was in the sampled-data inference path, which additionally emitted two `admin: {` blocks in one property when two of its branches fired. Both fixed, and the inference path is now compiled by a test of its own. |
| schemas that declare no foreign keys at all | working as intended, and worth stating: MediaWiki and Temporal declare none, so nothing classifies and every table stays an entity. Structural inference has nothing to read, and inventing relationships from column names is the thing it exists not to do. |
| 1049 tables end to end | clean — 528ms to read the catalog, 99ms to generate, 631 of 1049 tables left in the navigation. |
| five schemas in one database (AdventureWorks) | clean — introspection is per-schema, and each of the five classified independently. |
| duplicate property keys, self-imports, junctions pointing at absent tables, self-owning tables | swept across all ten; after the two fixes above, none. |

### Last sweep — 2026-08-03, the record history panel

Started from "I saved a product and it does not show up in the history view".
The revision was recorded correctly; the panel had no reason to refetch. What
the reproduction walked through found two more.

| checked | result |
|---|---|
| `useHistory`, after a save | **BUG** — refetched on entity id, slug, offset and revert, and nothing else. Save happens from the identity bar *above* the panel, so the panel stays open across it and kept showing the list it fetched when it opened. The save count now joins the entity identity key. |
| the inspector's scrim | **BUG** — `absolute inset-0 bg-black/25` over the whole record, so the first click into the form went to the scrim and closed the panel. A revision list could never be open while you edited the record it belongs to, which is the only time watching it is worth anything. Docked as a flex sibling; both bindings. |
| `/c/products/new` | **BUG** (class 16) — `Database error in "products" [25P02]` rendered as the page. Two defects: an unaddressable id reaching Postgres, and a fallback query re-running inside the aborted transaction. |
| the other four `catch` → `db.select` fallbacks in `FetchService` | same class, same guard. All five rethrow a PG-coded error now. |
| `catch` blocks issuing queries elsewhere in the driver | clean — `PersistService`, `RelationService` and `PostgresBackendDriver` have none. |
| `fetchWithDrizzleQuery` | had the shape, but was **dead** — private, no callers. **Now deleted.** Its one test reached in with `(service as any)`, which is what kept it alive; testing a path nothing runs is worse than not testing it, because the guarantee reads as covered while the path that serves it is not. The assertion it carried — a null relation must stay null, not become `{}` — moved to `row-pipeline-null-relation.test.ts` against `toRestRow`, and was checked by removing the `!== null` guard and watching it fail. |
| `parseIdValues` for numeric keys | already threw, which made `GET /users/abc` a 500 rather than a 404. Both read paths answer "no such row" now, and the two tests that pinned the throw were rewritten to the new contract. |
| whether the uuid check could reject a working app | it could, if taken from `isId: "uuid"` — `getPrimaryKeys` lets the config win over the schema. Read from the Drizzle column type instead (`idCanAddressTable`), and a key the schema does not carry stays addressable rather than 404-ing rows that exist. |
| the gates | broken on purpose, all three times: reverting the identity key reddens 2 of 3 history tests; the id guard and the rethrow have their own. Writing the history test also found that `useHistory`'s fetch callback keys off `apiConfig` identity — a mock rebuilding it per render span 376 fetches before the assertion timed out. Stable in the app, fragile by construction. |

### Last sweep — 2026-08-04, the data path end to end

Started from "no matter where I look I find bugs, or absurd APIs". Followed one
finding — a reactive read that could show stale rows — through every layer it
touched, which turned out to be all of them.

| checked | result |
|---|---|
| `observe()` ordering, without the offline layer | **BUG** — a one-shot `find()` and a socket subscription feed one callback with no ordering guard, so the fetch's older snapshot overwrote a live update that had already arrived. Not narrow: `listenCollection` replays cached rows synchronously to a second subscriber, so a second component watching the same query took that path every time. |
| `observe()`'s documented de-duplication | **BUG** (class 2) — the offline layer de-duplicates, the plain path did not, so every socket tick re-rendered the list. Both key on rows + total now. |
| `listen()`'s pagination metadata | **BUG** — `meta.limit` was `params.limit \|\| 20` against a REST layer that pages by 50; a failed `count()` set `total` to `rows.length`, reporting a 500k-row collection as holding two; and at an offset it claimed a total below the rows already paged past. |
| every `FindParams` field vs. what the in-process accessor forwards | **BUG** (class 17) — `logical`, `page`, and `searchString`-on-count were dropped. `data.posts.where(or(…)).find()` returned every row policy allowed. |
| `limit` reaching the Postgres driver as `undefined` | **BUG** — read as "no LIMIT clause", so an unbounded `find()` selected the whole table into memory while reporting `meta.limit: 20`. The bound the REST layer applies so no read is unbounded did not exist on this path. |
| the four hops between `observe()` and the database | **BUG** (class 17) — `offset` and `logical` dropped at every one, including the server's own stored request, where `offset` was declared in the type and never read. A live list on page three served page one for as long as it stayed subscribed. |
| `createCollectionSubscriptionKey` | **BUG** (class 17) — the de-duplication key was a hand-listed subset, so two subscriptions differing only in `offset` or `logical` collided and the second listener received the first's rows. Derived from the props now. |
| `FetchService.fetchCollection` and `logical` | **BUG** — `fetchRowsWithConditions` below it had always applied the group; it was absent only from the signature, so the only callers who could pass one were those that bypassed the method. |
| what a page is | **BUG** (class 2) — five answers: `DEFAULT_LIST_LIMIT` 50 (REST), `DEFAULT_PAGE_SIZE` 200 (the `iterate()` walk), a second `DEFAULT_PAGE_SIZE` 20 exported by `client`, `?? 20` in the offline manager, and "default: 20" in the published `FindParams` docs. With `offline` on, one `observe()` answered with 20 rows from cache and 50 from the network. One `resolveFindWindow` now. |
| `deriveWebSocketUrl` | **BUG** (class 2) — kept the path of an absolute `baseUrl` and dropped it from a relative one, so one deployment dialled two different sockets depending on how its config was spelled. Off-browser it returned `""`, which the caller read as `realtime: false` — so `channel()` blamed an option the caller never passed (class 5). |
| `baseUrl` already containing `apiPath` | **BUG** (class 5, inverted) — documented as "silently builds `/api/api/…` and every request 404s", and left to runtime. This package's own tests configured it that way twelve times. Warned now, `storageUrlOrigin` with it. |
| `projectResponseFields` keeping the row key | **BUG** — kept the literal column `id`, not the key. `?fields=title` on a collection keyed on `slug` or on `user_id + role_id` returned the unusable row the function's own docblock exists to prevent. All nine of its tests used an `id`-keyed fixture. |
| the rest of the REST layer for the same `id` assumption | clean — the only other literal `"id"`s are the `:id` route parameter, a URL segment name resolved to the real key downstream. |
| `Idempotency-Key` under concurrency | **BUG** (class 19) — recall-then-write is not atomic; two tabs replaying one key both wrote. Claimed in one statement now, with 409 for the loser and a release path so a failed write does not strand the key for a day. |
| `isRebaseApiError` | **BUG** (class 18) — `return error instanceof Error`. It guarded "classify as BAD_REQUEST", so an unreachable database was a 400. Deleted; the driver classifies from the SQLSTATE it already holds. |
| `pnpm typecheck`, `pnpm -r test`, eslint | green throughout — 6,700 tests across 22 packages. |
| `MongoDriver.fetchCollection` / `count` vs. `FetchCollectionProps` | **BUG** (class 17) — eight of eleven fields destructured, and `MongoDataService` had no parameter for `logical` or `offset` at all. `where(or(…))` returned the whole collection, `?offset=` served page one, and `count()` ignored both plus `searchString`. Implemented, forwarded whole, pinned against `mongodb-memory-server`. |
| every `count()` call site against the query it is reported beside | **BUG** ×3 — the count inside `buildRebaseData.find()` passed only `filter`, so a narrowed page carried an unnarrowed total and `hasMore` offered a page that was not there; `usePostgresClientDriver.count` re-listed seven names and dropped `logical`; the REST generator's *nested* `/count` dropped it while its two siblings kept it. |
| every route that returns rows, against `?fields=` | **BUG** — applied on two of four. Both subcollection reads parsed the parameter and returned every column, on endpoints whose OpenAPI lists it first. Invisible because the only coverage called `projectResponseFields` directly, which proves the function narrows a row and nothing about whether a request reaches it (class 3). |
| `buildRoutedRebaseData` | clean — it delegates whole accessors and never re-lists a parameter. |
| `corabase auth reset-password` | **BUG** — looked the user up with `?search=`, an `ILIKE '%…%'` over email **or display name**, took row `[0]`, reset it, and printed the email it had been *given*. `bob@example.com` also matches `robert.bob@example.com`; a display name is user-controlled and unconstrained. `ORDER BY array_length(roles) DESC` puts the most privileged match first, and `limit=1` made the exact match unreachable rather than merely outranked. The command's own direct-DB fallback matched exactly (class 2). |
| the same command's exit code | **BUG** — the fallback ran `process.exit(0)` unconditionally, so resetting a nonexistent address reported success to any script reading `$?`. |
| every `.env` reader in the CLI | **BUG** (class 2) — four: `dotenv` in `start`, a hand-rolled `indexOf("=")` loop in `api-keys`, a one-key regex in `auth`, its own splitting in `cloud env`. `dotenv` is a declared dependency. `export KEY=…` read as unset; `KEY=… # comment` carried the comment into an `Authorization` header and came back 401. |
| CLI telemetry event names | **BUG** — `corabase db <anything>` was recorded as `cli.db_push` and `corabase schema <anything>` as `cli.schema_generate`, so anything counting pushes counted `db restore`. |
| the admin's row count while searching | **BUG** — `EntitiesCount` was given `filter` and `sortBy` but not `searchString`, though the term sits in the same scope and is passed to the toolbar beside it. Its module-level in-flight cache was keyed the same way, so it would also have answered one search with another's total. |
| `useBoardDataController` | **BUG** (class 20) — accepted a search term, re-subscribed every column when it changed, and passed it to none of its three queries. |
| `collection.error` | **BUG** (class 20) — a declared, documented plugin slot, computed and rendered nowhere. |
| every `is assigned a value but never used` in the workspace | **SYSTEMIC** — 155, reported by a correctly configured rule that no pipeline can show, because every lint invocation passes `--quiet`. Ratcheted by `check:unused`. |
| the admin's other 86 discarded values | swept by hand: superseded leftovers, apart from the two above. |

### Sweep continued — the 153 discarded values

`check:unused` produced a list, and the list was worth reading end to end. 88
were in `admin`, 65 elsewhere. The real ones, and — as importantly — what they
were mixed in with:

| checked | result |
|---|---|
| `VirtualTableInput` / `VirtualTableDateField` `disabled` | **BUG** (class 20) — `admin: { disabled: true }` is a public documented option with its own config interface, computed by the table cell, handed down, destructured, and applied to nothing. A `readOnly` property takes a different branch and renders a preview, so only the *disabled* case was live: the cell stayed typeable and the debounced write fired on blur. |
| `CollectionView`'s `canCreate` | **BUG** (class 20) — documented as "shows the + button", destructured with a default of `true`, read nowhere. Not a live permission bypass — the admin gates creation on a different path — but a documented prop of an exported component that did nothing. |
| `SCRYPT_PARAMS` | **BUG**, latent — declared as "recommended values for 2024+" and passed to neither `scrypt` call. Harmless only because they are also Node's defaults, so raising any of them would have read as strengthening password hashing and changed nothing. Passing them needs a cast, which is *why* they were unused. The new risk is the opposite one, so a hash written by the old defaults is now pinned. |
| `useAuthSubscription`'s `authError` | **BUG** (class 20) — every `getUser()` failure caught with "Ignore, user just isn't logged in". True of a 401; not of a 500, a CORS rejection or `Failed to fetch`. `Rebase` renders a full-screen "Error loading auth" view for that field, which was therefore unreachable, and a backend that was down looked exactly like being signed out. |
| `logoutSchema` / `updateProfileSchema` in `auth/routes.ts` | **BUG**, mild — dead duplicates of schemas that live *and are applied* in `session-routes.ts`. Two copies of a validation rule, one unreachable, is a rule that gets tightened in the wrong file. |
| the studio's `SQLEditor` (6 findings) | clean — `setResults`/`setLoading`/`setError` are wrappers the file stopped using in favour of `updateActiveTab` directly, and `STORAGE_KEY_TABS`/`STORAGE_KEY_ACTIVE_TAB` are pre-prefix leftovers; persistence works through `rebase_sql_tabs_${projectPrefix}`. |
| the studio's `StorageView` media detection | clean — shadowed fifty lines later by a version that also matches on file extension, which is strictly better. |
| `useRebaseAuthController`'s `setAuthError` | clean, and worth stating why: `isInitialized()` is constructed with only a `resolve` and can never reject, so the `.catch` beside it is dead. Its `getAuthConfig()` failure *was* swallowed and now warns — not promoted to `authError`, which blanks the whole app and is the wrong response for a signed-in user. |
| `dev-port`'s `attempt`, the admin's `isEntitySelected`, `kanbanEnabled`, `OVERSCAN_COUNT` | clean — superseded leftovers, each replaced by something better a few lines away. |
| destructure-to-omit sites | **false positives** — `const { values, previousValues, ...rest } = props` drops a key on purpose. Marked with a reason rather than cleared by `ignoreRestSiblings: true`, which would have removed 3 findings out of 147 and blinded the rule to a rest-sibling that *should* have been forwarded. |

The ratio is the point: two thirds of the list is dead code, and reading all of
it is how the third that is not gets found. A gate whose output is mostly noise
still earns its keep if the noise is *cheap to classify* — every entry here was
resolved by reading five lines.

| every key of `SlotRegistry`, for a render site | **BUG** (class 21) — 7 of 29 rendered nowhere, while documented in six locales beside the 22 that work. Named, warned on registration, marked in the docs, and gated in both directions. |
| every field of `AdminPropertyOptions`, for a reader | clean, after the `admin.disabled` fix. `clearOnDisabled` is read by `useClearRestoreValue` and `disabled.hidden` by `useColumnsIds`; both looked dead to a naive grep because the access is nested. |
| every field of the admin collection block, for a reader | clean. `formView` looked dead only because it is read through a cast. |
| every query parameter the OpenAPI advertises, against the routes | **BUG** (class 21 + 17) — `limit` declared `default: 20, maximum: 100` against a server that defaults to 50 and clamps at 1000, so a generated client refuses a request the server accepts. The subcollection listing documented four parameters and honours nine. `?or=`/`?and=` are applied on both routes and documented on neither. The two parameter lists were hand-written in two places; there is one now. |
| every flag the CLI's help text names, against what it parses | clean — `--create-db` and `--target-db` live in `backup-cli.ts`, and the rest of the apparent misses are flags inside suggested shell commands (`npm run build --workspace`, `tsx watch --include`, `tar --exclude-from`) or a comment about a flag that was removed. |
| `plugin-insights`, the one shipped plugin | clean — it registers for `home.children.start`, `collection.insights` and `home.card.insight`, all of which render. Notably it does *not* use `dashboard.widget`, which would be its natural home and is one of the seven dead ones. |
| `setIn`/`getIn` in `@corabase/forms` | **BUG** (class 22) — prototype pollution through `__proto__`, `constructor.prototype` and array indices, all three confirmed against the shipped code. Refused now, both directions. |
| `setIn`/`getIn` in `@corabase/utils` — the second copy | **BUG**, read side. The write is contained only because this copy's `clone` differs; `getIn` still handed back `Object.prototype`. Closed both ways so the two agree. |
| `assertRelationsResolve`'s boot error | **BUG** (class 5) — announced "cannot resolve against the database schema" while reading `schema.generated.ts`, and its remedy named a column the 0.12→0.13 rename had removed. Following it turns a recoverable upgrade into a broken config. Names the file now and leads with `corabase schema generate`. |
| `generateTypedefs` and an unresolvable relation | **BUG** — caught with `/* ignore */`, emitting a `Database` type with no relation fields and none of their foreign-key columns, so the user's own code stops typechecking against columns that exist. Warns now. |
| the cron view's three reads | **BUG** — all three discarded their errors, so a failed read looked like a project with no cron jobs. The view's *initial* load already used the snackbar; only the refreshes did not. |
| `emit` in the SDK's auth | **BUG** — an error thrown by the caller's own `onAuthStateChange` handler was swallowed, so a broken handler looked like an event that never fired. The socket in the same package already reported these. |
| every empty `catch` in the workspace | swept — the other forty-odd are `localStorage`, `unlink` on a temp file, and client teardown, each already carrying a reason. |
| every package, for a `test` script | **BUG** — `packages/firebase` is the only one without, and it *has* five tests. `pnpm -r test` walks the packages that define the script, so they were never reported as skipped; they were never reported. Gated by `check:test-scripts`; not wired, because that needs a lockfile change no worktree can verify. |
| the 181 baselined `exhaustive-deps` findings | **not churned**, deliberately. Sampled the 32 whose missing dependency is query-shaped; the two most promising — `useDataTableController`'s `defaultFilter` and `EntitiesCount`'s `filter` — are both correct as written. `defaultFilter` is an inline object at its call sites, so adding it would reset the user's filter on every render, and `filter` is deliberately keyed through a serialised `filterKey`. The repo's own note on this baseline is right: adding the dependency is as often the bug as the fix. |
| every dynamic write in the workspace (class 22, run properly) | **BUG** — 323 of them; 320 accumulate into a local object under keys from a schema or a config. The three that take keys from a *request body* are in the Postgres transformer, and two were exploitable: `JSON.parse` makes `__proto__` an own property, so it passes `hasOwnProperty` and then replaces the row's prototype. `Object.prototype` is safe; the row is not, and `row.isAdmin` answers `true` while `Object.keys` shows nothing. Reachable only where `assertKnownWriteFields` stands down — a collection with no declared properties, or `strictWrites: false` — which are the configurations that trust the body most. |

### Clicking through the running app

Everything above was found by reading. This is what an hour of actually using
the panel added, which is the argument for doing both.

| checked | result |
|---|---|
| starting the app at all | **BUG** — the frontend's Vite alias list named fourteen workspace packages and omitted `admin-types`, so it resolved to the *primary checkout's* built `dist`. An edit there does nothing in dev and the stale build runs instead, which is worse than nothing happening. The list carried a comment about the last time it was caught missing one (`utils`). Derived from the directory now. |
| the demo's login screen | **BUG** (class 5) — "No account needed … Just click **Sign in with email**", above a button rendered `disabled={!privacyAccepted}` with the checkbox unchecked. The first instruction a visitor is given does nothing and nothing says why. |
| a product card with a missing image | **BUG** — rendered the English literal `"File not found"` while `file_not_found` is translated into seven locales. Which opened the question below. |
| every translated key, against literals in the admin | **BUG**, systemic — 209 strings that have a key are also written out in English, on lines that never call `t(`. Ratcheted by `check:untranslated`, which accepts `t("k") ?? "English"` because a default is not a defect. |
| the list view's search and its count | **verified** — searching `chair` in 200 products showed 4 cards and "All 4 entries loaded". The count fix, working against real data. |
| the kanban board's search | **verified** — 60 cards and a column reading "Open 11" became 4 cards and "Open 2". Both halves of that fix — the subscription and the per-column count — confirmed end to end. |
| the numeric fields on a record | clean, and worth recording as a near-miss: the screenshot appeared to show `28,9` with a comma, which would have been a decimal round-trip bug. `input.value` is `28.9`. I misread a glyph at 1440px, and checking took a minute. |
| `/c/products/new` | clean — "new" is a URL *hash* (`#new`), so that path really is a request for an entity with the id `new`, and the 404 is the intended outcome of an earlier fix. |
| the create form and its validation | clean — required fields flag, and the summary reads "Please fix the highlighted errors before saving." |

The two verified rows are the point of the exercise as much as the bugs: both
fixes were written blind against unit tests, and neither had been seen working.


### Sweep — starting again from main

Everything above had landed; this began from a clean tree and asked what a
*fresh* pass would find. It went straight to the family nothing had looked at:
what a caller can make the process do with a few hundred bytes.

| checked | result |
|---|---|
| class 23's own sweep instruction, run over every timer with a computed delay | **BUG** — `scheduleRefresh` derives its delay from the token's `expiresAt`, with a floor for the past and no ceiling. `auth.accessExpiresIn` is configurable, defaults to `"1h"`, and `"30d"` asks `setTimeout` for 2,591,880,000 ms — past the 32-bit ceiling, so it clamps to 1 ms, refreshes, gets another far-future token and loops. One hot loop per open tab. |
| the webhook retry backoff | **BUG**, latent — `retryDelays[attempt - 1]` where `maxRetries` and `retryDelays.length` must agree and nothing makes them. Out of range is `undefined`, and `setTimeout(r, undefined)` is an immediate retry against an endpoint that just failed. |
| every `new RegExp(` built from a non-literal | **BUG** ×2 (class 24) — the `LIKE` translators in the offline evaluator and the Mongo driver. 87 seconds from a query string. The rest take escaped or developer-controlled input: `hydrateRegExp` reads `validation.matches` out of a collection config, and Mongo's `searchString` is escaped before it becomes a pattern. |
| `deserializeLogicalCondition`, a recursive parser on a query field | **BUG** (class 24) — no depth limit, `RangeError` at twenty thousand levels, quadratic below that. Capped at 32 with a 400. |
| `?include=` repeated ten thousand times | clean — it is a membership test against the collection's own relations, so duplicates cost a longer `includes()` scan and nothing else. |
| the cron scheduler's `timeoutSeconds` | clean in practice — it would need a job timeout over 24.8 days to overflow. |

One of these is worth keeping for how the *fix* failed. The depth counter was
named `depth`, and the function body already used `depth` for paren tracking
inside a block that shadows a parameter of the same name — so the new counter
silently became the paren counter and never grew. A hundred levels still
parsed. Reading the diff would not have caught it; the test did, by refusing to
go green.


Two process notes worth as much as the findings.

The first four commits of this sweep contained **only their new test files**.
`core.fsmonitor` had gone stale in the worktree, so `git add -A` staged the
untracked tests and silently skipped every modified source file; each commit
reported a plausible `--stat`, `git status` said "working tree clean", and the
tests kept passing because the code was in the working tree all along. Nothing
looked wrong until `git show --stat` was read deliberately. See
`git-status-lies-in-worktrees-fsmonitor`: set `core.fsmonitor false` in a
worktree before the first commit, and read back what a commit contains.

Several of these were pinned by tests that asserted the defect. Three
`limit: 20`s in the client's own suite, and a `resolvePagination()` expecting
`{ limit: 20 }`, were restating numbers the code had invented rather than
checking them against the constant the server uses. A test that repeats the
implementation's answer cannot fail with it.


### Last sweep — 2026-08-05, two navigations for one action

Triggered by the split view's close button (class 28). The recipe used was the
one in that entry: count, per handler, everything it calls that is *allowed* to
change the URL — `navigate`, the controller methods that wrap it, and every
caller-supplied callback.

| checked | result |
|---|---|
| the premise itself, before sweeping for it | **the stated mechanism was wrong**, and the sweep would have been aimed at the wrong thing. "The router silently drops the second navigation" does not happen: in a data router the *last* call wins, in all six shapes tried. Pinned in `router_two_navigations_one_handler.test.tsx`, because a react-router upgrade that flips it changes which panels close. |
| `SidePanelBinding.onUpdate` | **BUG, fixed** — three navigation-capable calls in one body. On "save and close" of an existing record the close was last and won, so it worked. In the reference picker's "add new", the caller's `onUpdate` closes the panel *first* (`SelectionTableBinding.onEntityClick` → `sideDialogContext.close(false)`) and the `status !== "existing"` branch replaced it after — so the close lost, the new-entity panel stayed open, and the `replace` landed in the picker's slot and destroyed it. Now: one navigation, closing wins over replacing, and `props.onUpdate` runs last. Primitives pinned in `side_dialogs_close_then_replace.test.tsx`. |
| `EditViewBinding`'s `onSaved` fan-out | seam, not reachable in-repo — it calls `onSaved?.()` and `formProps?.onSaved?.()`, both caller-supplied and both free to navigate. No caller in the workspace passes `formProps.onSaved`. Reachable by an embedder; the ordering is now stated in a comment rather than left to whoever edits the block next. |
| `SplitListView`, `RebaseRoute`, `DetailViewBinding`, `CollectionViewStartActions`, the two `RouterCollection*StudioView`s, `ConfigControllerProvider`, `DefaultAppBar`, `DefaultDrawer`, `FavouritesView`, `NavigationCardBinding` | clean — one navigation per handler, and the delete action's two are a genuine `if`/`else` on `openEntityMode`. |
| `AdminModeSyncer`, the one component whose job is to react to a URL | clean — it only calls `setMode`; the drawer's mode buttons navigate and it does not, so a mode switch stays one navigation. |
| `packages/app/src` | clean by construction — the package contains no `navigate` call at all; every navigation in the panel is raised from `packages/cms`. |
| `closeOnSave` on `SidePanelController` | **BUG, fixed** (class 21) — declared, documented, passed as `true` by `SelectionTableBinding`, and read by nothing. The behaviour it names is exactly what the picker flow above was trying and failing to get by hand, so honouring it *is* the fix: `onUpdate` closes when the opener asked it to, and stops replacing a panel on its way out. |
| the controller-mediated navigations, on a second pass | **the first pass had missed them** — grepping `navigate(` over `packages/cms/src` finds seventeen files and none of the calls that matter here, because `sidePanelController.replace` and `sideDialogsController.close` navigate without saying so. Re-run against the wrappers: `EntityFormBinding.navigateBack` and `useSelectionDialog` are clean (`if`/`else`, one each), and `SidePanelBinding` held all the rest. |

The picker finding is the one to keep. Correcting the *order* of those three
calls would still have left `replace()` writing into a slot that `close()` had
already shifted — the two operations disagree about which panel they are
talking about, which is class 11 wearing a different hat. An ordering bug and a
stale-index bug arrived together because both come from the same cause: two
statements written as if the other one were not there. So the fix removes the
pairing rather than sequencing it.

A note on the sweep itself, which is the reusable part: the first pass grepped
for `navigate(` and came back with a clean-looking picture, because the one
broken handler in the package does not contain the string. A sweep is only as
good as its recipe naming every *spelling* of the thing it hunts.



### Last sweep — 2026-08-06, more of class 28's family

Class 28 is one shape of a wider family: **a single-slot resource with more
than one owner, and nothing expressing which write should survive**. One URL,
one visible list of rows, one focused element, one keystroke. This pass went
looking for the other slots rather than for more navigations.

| checked | result |
|---|---|
| every global keydown listener in the panel (nine, across `window`/`document` × capture/bubble) | **BUG** (class 30) — `EntityInspector` claimed Escape with `stopPropagation` from a `window` bubble listener, against the split view's `window` bubble listener that closes the record. Same element, same phase: both ran, and Escape aimed at the inspector navigated the record panel away. Moved to `document` capture, the idiom the relation and user selectors already used. |
| the mechanism, before fixing the instance | **the first harness was wrong and endorsed the wrong fix** — it dispatched keydown on `window`, giving the event a one-element path that never reaches `document`, so the working idiom looked dead. Four mechanics now pinned in `escape_key_ownership.test.tsx`, including that `stopImmediatePropagation` would also have failed here, because same-element listeners run in registration order and the layer that opens later registers later. |
| `return () => {}` as a cancellation, workspace-wide | **BUG** ×3 (class 29) — `useCollection`, `useFetch`, `useRelationSelector`. Live branch unsubscribes, one-shot branch returns an empty function, and the effect dependencies that change mid-flight are the search string, the filters, the sort, the page and the entity id. Guarded; the gate was verified by breaking it. |
| which branch actually runs | the stubbed one, wherever realtime is off — both live methods are assigned under `if (ws)` in the SDK. This is what moved the three from latent to reachable. |
| `useResolvedUsers`, `useAsyncResolver`, the two collection-config controllers, `Rebase.tsx`'s storage sources | clean — all five already carry a `cancelled`/`active` guard. The idiom existed; the data hooks were the ones that had missed it. |
| the client SDK's own single-row read | clean, and worth reading as the reference: it tracks `closed`, `liveDelivered` and a payload `signature`, so a `findById` that resolves after live data has arrived is dropped rather than replayed. The transport got this right and the hooks above it did not. |
| two `snackbarController.open` / `dialogsController.open` in one handler | clean — 31 snackbar call sites, none paired within a handler. |

The reusable half of this sweep is the grep. Class 28's recipe had to be
corrected because `navigate(` did not name the controller wrappers; this one
worked first time because `return () => {}` is the *stub itself* rather than a
description of it. Prefer hunting the artifact a defect leaves behind over
hunting the situation that produces it — one is a string, the other is a
judgement call.

---

### Last sweep — 2026-08-07

An open-ended pass over the whole monorepo, after merging the outstanding
branches into main. Two classes came out of it — one new (31), one an
application of 2 — and a red main that nobody had noticed.

| checked | result |
|---|---|
| every relative-time formatter (7) | **BUG** (class 2) — five assumed their input was in the past. A date next month read "Just now"; one two hours out read "-1d ago". Unified on `formatRelativeTime` in `@corabase/utils`. |
| every `JSON.parse` of persisted UI state | **BUG** (class 31) — the SQL editor parsed its tabs and column widths in `useState` initializers, so one unreadable entry bricked the view on every reload. `readStoredJson`/`writeStoredJson` now cover all four failure modes. |
| `?orderBy=` shape vs `?where=` shape | **BUG** (classes 2, 31) — the sort *field* has been schema-checked for a while; the parameter's *shape* was not, so `?orderBy={"field":"name"}` answered 200 with unsorted rows. Now a 400, matching the published OpenAPI parameter. |
| `resolveStartPort`, both sources | **BUG** (class 31) — the port file was range-checked and tested; `PORT` was not. `PORT=oops` started the dev server on `NaN`. |
| the number branch of the data importer | **BUG** (class 31) — `Number("")` is 0, so blank cells imported as real zeros and typos as NaN. |
| `check:derived-names` on main | **RED** — `d9da841e` renamed the emitted schema `auth` → `rebase` and left the contract naming the old one. Verified `dropLegacyAuthSchema` handles aged databases before regenerating. |
| `check:unused` ratchet on main | **RED** — the list-view merge removed three findings and left the baseline unbanked. |
| `ADMIN_COLLECTION_KEYS` count gate | **RED** — the same merge added `hideFromEntityViews` to the list, correctly sorted, and left the tripwire at 40. |
| `ListView` pagination gate (`isLoadingMore`) | clean — suspected a wedge when a page loads without flipping `dataLoading`; `useCollection` calls `setDataLoading(true)` synchronously on every `itemCount` change, so the reset always runs. |
| API-key permission guard on an empty list | clean — still fails closed by construction |
| `applyCollectionDefaults` on a collection with no rules | clean |
| inbound WebSocket frame parsing | clean — inside the handler's `try`, and a non-object destructure is caught with it |
| comparator-less `.sort()` (20 sites) | clean — every one is on strings |
| empty `catch` blocks in server/client | clean — all are teardown (`unlink`, `client.end`, socket close) |

Worth repeating: three of the eight findings were *red gates on main that no
run had reported*, because `check:unused` fails early in the job and everything
after it is skipped. A gate that never gets reached is a gate that is not
running, and the ordering made two real failures invisible behind a ratchet
that only wanted a number banked.

The other thing this sweep confirms is the pairing in class 31. Not one of the
five parse bugs was in code nobody had thought about — every single one had a
sibling a few lines away that was already doing it correctly, with a comment or
a test explaining why. The check was written once and never carried across.


---

## 33. A privileged reader on a route that never asks who is calling

Some data cannot live under row policies. An audit table shadows every table it
audits, so it cannot carry their `securityRules`; a search index spans
collections; a metrics rollup is nobody's row. The honest answer is to read
those through the privileged handle and **revoke the restricted role's access**
so no client can reach them by SQL.

That revoke closes one door and quietly nominates the route in front of it as
the entire access-control model — the same position `storageAuthorize` is in.
And a route that inherited its mounting from a router where *every other
handler* is authorized tends not to notice it has been handed that job.

The tell is a route handler that reads through a service captured in a closure
while its neighbours read through `c.get("driver")`.

**Recipe.** For every router that serves data, list the handlers and ask of each
one where its data comes from. Any handler whose read does not pass through the
request-scoped driver is either (a) authorized by hand — check that it is — or
(b) unauthorized. Grep is enough to enumerate but not to judge:

```
grep -rn 'c.get("driver")' packages/server/src   # the ones that do
```

then read the routers those files *don't* appear in. The gap is the finding.
Note that "it revokes the table from `rebase_user`" is evidence the author knew
the data was sensitive — it is not evidence the HTTP path is closed.

**Found:** `GET /api/data/:slug/:id/history` returned `values` and
`previous_values` — the complete contents of a row at every past revision — for
any id in any history-enabled collection, to any authenticated caller, and to
any API key regardless of its permission list. The REST generator mounted one
line below it in `init.ts` has `getScopedDriver`, which refuses to fall back to
the unscoped driver, in a comment naming this exact hazard.

### Last sweep — 2026-08-07, the second pass

An open-ended pass over surfaces the log had never named: auth token lifecycle,
injection, SSRF, transaction boundaries, cache isolation. Three findings, one
new class (33), and a tool.

| checked | result |
|---|---|
| every route that reads data, against the driver it reads through | **BUG** (class 33, P0) — `GET /:slug/:id/history` read the audit table on the *privileged* handle and applied no authorization of its own: neither RLS nor the API key's permission list. Every past value of every row in a history-enabled collection, to anyone signed in. Fixed by asking the request-scoped driver for the row first — a 404 when it is not visible, never a 403. |
| the same route's revert half | **already guarded, and tested** — the cross-entity check was load-bearing and had a suite reasoning about it. The list route beside it had `fetchHistory` mocked to `{ data: [], total: 0 }` and was never exercised. The guard people thought about is the guard they tested. |
| `c.get("driver") \|\| driver` on the revert write | **BUG, latent** — an RLS-free write reached by the *absence* of a value. Unreachable once authorization runs first; removed rather than left armed. |
| every optional field on an exported `*Config`/`*Options`, against whether anything reads it (`scripts`-style pass, 607 fields) | **BUG** ×1 (class 21) — `EmailConfig.templates.userInvitation`. Read by nothing; `finalizeAdminUserCreation` reached past it to `passwordReset`, so an admin creating an account sent that person **"Reset your <App> password"** for an account they had never seen. `getUserInvitationTemplate` was written, typed, exported and unit-tested — every part of it except the call. |
| `X-Real-IP` against the reasoning already done for `X-Forwarded-For` | **BUG** (class 2) — read unconditionally, including under `trustedProxyHops: 0`, the mode that means "no proxy is in front of me". With no proxy nothing writes it but the caller, so the rate-limit key was theirs to choose: the limiters on login, registration and password reset counted to one. Now believed only where a hop is declared; otherwise the connection's own address, via `@hono/node-server/conninfo`. |
| the test that should have caught it | **asserted the defect** (class 7) — "With no trusted proxy, only X-Real-IP is believed", three lines below the XFF test that gets it right. It kept passing after the fix, for a different reason. |
| history pagination `meta` | **BUG** — echoed the *requested* limit while serving the clamped one, so a client paginating on `meta` skips what it never received. |
| `SET LOCAL ROLE` + `set_config(is_local: true)` on the data plane | clean, and the reference for this repo — fails closed by construction, and `LOCAL` means a pooled connection cannot carry one request's identity into the next. |
| `executeSql`'s fail-open when the role switch is refused | clean in reach — `EXECUTE_SQL` is in `ADMIN_ONLY_TYPES`, and an admin already has the connection. Worth knowing the asymmetry exists: the same operation fails closed on one path and open on the other. |
| every `sql.raw` built from a template (131 sites) | clean — DDL over developer-controlled identifiers, and `BranchService` validates against `^[a-zA-Z0-9_-]+$` before quoting. |
| email normalization across both drivers | clean — one `normalizeEmail`, called inside each repository rather than by its callers, so a caller that forgets cannot break it. |
| every outbound `fetch` with a non-literal URL | clean — OAuth endpoints are literals or config; `WebhookDispatcher` is instantiated by the developer, not from data. **This verdict was overturned on 2026-08-08; the row is left as written, and the correction is at the end of this file.** |
| module-level caches in server / server-postgres / saas | clean — three, all keyed on cluster id or Stripe lookup key, none per-tenant. |
| `applyAdminGate` on every admin surface | clean — fresh router, gate, *then* route, consistently. The comment on the schema editor explains what happens when that order is reversed. |
| `check:derived-names`, `names`, `generated`, `control-chars`, `api-surface`, `hooks`, `test-scripts`, `unused`, `untranslated`, `deps` on main | all green — unlike the previous sweep. |

Two things worth keeping.

The first is the tool. "Which of our options are lies?" was a hunch until it was
a script: parse every exported `*Config`/`*Options` interface, take the optional
fields, and ask whether the name occurs anywhere that is not its own
declaration or a doc comment. 607 fields, 6 candidates, 1 real — a good ratio
for something that runs in two seconds, and it re-runs on every future config
addition. Four of the five `EmailConfig.templates` slots were wired; the fifth
was not, and no amount of reading `EmailConfig` would have told you which.

The second is that two of the three findings were *inconsistencies with a
correct sibling in the same file or the next one over* — `X-Real-IP` beside
`X-Forwarded-For`, `userInvitation` beside `passwordReset`. That is class 31's
pairing again, now seen often enough to state plainly: **the highest-yield
question in this codebase is not "is this right?" but "does this agree with the
thing next to it?"** Both fixes were three lines. Finding them was the work.


---

## 34. Documentation the verifier cannot see, because it is not documentation

`verify-docs.mjs` is thorough about what it covers: every locale grepped for
unknown identifiers, every English fence compiled against workspace source, 930
snippets, 2405 fences. That number is reassuring, and it is the problem — it
describes coverage of `website/src/content/docs/**` and `tooling/rebase-agent-skills/**`
and says nothing at all about the pages a reader actually lands on first.

Marketing snippets are not fenced code. They are syntax-highlighted HTML, kept
as template literals full of `<span class="text-amber-400">`, so a tool looking
for ` ```ts ` finds nothing and reports clean. Nothing was broken; the check
simply never looked. The gap is invisible from the passing output, which is why
it survived across the whole life of the verifier.

What accumulates in that blind spot is not random error. It is *the previous
API*, carried forward by copy-paste from one redesign to the next, long after
the real one was renamed. The landing page is where a snippet is least likely to
be re-derived and most likely to be duplicated.

**The tell** is a snippet in a file the compiler has no reason to visit.
Anything under `website/src/components`, `website/src/pages`, a README, a
screenshot caption, a slide, an OG image template. If a code sample is stored as
markup, no type-checker in the repo has an opinion about it.

**Recipe.** Strip the markup and re-apply the checks the docs already get:

```
node tooling/scripts/verify-docs.mjs --names   # stage 3 covers website/src/{components,pages}
```

Two tests, not one. Named imports must be exported by the package — that catches
renames. And a short denylist of *known-wrong spellings* catches the rest,
because marketing snippets are elided on purpose and compiling them would be all
false positives. Derive the CLI command tree from `cli.ts` and the driver rather
than hardcoding it: a hardcoded list is this same bug one level up.

**Found:** eight wrong APIs across the landing, SDK, backend and CLI pages, none
of which had ever existed in a shipped version — `createClient()` (the factory
is `createRebaseClient`), `rebase.init({ projectId })` (Firebase-shaped, never
ours), `client.orders.retrieve(...)` / `.list(...)` (the methods are `findById`
and `find`, under `client.data`), `.where("status", "eq", ...)` (the operator is
`"=="`), `channel.on("message", ...)` — *the exact call the identifier check was
written to catch*, sitting on the page most likely to be copied from —
`FindResponse` where the SDK returns `FindResult`, `@corabase/sdk_generator`
(no such package), and `client.admin.getSession()` / `.getConfig()` offered as
clickable buttons in a live playground demo. Plus three dead commands: `rebase
ext add`, `corabase auth bootstrap`, and `corabase db push --database-url` (the
driver reads `DATABASE_URL`; the flag exists only on `init`).

The same pass over the skills found the sibling shape — agent-facing docs, also
outside the compiler's reach for anything that is not a fenced snippet. Three
skills taught `auth.uid()` / `auth.roles()` / `auth.jwt()`, the pre-1.0 RLS
helpers the compiler silently rewrites and the boot warns about. `rls-enforcement.ts`
names the hazard exactly: *"A silent rewrite that works forever is not a
migration, it is a second supported spelling nobody wrote down, and the next
person to read those rules will copy the old one."* An agent skill is the
strongest possible version of "the next person" — it copies the old one forever,
into every project. Four skill files also taught `corabase login` / `corabase deploy`,
which exit 1: every cloud command lives under `corabase cloud`.

### Last sweep — 2026-08-08, docs, skills and the marketing site

| checked | result |
|---|---|
| `pnpm verify:docs` baseline | clean before and after — 930 snippets, 2405 fences, all four stages. The findings below are all from surfaces it did not scan. |
| every `@corabase/*` import on the marketing site, against the real export surface | **BUG** ×8 (class 34) — see above. Now stage 3 of the verifier, mutation-tested against all six shapes. |
| every `corabase <cmd>` shown on the marketing site and in the skills, against the CLI's dispatch table | **BUG** ×3 + ×4 — `ext add`, `auth bootstrap`, `db push --database-url`; and `login`/`deploy` in four skill files. The check derives the tree from `cli.ts` + the driver, so a renamed subcommand fails on the commit that renames it. |
| the MCP tool list on `/ai`, against the exported names in `@corabase/mcp` | clean — 40/40, exactly in sync. The page carries a comment asking to keep them together, and someone did. |
| generated SQL shown on `/backend`, against what the policy compiler emits | **BUG** — `auth.uid()` / `auth.roles()` presented as the output of `schema generate → db push`, which emits `rebase.*`. |
| the RLS helpers taught by all 21 skills | **BUG** ×3 (class 34) — `rebase-auth`, `rebase-security`, `rebase-collections`. |
| removed types (`RebaseUser`, `RebaseTokens`, `AuthApiError`, …) across docs and skills | **BUG** ×1 — `RebaseUser` in `rebase-auth`, *declared locally* rather than imported, which is why the identifier check could not see it. Blind spot worth naming on its own: a doc that redeclares a type instead of importing it is unverifiable by construction. |
| every internal `/docs/` link in docs, skills and marketing | **BUG** ×32 — 27 on the UI showcase (`/docs/components/*`, missing the `ui/` segment and snake_cased), plus `/docs/auth`, `/docs/storage` ×2, `/docs/backend/webhooks`, `/docs/icons`. |
| every EN docs page against the sidebar | **BUG** ×4 — `self-hosting`, `runtime-and-bundles`, `apps-and-repositories`, `multiple-sources` built fine and were reachable by nothing. They were also absent from `llms.txt`, so the four newest architecture and deployment pages were invisible to agents too. 60 → 64 pages. |
| docs frontmatter (title + description) | one gap, in the *generator* — `copy_changelog.js` emitted no description. Fixed there, not in its output. |
| the six locales against English | **9 pages untranslated in all five non-EN locales**, including `backend/search`. Not fixed — `translate_docs.mjs` over 45 files is a batch job with a cost, and that is a call to make awake. |

The lesson is narrower than "check the marketing site". It is that **a verifier's
passing output describes its glob, not your repo.** 2405 fences sounds like
coverage until you ask which files contain none. Every surface that shows code
to a human — marketing pages, agent skills, READMEs, slides — is documentation
whether or not it lives in the docs directory, and the ones stored as markup are
exactly the ones no tool will volunteer to check.

---

## 35. A generator that writes a name instead of quoting it

Class 13 says nothing typechecks a generator's output. This is the other half:
nothing *escapes* it either. A generator assembling source text does two things
with every value it is handed — writes it as a **name**, or writes it inside a
**literal** — and both are wrong by default.

Written as a name, any value that is not a JavaScript identifier stops the file
parsing. The SDK generator emitted every column as a bare key, `generateCollectionFile`
emitted every column and every table name that way, and `generateSchema` did it
for columns and foreign keys. `order`, `full name`, `2fa_enabled` and `créé_à`
are all ordinary quoted Postgres identifiers, and in a `baas` project the
property keys **are** the column names, so this is not a hypothetical schema.

Written inside a literal, any value containing the quote character closes it
early and continues as code. Enum values went into the Drizzle schema between
*single* quotes, so `O'Brien` broke the file — not an attack, a surname. And in
the SDK generator the values are not even local: `corabase generate-sdk --from <url>`
takes every slug, column and enum value from a remote contract, so a slug of
`posts", OWNED: (globalThis as any).process?.env, x: "` produced a file that
compiled **cleanly** and carried an attacker-authored module-level initializer
into the developer's bundle. `corabase init` has the same shape against a database
somebody else made.

The tell in all three was the same, and it is a good one to look for: a `quote()`
helper already existed in the file and was applied to two sites out of thirty.
Someone hit the bug once, fixed it locally, and did not generalise. A generator
either routes *every* value through an escape or it has none.

Comments count. A table comment, a column comment and a classification reason
are free text from the database, and all three were written after `//`, where a
newline ends the comment and the rest is code.

**Sweep:** in every file that emits source text, grep for `${` inside a template
literal and classify each hit: name position, literal position, comment. A name
needs an identifier test with a quoted fallback (and a member access needs
bracket notation — `t["full name"]`, which Drizzle treats identically). A literal
needs `JSON.stringify`. A comment needs its newlines collapsed. Then assert the
invariant structurally rather than by substring: parse the output and compare its
list of top-level declarations against the expected one — an escaped payload and
an injected payload contain the same words and only the AST can tell them apart.
`generated-output-compiles.test.ts` and `introspect-hostile-identifiers.test.ts`
do this; `openapi-generator.ts` is the sibling that needed nothing, because it
builds an object and lets `JSON.stringify` do the escaping. That is the shape to
prefer when the output format allows it.

### Last sweep — 2026-08-08, the three code generators

| checked | result |
|---|---|
| every interpolation in `packages/codegen` | **BUG** — slug, enum value and property name all raw. Injection PoC compiles clean. Plus the naming defect below. |
| the generated `Row` against the wire | **BUG** — every column camel-cased, so `author_id` was typed `authorId` and neither `row.author_id` nor a `where` on it compiled. `FindParams` is keyed off this type, so the correct name was a type error and the wrong one a 400. Three tests pinned the wrong names as the spec. |
| `Row` / `Insert` / `Update` against what reads and writes actually accept | **BUG** ×6 — primary key optional on reads, nullable columns typed as merely absent, `excludeFromApi` columns typed as readable (the scaffolded `users` collection says its own password hash comes back), `Update` accepting the primary key, neither write type accepting the documented `{ author: 5 }` form, nested map fields ignoring their own validation. |
| `generateCollectionFile` (`introspect-db-logic.ts`) | **BUG** — 25 raw interpolations: column and table names as bare keys and as a `const` name, table name inside an import specifier, comments unescaped, PG enum values raw in one branch and quoted in the next. |
| `generateSchema` (`generate-drizzle-schema-logic.ts`) | **BUG** — 29 column-name literals, 3 property keys, 6 member accesses, and enum values in single quotes. |
| `openapi-generator.ts` | clean — builds an object, serialises as JSON. No text assembly, no injection surface. |
| the regenerated SaaS console SDK against the console's own code | **BUG** — `o.billingAccountId`, a key no organization row has ever had, so the billing account never loaded after a page reload. Found by regenerating, not by reading. |

The lesson is that **a generated file is the one place where a naming decision is
also a parsing decision.** The SDK generator's camel-casing looked like a style
choice and was actually the difference between a type that describes the payload
and one that describes nothing; the same function applied to a bare key is the
difference between a file and a syntax error. And the only in-repo consumer of
the generated SDK — the SaaS console — had quietly stopped using the typed
accessors and gone back to `data.collection(slug)`, which is how three of these
survived a year. When the only user of a generated artifact routes around it,
that is the finding.

### Last sweep — 2026-08-12, the generator that emits SQL

The 2026-08-08 sweep classified interpolations in the files that emit
*TypeScript*. Two surfaces were not on that list, and both were broken.

| checked | result |
|---|---|
| `policyToPostgres` — identifiers into SQL | **BUG** — `quoteLiteral` for the value side, nothing for the identifier side. |
| `wrapSql` — SQL into a TypeScript file | **BUG** — no escaping at all at the boundary between the two languages. |
| `search-column.ts` | clean — every column reference is `"${...}"`, every literal goes through `quote()`. |
| `ensure-collection-policies.ts` | clean — schema and table quoted, the two values it interpolates single-quote-escaped. |

The SQL one is worth stating precisely, because "it will fail loudly" is the
assumption that let it stand. Three outcomes, and only the first two announce
themselves:

- `"createdAt"` folds to `createdat`, `CREATE POLICY` errors, and the collection
  keeps RLS on with no policy — deny-all. `columnName` is used verbatim and
  `corabase schema introspect` writes it from the live database, so this is simply
  what a camelCase table adopted from an existing project does.
- `order`, `default`, `end` are syntax errors mid-clause.
- `user`, `current_user`, `session_user`, `current_date` are **valid bare
  expressions**. The policy compiles, applies, and is logged as applied, while
  comparing against the connected role or the wall clock. Under RLS every request
  runs as the same `rebase_user`, so the clause is a constant: it denies
  everyone, and its negation admits everyone.

That third row is the reason a name position in SQL is not a milder version of a
name position in TypeScript. A broken identifier in generated TypeScript does not
compile. A broken identifier in generated SQL can be a *different valid
expression* — the language has bare keywords that evaluate.

The TypeScript one is the same class read the other way: correct SQL becomes
wrong SQL by being written into a `.ts` file. Drizzle's `sql` tag reads the
cooked template strings, not `.raw`, so JavaScript eats the escapes first, and
`email ~ '^admin\\.user@corp\\.com$'` reaches the database as
`^admin.user@corp.com$` — every `\\.` now matching any character. The `.sql`
file emitted from the same rule keeps its backslashes. Two generators, one rule,
two different security boundaries, and the divergence is always permissive.

**Add to the sweep:** the tell generalises past `${` in a template. Ask, for every
value crossing a language boundary, *which* language's rules it is about to be
read under. Both bugs are one value read by two languages with different opinions
about one character.

A note on the fix, which is not obvious: quote only what needs quoting. Always
quoting is simpler and would have rewritten every policy body in every generated
artifact and every shipped database, to reach the handful that were broken. That
trade is worse than the bug. Policy *names* hash the rule rather than the SQL, so
the narrow fix renames nothing and manufactures no orphans — worth checking
before choosing, because if names had hashed the text the choice would reverse.

---

## 36. A mechanism nothing enforces

The code is written, typed, named after what it does, and in two of the three
cases below it has tests. What is missing is the line that consults it. That
makes it invisible from every direction a review normally comes from: it cannot
fail a test, because the mechanism itself works; it cannot appear in a log,
because nothing runs; and it cannot be found by reading the mechanism, because
the defect is at a call site that does not exist. Absence is what reading is
worst at — class 21 says the same thing about extension points.

This is the security-shaped member of that family, and it is worse than either
neighbour. Class 14 is a field that drifts because no reader can disagree with
it, and class 21 is a slot the user is invited to fill; both are inert. Here the
mechanism's purpose is to **deny**, and other code has already been relaxed on
the strength of it. The system is not merely missing a control — it has been
opened somewhere else to make room for one that never arrived.

**MFA.** `aal`, the claim that says whether a session cleared a second factor,
had five writes and one read. The writes, all in `packages/server/src/auth`: two
in `createSessionAndTokens` (`routes.ts`), which is login, register and every
OAuth callback; two more on the refresh path in the same file, hardcoded
`"aal1"`; and one in the step-up (`mfa-routes.ts`). The read: a single
`if (userCtx.aal !== "aal2")` in `mfa-routes.ts`, guarding
`DELETE /auth/mfa/unenroll` and nothing else. `POST /auth/login` never called `hasVerifiedMfaFactors()`, so the token an
MFA-enrolled account received after a password was byte-for-byte the token an
account with no factors received, and RLS binds on `uid`, never on `aal`.
Enrolling a second factor reduced an attacker's cost by zero. Session issuance is
conditional now — `mfa-gate.ts`, `MFA_REQUIRED`, a purpose-scoped pre-auth token —
and refresh carries the presented level forward from `refresh_tokens.aal` rather
than restating `aal1`.

**Channel authorization.** It did not exist: not a hook, not a config key, not a
stub. Meanwhile `channel-presence.ts` and `channel-history.ts` each took their
tables out of the RLS model and cited it by name — *"presence authorization is a
channel rule, not a row policy"*, and *"who may replay a channel is decided by
the channel rules the server evaluates before it reads"* — and
`sdk/realtime.md` told users *"the server still authorizes every frame."*
Three assertions, one gate that was never written. The revokes are real
(`REVOKE ALL ON "rebase"."channel_presence" FROM rebase_user`, issued from
ensure-tables rather than a migration), which is the whole point: the hardening
left those tables **less** defended than the ones it exempted them from. Any
socket could read the presence roster of any channel it could name, and broadcast
into a channel it had never joined. `handleChannelMessage` is the one door now and
`authorizeChannelAction` the one gate, with membership as a floor a
`ChannelAuthorizer` can only narrow.

**`assertKnownWriteFields`.** A guard whose doc comment stated its own premise:
*"Unknown keys used to travel all the way into the INSERT, where Postgres
rejected them."* They never did. Drizzle builds the INSERT from the table's own
column list, so an unknown key is dropped — `insert into "posts" ("id",
"title_col", "views")`, no `titel`, no error, a 201 that stored nothing. The
guard was not a second line behind Postgres; it was the only line, and it was
skipped on four paths, including `strictWrites: false`, whose documented meaning
could not work either because the value was discarded a layer below regardless.
`assertWritableColumns` is the driver-level backstop the comment had assumed, and
`write-column-guard.test.ts` pins what Drizzle actually emits via `toSQL()`.

**Sweep: grep for the reads of a security value, not the writes.** Writes are
easy to find and easy to feel good about — they are the part that looks like the
feature. For every claim, flag, level or scope the system mints, enumerate the
sites that *branch on it* and ask which of them is on the path an attacker takes.
`aal` is the model: eight occurrences in `packages/server/src`, one `if`. Then
invert it — for every route that mints a credential, list what it consulted
before doing so.

**Watch for the comment that cites another layer as the reason this one may
relax.** *"X is decided by Y"*, *"the server checks this first"*, *"validated
upstream"*. Each is a factual claim about code somewhere else, it is the
cheapest kind of claim to check, and it is almost never checked — the author of
the relaxation is the person least likely to go looking. Every such sentence is a
lead, and a `REVOKE`, a `disableDefaultPolicies` or a deleted validation
alongside one is evidence the author knew the data was sensitive, not evidence
the other layer is closed. Class 33 made the same point about an HTTP route in
front of a revoked table; this is the same trade with no route at all.

---

## 37. A generator that publishes what the pipeline strips

Class 35 is about how a generator *writes* the values it is handed. This is about
which values it is handed at all. A generator describes a surface it does not
implement, so every rule the surface enforces has to be restated in the
description — and a rule the description omits is not a documentation gap, it is
a promise the runtime does not make, or an invitation the runtime never issued.

`excludeFromApi` is a server-side guarantee: `stripExcluded`
(`packages/server-postgres/src/services/row-pipeline.ts:104`) deletes the
property key *and* its `columnName` from every row the API serves, for every
caller. Both generators that render a collection into an artefact ignored it. The
OpenAPI generator's three loops — read schema, input schema, filter parameters —
skipped `relation` and nothing else, so every project scaffolded by `corabase init`
published its `users` collection's `passwordHash` and `emailVerificationToken` by
name, as readable, as writable, and as **filterable**: a real `in: "query"`
parameter carrying *"Filter by `passwordHash`. Supports PostgREST operators."*
`/api/docs` is registered on the app rather than on the data router, so it
carries none of the auth middleware `{basePath}/data` does — that document is
served to anyone. The SDK generator had it half right, which is more interesting:
`Row` skipped excluded properties and `Insert`/`Update` did not, with a comment
giving the reasoning — *"they are stripped from responses, not from writes."* A
defensible reading of the flag, and the result was the one remaining place in the
shipped surface that named a password hash and offered it to a client as a field
to send.

The tell is a rule enforced in exactly one place and *described* in several. A
pipeline step is a rule; an OpenAPI document, a generated SDK, an admin form and
a fixture seeder are four more renderings of the same config, each written by
someone holding a different one of these flags in mind.

**Sweep:** take the per-property flags the runtime acts on — `excludeFromApi`,
`readOnly`, `admin.disabled`, `validation.required` — and for each, enumerate
every artefact generated from a collection and ask whether that artefact honours
it. Do this by walking the flags, not the generators: a generator you read will
tell you what it handles and cannot tell you what it never heard of.

Then fix it as one predicate the loops share, not as a `continue` per loop —
three independent `continue`s is how this survived, and it is class 2 wearing a
generator's clothes. And **assert the rule, not the instance.** `passwordHash`
and `emailVerificationToken` were fixed by name in generator after generator and
the rule stayed broken each time; the test that replaced them runs a fixture with
eight excluded properties of different shapes, and the excluded set is keyed on
property name *and* column name so a foreign key addressing the column by its
other spelling cannot put it back.

---

## 38. A correct check over a lossily transformed copy of its subject

A check reads a value it did not receive. Between the subject and the predicate
sits a transform — flatten, normalise, serialise, project — written for a
different purpose by someone who was not thinking about the check. The predicate
is then right about the wrong thing, and reviewing it finds nothing, because the
defect is not in the predicate: it is in the distance between the predicate and
its subject.

Autofill's rule is "only fill blanks", and it is enforced the strong way, by
construction: a field that already has a value is omitted from the JSON schema
the model answers into, so there is no path by which a generated value reaches a
filled field. The service decides a field is filled by looking up `values[key]`
for each `key` of `properties`. Both maps arrive from the client, built by
different functions. `getSimplifiedProperties`
(`packages/plugin-ai/src/utils/properties.ts`) names an array by its own path and
stops there; `flatMapEntityValues` (`utils/values.ts`) recursed into anything
`typeof value === "object"`. So `tags: ["a", "b"]` was sent as `tags.0` and
`tags.1`, and a `Date` was sent as nothing at all — `Object.entries(date)` is
`[]`. Both looked up as `undefined`. Every array and every date on the form read
as empty, went into the fillable schema, and came back into the review dialog
pre-ticked for replacement. The array's values were still in the prompt as
context, so the model was asked to invent tags while being shown `tags.0: news`.

The invariant was written down, twice, and both statements are correct. Above the
request field that carries the values:

> Flattened to dotted paths so the keys line up with the property map: the
> service is told about `seo.title`, so it has to be told the value of
> `seo.title` too, not of `seo`.

and in `properties.test.ts`, as the reason the suite exists: *"if the two
disagree, the model is told a field exists and shown no value for it, and
cheerfully overwrites what the operator already wrote."* Both are about maps, and
the suite tested maps. **An invariant stated in prose and tested on one shape of
input is an invariant that holds for that shape.**

**Sweep:** for any check whose subject arrived through a transform, do not read
the check — construct the subject. One value of every type the system supports,
through the real transform, compared against the real key set. Where two
artefacts must agree, the honest form is to derive one from the other; where they
cannot be, assert the agreement over generated input rather than over the example
that prompted the comment.

`typeof x === "object"` is the specific tell and is worth grepping on its own. In
JavaScript it is true of arrays, `Date`, `Map`, `RegExp` and `null`, so every
container test or recursion written that way treats five things as records — and
the failure is silent in both directions: a `Date` yields no keys, an array
yields the wrong ones. A prototype-checking `isPlainObject` is the fix, and its
absence from a codebase that walks user data is the class.

### Last sweep — 2026-08-08, twenty-seven units

An audit register (`docs/audits/audit-map.md`) naming the units worth auditing on
their own, and 27 written reports, each recording what was checked and found
clean alongside the findings. The rows below are the ones that named a new class
or overturned an old verdict. The reports whose findings were all closed have
since been retired from the repository (2026-09-14).

| checked | result |
|---|---|
| `aal`, by its readers rather than its writers | **BUG** (class 36) — five writes, one read, and the read guarded `DELETE /auth/mfa/unenroll`. Login, register, every OAuth callback, refresh, anonymous and magic-link all minted `aal1` unconditionally, so an enrolled second factor was never consulted on any path an attacker takes. |
| the two `REVOKE` comments on the channel tables, against the gate they cite | **BUG** (class 36) — no channel authorization existed anywhere in `packages/*/src`. Hardening applied on the premise of a check nobody wrote, which left the exempted tables less defended than the ones they were exempted from. |
| `assertKnownWriteFields`, against what Postgres is actually given | **BUG** (class 36) — Drizzle drops unknown keys from the INSERT, so the "Postgres has the last word" backstop the comment named never existed. An all-unknown UPDATE compiled to `update "posts" set` — SQLSTATE 42601, returned to the caller as a 500 for their own typo. |
| `excludeFromApi` across every artefact rendered from a collection | **BUG** ×2 (class 37) — an unauthenticated `/api/docs` published `passwordHash` as readable, writable and filterable; the SDK's `Insert` and `Update` offered it as a field to send. |
| the autofill "only fill blanks" rule, over values as the service receives them | **BUG** (class 38) — arrays flattened to `tags.0`, dates flattened to nothing, both read as empty, both arrived pre-ticked for replacement. |
| `WebhookDispatcher`'s destination | **BUG** — `fetch(webhook.url)` with no scheme check, no host check and no redirect policy, returning the first 1000 bytes in `responseBody`. See the correction below: this surface had been swept and cleared. |
| the OAuth providers' base URLs, immediately after | clean **by a constraint now written down** — `createGitLabProvider` takes `baseUrl` from config and says why it must stay there: *"a caller-supplied instance URL would make this provider an SSRF primitive and an arbitrary-identity oracle in one step."* That is a requirement stated as a requirement, which is a different artefact from the same sentence used as a reason to skip a check. |

### A correction: a clean verdict that rested on a wrong premise

The 2026-08-07 table records this row:

> every outbound `fetch` with a non-literal URL — clean. OAuth endpoints are
> literals or config; `WebhookDispatcher` is instantiated by the developer, not
> from data.

The webhook audit disproved it. `WebhookDispatcher.deliver` called
`fetch(webhook.url, …)` — no scheme allowlist, no host check, no redirect policy,
no DNS pinning — and handed the first 1000 bytes of the answer back in
`WebhookDeliveryResult.responseBody`, which makes it a read primitive and not
merely a blind one. On GKE that reaches the node metadata endpoint, the
in-cluster API server and `postgres-rw`, and the class's own custom-headers
feature supplies the `Metadata-Flavor: Google` an unauthenticated GET needs.

The row is left above exactly as it was written. The thing worth correcting is
not the file that was missed — the right file was read — but the **inference**,
because the inference is the part that gets reused. Two things were wrong with
it.

The first: *"from config, not from data"* describes the shape of the code, not
who controls the value. A config is a string somebody types, and the skill that
teaches this exact class tells them where: *"Load webhook configs from
environment or database"* (`rebase-webhooks/SKILL.md:513`). The SaaS already
ships a `webhooks.url` column any member of the owning organization may write. A
missing guard in a shipped library is not excused by the absence, today, in this
repo, of a caller that abuses it — the library is what makes it reachable in
someone else's.

The second, and the more general one: the question a destination check answers is
not *who chose this URL* but **whose network position issues the request**. A
server-side `fetch` runs from inside the cluster, and the developer who typed the
URL is not the party the guard protects; it protects the pod's neighbours from
that developer's typo, from their compromised admin UI, and from their receiver's
`307` — which replays the POST body, the signature and every custom header at an
address no allowlist ever saw. Redirects alone make "who typed it" moot.

**What re-running this sweep now has to cover.** Enumerating `fetch(` with a
non-literal argument is still the right start; the verdict on each hit needs
three answers rather than one.

1. *Where does the process run?* A `fetch` in `packages/cli`, `packages/cms`,
   `packages/client` or `packages/app` runs on the developer's machine or in the
   user's browser, from that user's own network position, and is not this class.
   `packages/server`, `packages/server-postgres`, `packages/server-mongo`, and
   anything a function or collection callback can reach, are.
2. *Is there an enforced guard, independent of who supplies the URL?*
   `assertAllowedOutboundUrl` (`packages/server/src/services/outbound-url-guard.ts`)
   exists now and has exactly one caller, `webhook-service.ts`. The other
   server-side non-literal destinations are the OAuth providers, and
   `createGitLabProvider`'s `baseUrl` is the one that takes an instance URL. It
   is held safe by a doc comment, which is a constraint and not an enforcement —
   re-check it against every deployment shape that lets a tenant supply provider
   config.
3. *Is the response observable to the caller?* `responseBody` is what turned this
   from blind SSRF into a read primitive. A `fetch` whose answer is discarded is a
   smaller finding than one whose answer is returned, and the two should not share
   a verdict.

The lesson for the log itself: **a "clean" row is an assertion with a lifetime,
and the premise is the part that expires.** "Instantiated by the developer, not
from data" was true when it was written and is still true; only the inference
drawn from it was wrong. That the correction is even possible is because the row
recorded *why* it was clean rather than just that it was — so when a sweep clears
something on a premise rather than on a check, write the premise into the row,
and treat the premise, not the file, as the thing to re-test.

### The public check read the URL, the route served the key — 2026-10-05

Storage audit STORAGE-4. `publicObjectAuth` decides whether an anonymous read
is public, and when it says yes the authorize hook is not asked. It tested
`isPublicStoragePath(decodeURIComponent(rawPath))` — a predicate written for
client-side paths, which strips everything up to a `://` and a leading
`default/` bucket — while the route served `canonicalStorageKey` of the same
path, which folds `//` to `/`. `GET /file/notes://public/secret.txt` was
`public/secret.txt` to the check and the private `notes:/public/secret.txt` to
the route: served to anyone, past a hook that denied every read, and
`/metadata` minted a download token for it. The property test in
`storage-keys.property.test.ts` had found exactly this difference in August and
pinned it as harmless "because the routes derive the key from the URL path" —
the premise, not the check, was what nobody re-tested.

The derivation is one function now (`storage/requested-object.ts`:
wildcard → decode → `default/` bucket → canonical key), used by the route,
`publicObjectAuth` and `fileTokenAuth`; and the server decides on the key with
`isPublicStorageKey`, which parses nothing out of it.
`storage-public-decision.property.test.ts` is the guard: over generated paths,
through the real door, an anonymous read is let through exactly when the key the
route serves is public — both directions, so a narrower decision fails as well
as a wider one.

| checked | result |
|---|---|
| `GET /file/*`, `GET /metadata/*` — the anonymous "public" decision | **BUG** — fixed; it also refused public keys spelled `DEFAULT/public/x`, `public//x`, `./public/x` (fail-closed half) |
| `GET /file/*` — the shared-cache decision (`Cache-Control: public`) | **BUG** — `isPublicStoragePath(key)` read the key `default/public/x` (a folder called `default`) as public; fixed with the key predicate |
| `GET /metadata/*` — `public: true` vs. minting a token | clean before (it prefixed the bucket first); now on the key predicate too |
| `fileTokenAuth` — the path a token is compared with | clean — its own copy of the route's derivation, identical; now the shared function |
| `DELETE /file/*`, `POST /upload`, `GET /list`, `POST /folder`, TUS | clean on the key — each canonicalizes once and hands the same string to the hook and the controller |
| the storage *source* the hook is told, on every door | **BUG** — the hook got `storageId` as spelled while the registry served `canonicalStorageId` of it, so a hook guarding `"private"` by name approved `?storageId=%20private` and the private source served, deleted or took the write; it now gets the canonical id, and nothing for the default source |
| transforms and durable renditions | clean — cache and rendition keys are built from the served key; `isRenditionKey` reads a folded copy, but folded *wider* (case, `\`, NFKC), so it can only refuse more |
| client SDK, `useBackendStorageSource` | clean by direction — they only choose whether to skip the `/metadata` round trip; a wrong "public" builds a token-less URL the server refuses |
| the scaffolded `storageAuthorize` hooks | **BUG** — `isPublicStoragePath(key)` read `default/public/x` as public; templates use `isPublicStorageKey` |
| a raw `%` in a request path | was a 500 (`URIError`); the shared function refuses it as a 400 |
| local storage on a case-insensitive filesystem (macOS default) | **not fixed** — `PUBLIC/x` and `public/x` are one file there while the decision is on the key's text; development only, Linux and object stores are case-sensitive |

---

## 39. A refusal the database expresses as a number

Row-level security does not raise on a write it forbids. `USING` is a filter, so
a `DELETE` the policy rejects and a `DELETE` that had nothing to do are the same
statement with the same result: zero rows, no error. Every other authorization
failure in the stack throws — a missing permission, a bad token, a failed
`WITH CHECK` — and this one arrives as `rowCount: 0`, which is indistinguishable
from success unless somebody reads it.

The shape of the bug is therefore an *absence*: `await tx.delete(t).where(...)`
with the result discarded. It reads as finished code. The route above it then
answers `204`, the SDK resolves, the agent records that the order was refunded
and deleted, and the row is still there. Two gates that each work — an API key
scoped to `orders:delete`, a collection whose `securityRules` grant `service`
only `select` — combine into a caller that deletes nothing, forever, and is
congratulated every time.

Distinguishing the two cases needs one more read, on the **same RLS-scoped
handle**: if the target is still visible, a policy refused the write (403); if it
is not, there is nothing there for this caller (404, the same answer a `GET`
gives). Doing it on a privileged handle instead would answer for a different
caller and disclose the row's existence to someone who cannot read it — the
re-read has to be bound by the same policies as the write.
`explainZeroRowWrite` (`packages/server-postgres/src/services/write-denial.ts`)
is the one copy of that rule.

**Sweep:** `grep -rnE '(await|return) [a-z]+\.(delete|update)\(' packages/*/src`
and look at what happens to the result. A write whose row count is never compared
against what the caller asked for cannot report a refusal. The comparison is not
always against zero — a membership write names *n* links to remove, so anything
below *n* is the same defect.

**Watch for:** the levels below the row. A `DELETE authors/1/tags/5` removes a
junction row, not a tag, so the junction's own policies decide it; a save that
rewrites a to-many relation deletes a *set* of links. Both were still silent
after the row-level guard landed, and both are reachable from the same REST
surface as the row-level case.

**Watch for, too:** the mock that models the fix away. Three unit suites had
`delete: jest.fn(async () => undefined)` — a fake database that reports nothing
removed. Under the new guard they failed, correctly: what they described was a
database refusing every delete. A mock that omits `rowCount` is not a neutral
stand-in once `rowCount` carries meaning.

### Last sweep — 2026-08-09

| checked | result |
|---|---|
| `PersistService.delete` / `.save` (row-level UPDATE and DELETE) | already guarded, and now pinned by the readable-but-unwritable case rather than only the invisible-row one — the two answer differently (403 vs 404) and only one of them had a test |
| `RelationService.unlinkRelatedEntity` — `DELETE parent/id/rel/id` on a m2m | **BUG** — junction delete unchecked; the route answered 204 with the link intact |
| `RelationService.syncJunctionLinks` — the membership diff | **BUG** — a partial or fully-refused removal returned success, so the stored membership was not the one the save reported writing |
| `RelationService`'s FK stamping — the nine `update(targetTable)` sites | **same class, not changed here.** Two of them (`set fk where inArray(ids)`, and the one-to-one `set fk where id = ?`) have a knowable expected count and are silent today; the rest are "clear whatever is linked", where zero is legitimate. Guarding the first two also changes what a *nonexistent* target id does — today it is dropped without a word — and that is a behavioural decision about relation writes, not an RLS fix. Worth doing deliberately, with its own tests |
| `PersistService.deleteAll` | left as is: "remove everything I can see" makes no claim about a particular row, and zero is a legitimate answer |
| `deleteMany` / `saveMany` | clean — both loop the single-row path inside one transaction, so the guard and the rollback come with them |

### The read-side sibling — 2026-08-10

Widening the sweep from "a write that changed nothing" to "an operation the
caller asked for that did nothing" found the same defect pointing the other
way. `RelationService` answered `[]` for a relation it could not resolve, which
is what an empty relation looks like; and `buildSingleFilterCondition` returned
`null` for an operator it did not recognise, which drops the condition — so
`{ status: ["contains", "x"] }` filtered on nothing and answered 200 with every
row. A write that silently does nothing loses data; a read that silently does
nothing *shows* it.

The tell was in the same file. `buildRelationFilterPredicate`, five hundred
lines up, refuses an unknown operator and says why in its docblock: *"returning
`null` for an operator this cannot express would drop the condition"*. One of
the pair had been fixed and its twin had not — class 2, and class 31's
observation that these sites come in pairs.

| checked | result |
|---|---|
| `buildSingleFilterCondition`'s `default:` | **BUG** — unknown operator warned and dropped the condition. Now a 400 `UNKNOWN_FILTER_OPERATOR` naming the valid ones, matching what the wire layer already raises before the driver sees it |
| `resolveFilterTarget` (unknown filter *field*) | clean — already defaults to `error`, with `warn` as a deployment-wide opt-out |
| `realtimeService.ts`, sixteen swallowing catches | clean — each is a delivery or housekeeping concern, and the two that a caller waits on (`persistAndFanOut`, `handleChannelHistoryRequest`) already answer the client with an error frame |
| `orderBy` | already fixed — a typo'd sort is a 400 rather than an unsorted 200 |

### Widening it to every surface — 2026-08-10

The class generalises past queries and writes: **an operation a caller asked
for, that did not happen, reported as though it had.** Swept that way across
the server packages, with the caller's evidence as the test each time — what
does the client actually receive?

| checked | result |
|---|---|
| `finalize` in `tus-handler.ts` | **BUG, the worst of the sweep.** A resumable upload that could not be stored answered `204` with `Upload-Offset: <size>`, which in TUS *is* "I have your file". No controller returned quietly; a failing `putObject` was caught and logged. It also set `completed = true` before writing, and a completed upload is refused a retry and skipped by the stale sweeper — so the client was locked out of the one thing it could do and the bytes leaked. Now 503/502, and complete means stored |
| `cron-loader.ts` | **BUG.** Three kinds of unloadable file skipped with one `warn` each, nothing aggregated, and `GET /api/cron` listing only what loaded — so a job that failed to load looks exactly like a job nobody wrote. Its twin `loadFunctionsWithDiagnostics` had already been given `problems`, a summary and a count on the listing endpoint; the cron loader's docblock claims to follow that pattern and did not |
| `MongoDataService.delete` vs `PersistService.delete` | **divergent — since settled, see below.** Deleting a missing row threw 404 on Postgres and resolved quietly on Mongo, and each driver had a test asserting its own answer |
| `MongoConditionBuilder` | clean, and instructive — it already throws for an unknown operator, and its comment describes the exact Postgres defect fixed above. The pair was Mongo-fixed, Postgres-not |
| `collections/loader.ts` | clean — collects failures and throws, naming every file |
| `boot/bundle.ts` + `ensureCollectionSchema` | clean — a declared-but-missing entry is deliberately non-fatal for optional dirs (there is a test saying why), and the collections case is reported loudly one layer up with the rebuild command |
| `cron-store.tryClaimRun` | clean by this standard — it fails open on purpose and says so: a duplicate run beats a broken claims table stopping all cron |
| MFA pre-auth tokens (`verifyMfaPendingToken` / `verifyAccessToken`) | clean, both directions — a purpose-scoped token is refused as a session and vice versa, and `mfa-enforcement.test.ts` spends every string in the 401 body against a protected route |
| catch blocks with an empty body, all six server packages | none. 111 have a comment saying why, which is the standard this file asks for |

**Sweep, for the next pass:** `grep -rnE "logger\.(warn|error)" packages/*/src` and read the *next* line. `continue`, `return` and a fall-through to a success response are the three shapes. Then ask the question that separates this class from ordinary logging: **what does the caller receive?** If the answer is a 2xx, a resolved promise, or an empty list, the log line is the only place the failure exists — and nobody reads logs for an operation that reported success.

### When the two answers are both defended by a test — 2026-08-10

The `delete` divergence above is worth its own note, because it is the shape
that survives longest. Neither driver was *unreviewed*: Mongo's suite asserted
`"should not throw for non-existent entity"` and Postgres's asserted a 404 for
the same call, and both had passed for as long as they had existed. A test that
describes its own implementation's habit reads exactly like a test that
describes the contract, and it is the only kind of test that can make a
divergence stable — each side is defended, so each side stays.

What made it invisible from outside was a layer above being right. The REST
route reads the row before deleting it, so `DELETE /api/data/<c>/<id>` answered
404 on both engines; only in-process `rebase.data` callers and anyone writing
against the driver API could see the disagreement. A correct outer layer hides
an incoherent inner one until something bypasses it — which is what
`rebase.data` in a callback, a cron job, or a custom function does.

Settled toward rejecting, on three grounds and not on taste:

  * The REST layer already answers 404, so a quiet resolve made the driver API
    disagree with the HTTP API about one operation.
  * A caller cannot tell "deleted" from "there was nothing there" without it,
    and those are different facts about whether the caller's model was stale.
  * On Postgres, "matched nothing" is *also* how a policy refusal arrives —
    `USING` filters the `DELETE` rather than raising — so a driver that resolves
    on zero rows reports a refused delete as a completed one. That is class 39
    itself, which means the Postgres side could not have been made quiet without
    reintroducing the defect the class is named for.

**Watch for:** the fix that leaves the rule in two places. Conforming Mongo and
stopping there would have left two suites each asserting the same thing about
its own driver — the arrangement that produced the divergence. The rule is on
`DataDriver.delete` now, and the assertions are a kit in
`packages/server/test/contract/delete-contract.ts` that both suites run: Postgres
in its container e2e, Mongo on `mongodb-memory-server`. They cannot share a
runner — `@corabase/server` depends on neither driver — so what is shared is
the rule, not the harness.

**Watch for, too:** the third implementation. `packages/firebase`'s Firestore
driver is typed `DataDriver` and does *not* honour this: `deleteDoc` resolves
for a missing document, and reporting otherwise costs a read on every delete. It
runs in the browser against Firestore's own semantics rather than behind
`rebase.data`. That exception is written into the interface docblock, because an
undocumented exception is how the next person concludes the contract is
advisory.

### The same class on the caller's side — 2026-08-10

Sweeping the client and the admin turned the question around. On the server the
shape is a skip; in a UI or an SDK it is an **empty success** — a resolved
promise, a `{}`, a state update that says the thing happened. Same defect, and
harder to see, because an empty result is a perfectly ordinary thing for a
read to return.

| checked | result |
|---|---|
| `transport.request` in `@corabase/client` | **BUG.** A body that failed `JSON.parse` left `body = {}` and, on a success status, returned it. `find()` answered `{}` instead of an array with nothing thrown. Point the base URL at the frontend's own host and the SPA fallback answers 200 with `index.html` — so the misconfiguration the 404 branch explains at length arrives, in its commonest form, as an empty success. Now `INVALID_JSON_RESPONSE`, quoting the first 120 characters. The post-refresh retry was a second copy of the same block and had it too |
| `useJsonCollectionsConfigController` | **BUG ×3.** `updateCollection`, `saveProperty` and `deleteProperty` persisted from inside `setCollections(prev => …)`, fire-and-forget behind a `console.error`, while the same hook's `saveCollection`, `deleteCollection` and `updatePropertiesOrder` awaited. The editor reported schema changes the store had refused — and a `setState` updater with a side effect in it runs twice under `StrictMode`, so each save also wrote twice in development |
| `CollectionViewBinding`'s count fetch | clean — a failed count reports `undefined`, which is "unknown", not a wrong number |
| success toasts across admin/studio | clean — every one sampled sits after the `await` it reports on |
| `allSettled` with uninspected rejections (3 sites) | clean — all three are shutdown or cleanup paths, and two say in a comment why a rejection must not break shutdown |
| boolean-returning functions used as statements | clean — the ones that look dropped (`registerMultiple`, `setDataSources`) answer "did this change anything", not "did this work" |

**Sweep:** for a UI, find the state update and ask what happens to it when the
write fails; for an SDK, find every `catch` around a parse or a fetch and ask
what the caller gets. The tell in both is a **default value produced inside a
failure path** — `{}`, `[]`, `undefined`, or a state update issued before the
promise resolves. A default is an answer, and a failure is not.

### Sweeping on the tell rather than the symptom — 2026-08-10

The previous passes hunted shapes: a `warn` before a `continue`, a `catch` that
logs. Those run out. The tell recorded above — **a default value produced inside
a failure path** — is mechanical enough to grep for and does not:

    catch { return [] }   catch { return null }   catch { return undefined }

Sixty-eight sites across the six server and client packages, forty-eight of them
without so much as a log line. Almost all are right, and reading them is the
fastest tour of what "right" looks like here: `tryCanonicalStorageKey` returns
`null` so a download token "simply matches nothing"; `canonicalRedirectUri`
returns `null` and its caller reads it as *not allowed*; `searchColumnNames`
returns `[]` and says the malformed block "is reported at boot, loudly".

Every one of those defaults is safe because it is the **conservative** answer —
deny, exclude, no-match. The one that was not:

| checked | result |
|---|---|
| `toPattern` in `write-validation.ts` | **BUG.** `undefined` for a `validation.matches` that will not compile, and the caller reads `if (pattern && !pattern.test(value))` — so a typo'd regex does not reject writes, it *removes the rule*. Every value passes, for the lifetime of the deployment. `undefined` here means "no pattern", and "no pattern" is the permissive answer |
| `targetOf` / `relationColumn` in `drizzle-conditions.ts` | clean — an unresolvable target degrades to "column not found", which throws |
| the storage controllers' `null` returns | clean — "not found", which is what the callers ask about |

So the question to ask of a default is not whether it is documented but **which
way it fails**. A default that denies, excludes or reports nothing-found is a
decision; a default that permits is the rule going missing.

And the fix for that one was not at the site. Refusing every write over a config
author's typo blames the caller for someone else's mistake — the runtime comment
was right about that. What was missing was anyone telling the author, so the
check went where this repo already puts config defects with no runtime signal:
`validate-config.ts`, at boot, fatal. The lenient branch stays, pointing at it.

---

## 40. Check-then-act where the backstop exists but its failure is untranslated

The textbook version of this class is a missing guarantee: two callers read
"no such row", both write, and the uniqueness the check promised is gone. Swept
for that here — registration, MFA enrolment, magic links, identity linking, cron
claims, idempotency keys — and the guarantee held every time. Every check has a
unique index, an `ON CONFLICT`, an upsert or a claim row behind it, and where
one did not the repair is already in the history.

What was missing is one layer further out: **what the loser is told**. A check
that exists at all exists because the answer matters to the caller — and the
race path returned a different answer from the sequential path for the same
situation.

`POST /auth/register` reads `getUserByEmail` and answers `409 EMAIL_EXISTS`.
Two clicks on a signup button are two concurrent POSTs; both complete that read
before either insert, and the loser's insert raises 23505 on Postgres or E11000
on Mongo. Neither `createUser` mapped it, so it reached the central handler
unclassified and came back **500 "Internal Server Error"** — the person who
double-clicked is told the server is broken rather than that they already have
an account, and the operator goes looking for a fault that is not there.

Note what is *not* wrong: no deployment ever gets two accounts on one address.
The data is right and the report is wrong, which is why this survives review —
reading the check finds nothing, reading the index finds nothing, and the defect
only appears when you ask what the second caller receives.

**Sweep:** find each check that gates a write, then find the constraint behind
it, then ask **what the constraint's violation turns into**. Three answers and
only one is right:

| the write | the loser gets | verdict |
|---|---|---|
| unmapped insert | 500 from an unclassified driver error | the defect |
| `ON CONFLICT DO NOTHING` / upsert | success, idempotently | right where repeating is a no-op — `linkUserIdentity` on both engines |
| mapped violation | the same 4xx the sequential path gives | right where the caller must know — `createUser`, and `PersistService` for collection writes |

**Watch for:** the difference between those last two being a *decision*. Linking
an identity twice is the same request twice, so the second may quietly succeed.
Registering an email twice is not, so the second must be told. A driver that
picks one of the two by accident is picking a product answer in an insert
statement.

**Watch for, too:** the pair. Both engines had the same hole because each was
written from its own habit rather than from a stated rule — the third time that
shape has produced a finding in this document (`delete`, the filter operators,
this). The rule now sits on `UserRepository.createUser`, where both can read it.

---

## 41. A capability the router mounts and the engine cannot provide

A driver that does not implement something writes a stub. The stub is honest —
it throws, or answers `null` — and the routes above it are mounted for every
backend regardless, because mounting is decided by the auth config and not by
which engine is underneath. So the stub is not a placeholder waiting for an
implementation: it *is* the production behaviour on that engine, for every
caller, every time.

That makes what it throws a user-facing answer, and a bare `Error` is the wrong
one. The central handler classifies an unclassified error as a 500 — and
sanitizes a 500's message on the way out, which is right for a database error
carrying schema internals and exactly wrong here. `POST /auth/mfa/enroll` on a
Mongo backend answered `500 "Internal Server Error"` while the sentence that
explained it, "MFA is not implemented for MongoDB", stayed in the server log.
The person switching on two-factor authentication saw a broken server; the
operator got a ticket about a fault that does not exist.

`init.ts` already had the shape for this, for admin surfaces it mounts and
cannot serve: *"They answer 501 instead, and stay mounted to say why."* An
unimplemented capability is a 501 with the engine and the remedy named, not a
500 with the reason stripped.

**Sweep:** `grep -rn "not implemented\|not supported" packages/*/src` and, for
each, find whether anything routes to it. A stub reachable from a mounted route
is production behaviour. Then read what it throws: a bare `Error` is a 500 with
its message removed.

**Watch for:** the reads in the same group. Six MFA writes throwing had four
sibling reads answering `[]`, `null`, `false`, `0` — and those are *correct*,
because no factor can exist on that engine, which is also what keeps
`assertMfaSatisfied` from gating every login on a backend that has no factors
to gate on. Making a group consistent by turning them all into throws would
have taken the login path down. The rule is not "stubs must throw"; it is that
a stub must answer the question it is actually asked, and a read asked "are
there factors?" can answer truthfully while a write asked to store one cannot.

**Watch for, too:** this being the fourth finding this session from one rule
implemented twice, after `delete`, the filter operators and `createUser`. The
sweep that found it is worth keeping: take the interface, list the methods both
drivers implement, and diff the refusals each can raise. Two engines answering
one question differently is the contract being written twice.

---

## 42. A second door into the same operation

A capability that can be reached two ways gets its checks written on the way
that was built first. The other way keeps working — it authenticates, it scopes,
it writes — and is missing whichever rules live in the first door's *route*
rather than in the thing both of them call.

`assertKnownWriteFields` and `assertWriteValuesValid` were called from
`api-generator.ts` and nowhere else. The WebSocket `SAVE` handler took the
client's payload straight to `driver.save`, so
`PATCH /api/data/users/1 { age: 999 }` was a 400 naming the rule and the same
write over the socket was stored. Everything else about that path was enforced —
auth, an RLS-scoped delegate, the driver's own column check — which is what
makes it hard to see: the door is not open, it is missing one lock.

The socket's own `requireAuth` comment had already named the problem after the
previous divergence: *"this socket is the other enforcement point for one
product decision, and while it computed the answer itself it computed a
different one."* The same sentence applies to the next decision along.

**Sweep:** list what a request passes through on the primary path, in order,
and then walk every other entry point asking which of those it repeats. For
this codebase the doors are the REST router, the two WebSocket servers, the
in-process `rebase.data`, and the auth adapter's own writes. A check that lives
in the route is a check only that route has.

**Watch for:** where the shared rule should live. Moving these into the driver
would have covered every door at once and changed what a `beforeSave` callback
means — the driver validates after callbacks, the route validates before, and
in-process writes are trusted server code the REST layer deliberately does not
validate. So the rule went to the boundary each door owns, as one exported
function, rather than to the funnel underneath them.

**Watch for, too:** the payload that carries its own rules. `SaveProps` has a
`collection` field and it is client-supplied — validating against *that* would
let a caller send an empty properties map and choose to be unvalidated. The
collection has to come from the registry, by path. There is a test for it,
because the mistake is invisible: everything works, and nothing is enforced.

**The same class one layer out: the answer, not the check (2026-09-14).** A
refusal is decided once, in the driver, and then each door has to turn it into a
response. REST's error handler recognised two classes as errors that chose
their own answer: the server's `ApiError`, and the browser-safe `RebaseApiError`
that a collection file throws because it cannot import the server package. The
two WebSocket catch blocks listed only `ApiError`. Every collection-callback veto
is a `RebaseApiError` (`toCallbackError`, `callbackRefusal`), so REST answered
400 `CALLBACK_REJECTED` with the author's message and `details.stage`, and the
socket answered `INTERNAL_ERROR`, which production turns into "An unexpected
error occurred". The veto still held. But the admin panel writes through the
socket, so it reported the refusal as a server failure. Each door's list had
been written by hand, and the socket's list stopped at the class that existed
when it was written. The fix follows this class's rule: one exported predicate,
`declaredErrorAnswer` in `@corabase/server`, which every door that turns an
error into an answer now calls.

**Sweep (2026-09-14)**, checking every place an error becomes a response:

| door | result |
|---|---|
| REST `errorHandler` | clean. This was the reference, and it now calls `declaredErrorAnswer` instead of keeping its own inline copy. |
| functions router | clean. It installs `errorHandler` itself. |
| MCP tools | **BUG** (found 2026-09-27, fixed in 573ded54c). They do not call REST: they call the driver directly, and answered every error but their own `McpToolError` with "usually a permission rule", a callback's veto included. The catch now reads `declaredErrorAnswer`: a declared 4xx passes its message to the model, and a declared 5xx and anything undeclared stay masked, which is stricter than REST, as the realtime subscriptions are. |
| Postgres socket, request frames (`SAVE`, `DELETE`, `FETCH_*`…) | **BUG**: it recognised `ApiError` only. Fixed. |
| Mongo socket, request frames | **BUG**: same. Fixed. |
| Postgres realtime subscriptions (`sanitizeErrorForClient`) | **BUG**: it read `statusCode`, and `RebaseApiError` spells it `status`, so a 403 thrown from `afterRead` arrived as "Could not load data … Check server logs" with no code. Fixed. It still hides 5xx messages, which is deliberately stricter than REST. |
| Mongo realtime subscriptions | **BUG**, and a different class: a failed fetch was logged and nothing was sent, on the first load and on every re-fetch, so the subscriber was never told and its view stayed loading. Fixed: both fetch paths send an `ERROR` frame keyed by `subscriptionId`, through the same delivery slot rows use, so a straggler cannot report over newer rows. A 4xx keeps its message, code and `details` through `declaredErrorAnswer`. Anything else, a declared 5xx included, is masked as on Postgres. |
| in-process `listenCollection` / `listenOne`, both backends | **BUG**, the same gap one door over. `MongoDriver.listen*` passed the realtime service no error callback, so neither the first fetch nor a re-fetch reached `onError`. Postgres reported the first fetch, but its driver-refetch `catch` blocks only logged, so the listener kept its last rows as if they were current. Fixed: the listener's `onError` is stored on the subscription record on both backends, called through the delivery slot, and handed the error as thrown (trusted code, nothing masked). `RealtimeProvider.subscribeTo*` now declares the optional `onError`. The multi-source router re-listed three arguments and would have dropped it; it now forwards all of them. |
| Postgres in-process listener, first fetch | **BUG, security**, reproduced against a real database (2026-09-15) and fixed. `PostgresBackendDriver.listen*` ran the first fetch itself, outside the realtime service, on the base driver. With `rlsUserRole` set, a `withAuth(user)` listener's first delivery held every user's rows, and `listenOne` handed over a row the user's policy denies. `injectAuthContext` stamped the user onto the subscription only after that read, and left out `isAnonymous`, so a guest's re-fetches also passed a policy that excludes guests. The first delivery took no slot (class 44): a held first fetch landed over a newer re-fetch, and after unsubscribe. `listenOne` dropped `null`, so a deleted or missing row was never reported. And the hand-listed query dropped `logical`, so an `or(...)` listener was handed every row. Fixed the Mongo way: `RealtimeService.startDataDriverSubscription` takes the subscriber's identity at registration (`authContextOf`, the same helper `withTransaction` uses), then runs the first fetch through `fetchCollectionWithAuth` / `fetchEntityWithAuth` in a delivery slot. A failure goes to `onError` through that slot, as thrown. |
| Postgres socket error frames | **BUG**: the first fetch and both re-fetches sent their error frame without the delivery slot. A failed straggler marked a view that already showed newer rows as failed, and a failure from a cancelled or replaced subscription reached the one now under its id. Fixed: all four `catch` blocks go through `reportSocketFetchFailure`, which always logs and sends only while the fetch holds the newest slot. The plain `canDeliver()` check would have regressed one case: the send itself throwing (a row that will not serialise) after the check claimed the slot. That answered with an error frame before, and would have left the view loading. `mayReportFailure()` also says yes to the delivery that already holds the slot. Mongo's `reportFetchFailure` had the same gap, and now uses the same predicate. A failure before any slot is claimed is the subscribe itself failing, synchronously, and is still sent. |
| The guest flag, every door | **BUG, security**, reproduced and fixed (2026-09-15). A guest has a real uid, so `isAnonymous` is all that tells it from an account, and `policy.registered()` reads it. Six places dropped it, all found by guests reading rows a `registered()` rule withholds, against mongod and a real Postgres. Mongo socket: neither sign-in path stored the flag, `getScopedDelegate` wrote `isAnonymous: false`, and subscriptions sent `{ uid, roles }`. Mongo in-process listener: `AuthenticatedMongoDriver.authContext()` was `{ uid, roles }` and `scopedDriver` rebuilt the user with `as User`. `checkOperation` (common) built its policy context without it, so every Mongo row-in-hand decision (`fetchOne`, `save`, `delete`) let a guest through on every door, REST's `GET /:id`, `POST`, `PATCH` and `DELETE` included, and the admin UI's `can*` gating agreed. Postgres socket: the session had the flag from a JWT, but request frames wrote `false`, and the adapter sign-in never stored it (so its subscriptions lost it too). Also found: a Mongo socket with no session (`requireAuth: false`) was served by the base driver, which applies no rules, so it read every row and wrote anywhere. And the Postgres socket scoped the same caller as a guest on request frames only. Fixed with one identity per socket (`sessionUser` on Mongo, `sessionAuthContext` on Postgres), a no-session socket scoped as the anonymous user as REST scopes it, `isAnonymous` required on both sockets' session type, and the flag carried through the Mongo realtime service and `checkOperation`. REST's two middlewares were right and are now pinned. |
| Postgres in-process listener, fields it does not carry | **OPEN**, found while fixing the first fetch. `vectorSearch`, `page` and `withDeleted` are still not stored with the subscription. The socket refuses `vectorSearch` with `VECTOR_SEARCH_NOT_LIVE` and turns `page` into an offset; the in-process listener ignores both, so `.vectorSearch(…).listen()` in server code gets an ordinary listing. Mongo's in-process listener drops `vectorSearch` too. |
| Postgres `RealtimeProvider.subscribeTo*` | **OPEN**, no caller in the tree. On Postgres they only register: no first fetch, and `logical` and `offset` are left out of the stored request. Mongo's run a first fetch. Anything reaching Postgres through the multi-source router's `subscribeTo*` would wait for the first write before hearing anything. |
| socket error frame → SDK | **gap**: the client read only `message` and `code`, so `e.details` was always empty over the socket. Fixed: frames carry `details` and the client passes them on. `status` stays `undefined`, because a frame is not an HTTP response. |
| in-process `rebase.data` | n/a: nothing is translated, so the caller gets the `RebaseApiError` itself. |

Gates: `test/e2e/socket-callback-refusal-e2e.test.ts` (server-postgres) and
`test/websocket-callback-refusal.test.ts` (server-mongo) send real vetoes
through a real socket under `NODE_ENV=production`: all four hooks on Postgres,
and `beforeSave` and `beforeDelete` on Mongo, which are the ones its driver
converts. The Postgres file also checks that a real fault stays masked. Thirteen
mutations each turned a test red. They covered the sockets falling back to
`ApiError` only or dropping `details`, the predicate losing `RebaseApiError`,
answering every error, or answering one with no status, REST skipping the
predicate, the subscription path reading only `statusCode`, and the client
dropping `details`.

`test/realtime-subscription-error.test.ts` (server-mongo) subscribes over a real
socket, also under `NODE_ENV=production`, to collections whose `afterRead`
throws a 403 `RebaseApiError`, a plain `Error` and a declared 503. It checks
the first load of a collection and of a row, and a re-fetch after a successful
load. Two cases in `test/realtime-delivery-order.test.ts` pin the delivery slot.
Nine mutations each turned a test red, and reverting the fix turns every
socket case red.

The in-process fix is gated on both backends against a real database.
`test/realtime-subscription-error.test.ts` (server-mongo) has four listener
cases, and `test/e2e/listener-fetch-error-e2e.test.ts` (server-postgres) has
four more. Each checks with `toBe` that the listener gets the thrown instance,
on a collection, on a row, through `withAuth`, and on a re-fetch after a
successful load. Four cases in the Postgres `test/realtime-delivery-order.test.ts`
pin the re-fetch report and its delivery slot, and one in
`packages/server/test/routed-realtime-service.test.ts` pins the router.
Reverting each of the four fixes on its own (the Mongo driver, the Postgres
refetch `catch` blocks, the Postgres driver's registration, the router) turns
its cases red. So do four narrower mutations: `listenOne` alone on each
backend, a copy of the error instead of the error, and the delivery slot
skipped.

The Postgres first fetch is gated by `test/e2e/listener-first-fetch-e2e.test.ts`.
It runs against a real Postgres as a superuser with `rebase_user` provisioned,
which is the posture where the base connection bypasses RLS. It has ten cases:
scope for a collection, a row and a guest; a base-driver listener whose first
rows match its re-fetch; a first fetch held open in `afterRead` while a newer
re-fetch lands, for a collection and a row; unsubscribe during that fetch; a
deleted row; a missing row; and an `or(...)` group. All ten failed before the
fix. Seven cases in `test/realtime-delivery-order.test.ts` pin the service's
slot, `null` and identity. Nine in `test/postgresDataDriver.test.ts` pin what
the driver hands over: the user's identity with `isAnonymous` and claims, a
request-bound driver's own user, no identity on the base driver, the whole
query, and `null`. Ten mutations each turned the tests written for them red: the identity not passed, passed
without `isAnonymous` or claims, or ignored by the first fetch; the slot
skipped for rows or for the error; `null` dropped or sent as `undefined`;
`logical` dropped; and a request-bound driver's user ignored.

The socket frames' slot is pinned by ten cases in the Postgres
`test/realtime-delivery-order.test.ts`. Four still send: nothing newer on the
first fetch or on a re-fetch, rows that fail to serialise, and a subscribe that
throws before its fetch starts. Six must not send: a straggler behind newer
rows, on a collection's first fetch, a collection re-fetch, a row's first fetch
and a row re-fetch, then after unsubscribe, and to a subscription replaced
under the same id. Reverting the fix turns the six red and leaves the four
green. Unslotting each of the four `catch` blocks alone turns its own cases
red, and so do the plain `canDeliver()` check and skipping slot-less failures.
On Mongo, one case in `test/realtime-delivery-order.test.ts` and one
real-socket case with an `afterRead` that returns a `BigInt` turn red without
`mayReportFailure()`.

The guest flag is gated on both engines against a real database.
`packages/server-mongo/test/guest-identity-e2e.test.ts` runs mongod and the real
socket on a real HTTP server, with adapter and JWT sign-in and an
unauthenticated socket. It also covers in-process listeners and the scoped
driver calls REST makes, over a collection whose only rule is
`policy.registered()`. `packages/server-postgres/test/e2e/socket-guest-identity-e2e.test.ts`
runs a real Postgres as a superuser with `rebase_user`, JWT and adapter
sign-in, and a guests-only table for the socket with no session. Against the
unfixed code, 14 of the Mongo file's 18 cases failed: every guest and
anonymous case, plus one account case whose row a guest had just deleted. 7 of
the Postgres file's 10 failed. `test/policy-registered.test.ts` (common) pins
`checkOperation`, and `packages/server/test/rest-guest-identity.test.ts` pins
both REST middlewares. Fifteen mutations each turned a case red: the flag
dropped at each Mongo sign-in, in `sessionUser`, in the subscribe context, in
`handleClientMessage`, in `scopedDriver`, in `authContext()` and in
`checkOperation`; the base driver handed back to a socket with no session; the
flag dropped from the Postgres request frames, adapter sign-in and
`sessionAuthContext`; the socket with no session read as a guest again; and
each REST middleware dropping it.

### Creating a user: the hook's report, read on one door — 2026-09-14

A create hook (the collection's `auth.onCreateUser` or the backend's
`AuthHooks.onAdminCreateUser`) reports that it owns delivery, whether it sent an
invitation, and the temporary password it chose. The collection REST route read
all three before deciding whether to send Corabase's own invitation.
`POST /admin/users` called the finalize step directly and read none of them.
With email configured, it sent Corabase's invitation after the hook's and left the
hook's password out of the response. A hook that sent its own invitation came
back as `invitationSent: false`.

The decision lives in `completeUserCreation` now, and both doors hand it the
prepare step's whole result. `admin-create-hook-delivery.test.ts` runs every case
through both doors from one adapter. The old route turns the six admin-door
cases red. Disabling the hook branch inside the shared function turns all twelve
red.

Swept by listing what each create door decides on its own:

| decided per door | result |
|---|---|
| whether a hook already delivered (`hookHandledEmail`, `invitationSent`, `temporaryPassword`) | **BUG** — fixed, above |
| the response's delivery fields | clean — `completeUserCreation` builds them for both |
| which hook runs | clean — both call `prepareAdminUserValues` |
| what is persisted | **OPEN** — the REST route saves every value the prepare step returns. `POST /admin/users` saves five of them (`email`, `passwordHash`, `displayName`, `photoUrl`, `metadata`), so the `emailVerified: true` the built-in prepare step sets is dropped and both repositories store `false`. Accepting the invitation does not verify the account, and `decideOAuthAutoLink` refuses to link an OAuth sign-in to an unverified account that has a password. The same user created through the REST route is verified. |
| `beforeUserCreate` | **OPEN** — fires on `POST /admin/users`, registration and `UserManagementAdapter.createUser`, not on the collection REST route. That route writes through `driver.save`, so it runs collection callbacks instead: validation that has to hold on every create has to be written twice. Every other data door into the auth collection now creates users the way that route does (2026-09-27): `POST /users/bulk`, a `_batch` create, the Postgres socket's `SAVE` and MCP's `create_document` all go through `createUserThroughAuthCollection` (the adapter's `prepareUserCreation`, then `completeUserCreation`). Before, they wrote the row as any table's: no password, no invitation, the email as typed, no `onCreateUser`. So `beforeUserCreate` is now missing from one shared step instead of five separate doors. An upsert on the auth collection (`?on_conflict=`, bulk, `_batch`, socket), which took neither the create rules nor the update rules, is refused with a 400 `INVALID_CONFLICT_TARGET` on every door since 2026-10-11 (`assertNoUserUpsert`). |
| `client.admin.createUser`'s return type | **OPEN** (class 21) — `{ user: AdminUser }` in `@corabase/types`, `@corabase/client` and Studio's editor typings, so a TypeScript caller cannot read the route's `temporaryPassword`, `invitationSent` or `emailDeliveryFailed` without a cast. `resetPassword` declares all three. |

### The same door, one rung lower: the path itself — 2026-09-14

The write-validation above resolves the collection from the registry by path and
then trusts the door to only ever be handed a *registered* path. The Mongo
realtime socket was the door that wasn't. It forwarded `FETCH_COLLECTION`,
`FETCH_ONE`, `SAVE`, `DELETE`, `COUNT`, `CHECK_UNIQUE_FIELD` and the
`subscribe_*` frames to the driver with the client's `path` unexamined, and on
MongoDB there is nothing behind the driver to catch an unregistered one:
`MongoDataService.getCollection` maps any path to a physical collection by name,
and `AuthenticatedMongoDriver` short-circuits **open** when the registry does not
resolve the path — `authorize(undefined)` returns `true`, and
`buildMongoFilterFromSecurityRules(undefined)` returns "match all". So a signed-in
non-admin — or an anonymous client where `requireAuth` is off — could name the
auth store as the path and read `rebase_users` (password hashes), write
`rebase_user_roles` to make itself an admin, overwrite a password hash, or delete
refresh tokens.

This is class 42 with the check one rung lower than last time: not "does this
payload validate" but "is this path a collection this backend serves at all." The
REST door answers it *structurally* — it mounts a route per registered slug and
404s the rest (`createUnmatchedRoute`), and a nested path cannot underscore-
collapse onto a two-segment auth-table name — so nothing about REST had to be
fixed. Postgres does not have the hole because the database is the backstop the
Mongo driver lacks: an unregistered table name is queried under `rebase_user`,
and RLS on the auth tables refuses. Mongo has no such floor, which is why the
socket has to be the one — the same reasoning `securityRuleFilter.ts` already
gives for enforcing rules in-process at all. The fix is one `assertRegisteredPath`
at the socket boundary, refusing fail-closed with `NOT_FOUND` on every data verb
and both subscribe types; it is the family member of `securityRuleFilter`'s "a
request that cannot be authorized is not served."

Root cause is also class 10's shape (*a missing prerequisite grants instead of
refusing*): the prerequisite here is "a resolvable collection," and its absence
opened the check rather than closing it. Fixing the socket door is the reachable
fix; the `if (!collection) return true` in `authorize` and the `MATCH_ALL` for an
undefined collection remain fail-open by construction, now unreachable from the
socket because no unregistered path gets past it, and unreachable from REST and
in-process because those only ever pass a resolved collection.

**Sweep (2026-09-14):**

| checked | result |
|---|---|
| Mongo socket `FETCH_COLLECTION` / `FETCH_ONE` / `COUNT` / `CHECK_UNIQUE_FIELD` | **BUG** — unregistered path read the auth store; `authorize(undefined)`/`MATCH_ALL` opened. Fixed: `assertRegisteredPath`. |
| Mongo socket `SAVE` / `DELETE` | **BUG** — same, for writes: self-grant admin, overwrite a hash, delete tokens. Fixed. |
| Mongo socket `subscribe_collection` / `subscribe_one` | **BUG** — a subscription is a read that re-runs on every write; leaked the same rows. Fixed (refused with the subscription id). |
| REST single, nested, `_batch` on Mongo | clean — routes mount per registered slug; unknown top-level 404s, and a nested path cannot collapse onto a 2-segment table name. |
| in-process SDK / functions on Mongo | clean — trusted server code, and it only ever addresses registered collections; the registry is filled with all of them at boot. |
| Postgres socket, same frames | clean — an unregistered table is queried as `rebase_user`; RLS on the auth tables refuses. The database is the backstop Mongo lacks. |
| `authorize(undefined)` / `MATCH_ALL` fail-open itself | **OPEN by construction, now unreachable** — left as-is because a resolved collection with no `securityRules` is a legitimate "allow", and every door now resolves the collection or refuses before the driver sees it. |

Gate: `packages/server-mongo/test/websocket-unregistered-path-e2e.test.ts` seeds
the auth store through `MongoUserService`, registers only an unrelated `notes`
collection, and sends the frames an attacker would over a real `ws` client to a
real HTTP server against `mongodb-memory-server`. Five mutations — drop the guard
on each of `FETCH_COLLECTION`, `FETCH_ONE`, `SAVE`, `DELETE`, and the subscribe
frames — each turn exactly one case red.

---

## 43. Acquired, then lost before anything could release it

A resource is created, connected, and only then stored in the field that the
rest of the class cleans up. Everything between those two moments can throw, and
if it does, nothing knows the resource exists: `stop()` closes the field, the
reconnect timer closes the field, and the field is still undefined.

Both LISTEN clients had it. `connect()` resolved — the socket was open — and the
`LISTEN` statement was what failed, which is the case that makes this reachable
rather than theoretical: a revoked privilege, a transaction-mode pooler
refusing session state, a channel the server will not take. The reconnect timer
then opened another connection three seconds later, and the failure repeated,
one stranded backend per attempt, until the database stopped accepting them —
surfacing somewhere else entirely as an exhausted pool.

**Sweep:** `grep -rnE "await .*\.connect\(\)|= await open\(|\.acquire\(\)"` and
for each, ask what closes it *on the path that threw*. A `finally` answers it; a
release at the end of the happy path does not; and a release keyed on a field
that is assigned after the risky work is the trap — it reads like cleanup and
covers nothing.

**Watch for:** the handover. The fix is a local that holds the resource until
the field adopts it, cleared on success so the failure path cannot close a
connection the class now owns. Both halves matter: without the clear, a
successful start closes its own listener.


---

## 44. Concurrent refreshes of one view, delivered in whatever order they finish

A subscription's update is a *re-fetch*: something happens, the server reads the
current state and hands the client the whole answer. As soon as more than one
thing can start a re-fetch, two are in flight at once — and the one that started
first can finish last. The callback replaces everything the client has, so the
client goes back to the state before the change and stays there, silently, until
something else touches that collection.

The MongoDB realtime service had three independent starters for one
subscription: the initial fetch at subscribe time, the change stream, and
`notifyUpdate` after a save. The initial fetch is the reliable way in, because it
is dispatched fire-and-forget and the change handler is registered *after* it —
so any write in that window produces two fetches with nothing ordering them.

Two neighbours fall out of the same missing check, and they are worth naming
separately because they read as different bugs:

- **Cancelled.** The subscription is gone by the time the fetch lands, and the
  callback belongs to a client that stopped listening. A `has(id)` check before
  the await does not answer this; only one after it does.
- **Replaced.** `subscribeToCollection` unsubscribes before re-registering, so
  one id can name a *different* subscription by the time an old fetch returns —
  and the previous filter's rows are delivered to the new subscriber.

**Sweep:** find every callback invoked after an await, and ask what guarantees
it is still the newest answer *and* still wanted. A sequence number taken before
the await and checked after it answers all three at once. Synchronous deliveries
have to claim a slot too: a `delete` notification carries no fetch, but it is the
newest fact about the row, so it must be able to close the door on a re-fetch
still in flight rather than be overwritten by one.

**Watch for:** a debounce read as a fix. It collapses a burst into one refetch
and does nothing about two refetches that overlap — the Postgres realtime service
debounces per subscription and still races, and it re-checks the subscription map
before the await rather than after. Debouncing changes how often the race is
reachable, not whether it is.


---

## 45. A key the renderer answers with its own name

Lookup by string is a contract nothing checks. `t("sort_then_by")` compiles
whether or not anything declares `sort_then_by`, and i18next answers a key it
does not know with *the key* — not an error, not empty, not the English. The
literal string `sort_then_by` is rendered into the interface as if it were a
translation, and it looks like a translation to every automated check that runs
over it: the types are satisfied, the component renders, the test asserting the
element exists passes.

The multi-column sort menu shipped six of them. `sort_then_by`, `sort_move_up`,
`sort_move_down`, `sort_remove_key`, `sort_ascending` and `sort_descending` were
referenced by `SortButton.tsx` and declared by none of the seven locale files,
so the popover's section heading read "sort_then_by" and every tooltip on it
read like a variable name. Nothing failed. Every one of those keys was on a
control added in the same change as the feature, which is the pattern: the
strings that go missing are the *new* ones, because the old ones were added when
somebody was thinking about the catalogue.

A second shape hides the same defect behind an apology for it:

```tsx
{t("save_entity_before_subcollections") ?? "You need to save your entity first"}
```

The `??` never fires — `t` returns the key, which is truthy — so the fallback is
dead code that reads as a safety net and is the tell that the author was not
sure the key existed. It did not.

**Sweep:** collect every literal key the source passes to the lookup and check
it against the catalogue. This is a text scan, not a type: the whole class
exists because the type is `string`. Ask the same of any other
lookup-by-string — icon registries, property-config ids, slot names, feature
flags — and specifically of the ones whose miss returns something *plausible*
rather than throwing.

**Watch for:** a fallback catalogue that hides the gap one level down. English
seeds every other locale here, so a key added to `en.ts` alone renders in
English rather than as an identifier — milder, invisible in an English-language
review, and 159 instances deep by the time anybody looked. A bare zero was not
reachable, so that half is a baseline that only shrinks
(`packages/app/test/translation-keys-baseline.json`), on the same reasoning
`check-untranslated.mjs` gives for its own: ambient findings make the next one
invisible.

### Last sweep — 2026-08-15, the admin's translation catalogue

294 literal keys across `packages/app/src` and `packages/cms/src`, against the
891 `en.ts` declares. Seven missing, all seven fixed: the six sort keys above and
`save_entity_before_subcollections`. Gated by
`packages/app/test/translation-keys.test.ts` at zero, so the next one fails on
the way in.

---

## 46. State the test suite can only reach by staging it

Every suite here starts a server, loads a page, and drives it. That is one
moment in the life of a deployment: the moment when the running code, the files
on disk and the tab in the browser are the same build. Some failures only exist
when they are *not*.

The stale tab is the plain example. A built SPA names its chunks by content hash
and a deploy replaces the whole `assets/` directory, so a tab opened before the
deploy still holds the previous entry chunk. It keeps working — until the user
opens the first view it had not already fetched, and the import asks for a hash
the server no longer has. The user gets a dead pane reading "Failed to fetch
dynamically imported module: .../RouterCollectionsStudioView-<hash>.js", which
names a filename and reads like a broken build, so it is reported as one.

Nothing in a normal suite can produce it. Playwright loads one build and never
replaces it underneath the page; the CI job builds and serves the same tree. The
state is not rare in production — it is what *every* user with an open tab is in,
for as long as they keep it open after a deploy — and it is unreachable by
construction in test. It is the "aged" row of §1 wearing a different hat: the
thing under test was made by one version and is being used by another.

The server made it worse in the way this class usually does. `serveSPA` answered
every unmatched path with `index.html`, missing `/assets/*.js` included, so the
browser got a 200 of HTML where it asked for a module. The one response that
would have named the problem — a 404 — was the one response the server could not
give.

**Sweep:** for anything the code assumes is *the same* across a request, name
what happens when it is not. Chunk hashes across a deploy. A client SDK older
than the API it calls. A schema written by a previous release (§1). A cached
`index.html` in front of an origin that has moved on. A WebSocket that outlives
the process it connected to. Ask, in each case, what the user sees — and whether
the answer is a sentence they can act on or a filename.

**Watch for:** the version-skew test that stages nothing and asserts anyway.
`e2e/tests/stale-tab-after-deploy.spec.ts` fulfils the chunk request with
`index.html` — the exact response the old server gave — and then asserts the
interception fired at all, because a route pattern that never matched leaves a
green test that proves nothing.

### Last sweep — 2026-08-16, chunk loading across a deploy

Every `lazy()` in `packages/cms`, `packages/studio` and `packages/app` — 19
call sites, the last of which resolves every user-supplied custom view — now
goes through `lazyChunk`, which retries once and then fails with
an error `ErrorBoundary` renders as "New version available" plus a reload, rather
than the browser's wording. `serveSPA` 404s a missing build artifact instead of
serving the index. Both covered: `packages/ui/test/lazy-chunk.test.tsx`,
`packages/server/src/serve-spa.test.ts` and the staged-deploy e2e above, which
fails on a mutation that removes either half.

---

## 47. A containing block on the element popups are portalled into

The sibling of class 25, one layer down: the layer is painted *above* everything
it should be, and still nobody can see it, because it is positioned against the
wrong box.

`position: fixed` resolves against the viewport — unless an ancestor is a
**containing block**, which `transform`, `will-change: transform`, `filter`,
`backdrop-filter`, `perspective` and `contain: paint` all create. Then the same
coordinates resolve against that ancestor instead, and everything fixed inside it
lands displaced by the ancestor's own offset.

`Sheet` hands its descendants a portal host — itself — so their popups open inside
the modal, where the focus and scroll locks let them be used at all. It also wore
`will-change-transform` for the slide-in. Radix's item-aligned `Select` content is
`position: fixed`, positioned from `getBoundingClientRect()` in viewport
coordinates, so every dropdown in a side panel was pushed right by the panel's left
offset: `left: 992px` computed, painted at `x = 1145`, off a 1280px screen. Open,
correct, unreachable — and indistinguishable from a Select that ignores clicks,
which is how it was reported.

Radix's *popper* positioning was unaffected in the same panel: Floating UI measures
the offset parent and subtracts it. Only the hand-rolled viewport math broke, which
is why one component looked broken and its neighbours did not.

**Sweep:** find the portal hosts, then read the classes on each and on everything
between it and the document root. `grep -rn "PortalContainerProvider" packages/*/src`
gives the hosts (`Sheet`, `Dialog`); for each, check for the six properties above.
`Dialog` passes: its host is a zero-sized `relative z-70` div and no ancestor is
transformed — the paper that *is* scaled (`scale-100`) is a sibling of the host, not
its parent. That is the shape to copy.

**Watch for:** the hint that costs nothing being the whole bug. `will-change:
transform` is advice to the compositor with no visual effect whatsoever, so it reads
as free and survives every review of the animation it was added for — while quietly
re-parenting the coordinate system of every fixed descendant. `transform-gpu` in the
same class list had already been dropped by `twMerge` (it conflicts with `transform`),
so the one surviving line was the one nobody would suspect. Covered by
`packages/ui/test/sheet-portal-container.test.tsx`, which asserts the host wears none
of them.

## 48. A response that depends on a proxy default it never states

A streaming endpoint — SSE, chunked JSON, a token feed — works in production
because the ingress in front of it *happens* to be configured not to buffer.
Nothing in the response says it needs that. ingress-nginx defaults
`proxy-buffering` to **off**; plain nginx, most CDNs, and several managed load
balancers default it **on**, and a buffered stream delivers nothing until the
buffer fills or the connection closes.

The class is not "SSE is fragile". It is **a correctness requirement that lives
in someone else's config file**. The code is right, the tests pass, the local dev
server has no proxy at all, and the deployment that breaks it is a deployment
that changed nothing about the code.

**What makes it expensive is that the symptom points away from the cause.** A
buffered stream is not an error. There is no status code, no log line, no failed
request — the connection is open and healthy and silent. The live-resources panel
sits empty, which reads as "nothing is running"; a token stream into a form field
stays blank for the whole generation and then fills at once, which reads as a
hang followed by a glitch. Both get diagnosed as application bugs, in the
application, for as long as it takes someone to think about the proxy.

**The tell:** any behaviour whose correctness argument is "it works on our
cluster". If you cannot point at a line in the response that demands the
behaviour, the behaviour is inherited, and inheritance ends at the next
migration. The Corabase platform is expected to move off GKE, which is what turned
this from pedantry into a scheduled outage.

**Fix:** the response carries its own requirement. `X-Accel-Buffering: no` is
honoured per-response by every nginx and ignored harmlessly by everything else,
so it travels with the thing that needs it. Pair it with a heartbeat inside the
proxy's idle timeout (nginx cuts an idle upstream at 60s by default) — a stream
that only speaks when something changes is indistinguishable from a dead one, to
the proxy and to the reader both.

**Sweep** — 2026-08-26, every streaming response on the platform:

    grep -rn --include='*.ts' -e 'streamSSE' -e 'text/event-stream' packages saas/backend

| checked | result |
|---|---|
| `saas/backend/functions/metrics.ts` — live resources | **BUG.** No header. The panel built to stop confidently-stale state had staleness as its own failure mode |
| `saas/backend/functions/ai.ts` — autofill, autocomplete (2 live streams) | **BUG ×2.** Worse symptom: a watched field blank for the whole generation, then filled at once |
| `saas/backend/functions/ai.ts` — the empty-autofill branch | clean, and now says so — one event then close, where a buffer flushes at once regardless |
| `packages/server/src/api/logs-routes.ts` — the runtime log tail | clean, and the correct sibling: it sets the header *and* explains why. The sweep question that found the rest was "does this agree with the thing next to it?" |
| `packages/server/src/utils/compression.ts` | clean — refuses to compress `text/event-stream`, and its comment notes it does not rely on `streamSSE` having set the type |
| `saas/backend/functions/runtime-logs.ts` | clean, and instructive: it does **not** stream, because the SDK the console uses buffers the whole body and `JSON.parse`s it. It implements an incremental-poll contract instead, with the reasoning written down |
| tenant ingresses (`orchestrator.ts`), self-host chart (`charts/rebase`) | clean — neither sets `proxy-buffering`, so both rely on the default; the per-response header is what covers them |

**Gated by** `saas/backend/src/k8s/console-ingress.test.ts`: every
`return streamSSE(` under `functions/` must be matched by a disabling header or a
written opt-out, so the next stream added is covered without anyone remembering
to write a test. Gate the class, not the input.

**Watch for:** a guard that matches a header *name* as a substring. The first
version counted occurrences of `X-Accel-Buffering`, and renaming the header to
`X-Accel-Buffering-x` still matched — the mutation passed and the guard was
inert. It matches the whole call now. Prove the gate fails; a guard you did not
break is a guard you did not test.

## 49. "Unknown" has no channel on the wire

Every producer distinguishes *absent* from *could not look*. Every boundary type
between them destroys the distinction. The prose is right at each site and the
payload cannot carry what the prose says.

The shape, from an audit of one subsystem on 2026-08-26 where **seven of eleven
findings had this single root cause**:

| the producer says | the boundary offers | what the reader sees |
|---|---|---|
| "Returns `null` — never `[]` — so 'no instances' and 'could not look' stay distinct" | `instances: T[]` (non-nullable) | an empty list, i.e. "nothing is running" |
| "Absent, not zero" | no `allocation` key at all | a container with no limits |
| "Not '0%': we could not read the deployment, so usage is unknown" | a `status` word derived from `availableReplicas` | a measured `CPU 0.0%` |
| a deliberate 501 meaning "I keep no history" | `FetchLike = { ok: boolean }` | "your runtime lacks this feature" — said to a pod that was restarting |
| a 404 meaning "there is no HPA" | one `catch { return null }` | a red banner accusing a healthy, paid autoscaler of provisioning nothing |

**Why it is invisible.** A narrowed structural type accepts a superset silently,
so the field that carries the distinction can be dropped from a declaration
without a single compiler error. One `as SomeState` at the consumer accepts a
*subset* just as silently. Neither end complains; the information simply stops
existing halfway across.

**Why it survives review.** The comment at each site states the correct rule, so
reading the code confirms the behaviour is intended — and the reader stops
there. **Treat a comment asserting behaviour as a specification that owes you a
test, never as evidence the behaviour exists.** Each of the findings above sat
within forty lines of a comment correctly forbidding it.

**The class-level fix is a rule, not N patches:** *a renderer may not assert
absence unless the payload proves the read happened.* Every payload that can
carry "nothing" must also be able to carry "could not look" — an `unreadable`
list, a discriminated result, a nullable that means exactly one thing.

**One test shape enforces it everywhere:**

> A failed read must not produce a payload identical to a successful empty read.

Applied at four boundaries it caught four of the seven directly. Assert the
**reason**, not just the outcome kind — an oversized body also fails
`JSON.parse`, so a test checking only `kind === "unreachable"` passes with the
size check deleted, satisfied by the wrong mechanism.

**Adjacent habit, same audit:** *assert the number, not the state word next to
it.* A 60-case test file held the fabricated `CPU 0.0%` because one test pinned
`body.status === "stopped"` and another pinned `body.instances`, and nothing
ever pinned `body.cpu`. The defect was mutation-proof by construction.

**Where it hides:** the file with no test file at all. Three of the four
must-fix findings were in one module that had none — while its neighbours, with
worse comments and 60 tests, had one between them.

## 50. A completion check the state before the change already passes

Something is replaced — a Deployment's pods, a Knative revision, a cached build
— and the code then waits for the replacement to be "ready". The predicate it
waits on is one the *outgoing* thing satisfies. So the wait returns immediately,
against the version being replaced, and everything downstream records a success
that is a fact about the previous release.

The class is not "polling is hard". It is **a predicate that does not mention
the change it is supposed to be observing**. `readyReplicas >= desired` is a true
statement about a healthy Deployment, and it is true one millisecond after an
apply, when the only pod in existence is the old one. Nothing about it is
wrong except that it answers a different question than the one being asked.

**Why it is expensive:** it fails in the safe-looking direction, and it takes the
diagnosis with it. Nothing errors. The rollout is healthy, the pods are up, the
log line is a green tick, and `deployments list`, `cloud status` and the build
log all agree the new release is live. The only disagreeing witness is the URL,
which nobody consults because five other signals just said it was fine. It cost
thirty minutes and two deploys to establish that a site was serving a build from
two days earlier, and the log entry it produced records the debugging as the
expensive part, not the bug.

Its second cost is that it hides *other* bugs. Any failure between "apply
accepted" and "new code serving" — a bundle that does not land, an image that
does not pull, a config the runtime rejects — is invisible while the wait keeps
reporting success on the strength of the pod that is still up.

**The tell:** read the predicate and ask *what was true one instant before the
operation*. If the answer is "all of it", the check dates nothing. Ordering
counters (`observedGeneration`) are only half an answer: they go true when the
controller *notices* the spec, seconds before the new pods exist, and every
count beside them is still describing the old ones.

**Fix:** compare against the state, not against a threshold. Kubernetes exposes
per-template counters for exactly this — `updatedReplicas` (pods on the CURRENT
template), `replicas` (pods on any), `availableReplicas` — which the outgoing
pods cannot satisfy; Knative exposes `status.observedGeneration` against
`metadata.generation`. And read a *pre-operation* value where the operation might
be a no-op: an apply that changes nothing never moves `generation`, so a check
anchored only to the current value was already true before the deploy began.

Waiting is only safe when something decides it will never finish. Add that
before the wait: `Progressing: False` is Kubernetes' own verdict, and using it
beats inventing a timeout — otherwise the fix for "advanced too early" is a
project that stalls forever instead, which is the same bug with the sign
flipped.

**Sweep** — 2026-08-26, every place that waits across a version change:

    grep -rn --include='*.ts' -e 'readyReplicas' -e 'while (Date.now()' -e 'Ready' saas/backend/src packages/*/src

| checked | result |
|---|---|
| `saas/backend/src/k8s/orchestrator.ts` — `awaitRolloutOrRollback` | **BUG ×2.** Accepted on the first poll of a real rollout (old pod ready, nothing unavailable yet) *and* on an apply that changed nothing (`generation` never moved). Prints `✅ New version is serving.` |
| `saas/backend/src/managed/tenant-readiness.ts` — `isRolledOut` | **BUG, widest blast radius.** Gates whether a runtime release advances across the fleet. Its own comment claimed the `observedGeneration` half prevented exactly this |
| `saas/backend/src/cloudrun/admin.ts` — `waitForCloudRunReady` | **BUG, other substrate.** Returned on the `Ready` condition, which describes the last revision Knative reconciled; the recorded `revision` was the one being replaced |
| `saas/backend/src/k8s/orchestrator.ts` — Kaniko pod selection | clean, and the correct sibling: takes the newest non-terminating pod, with a comment naming the failure ("streams the old build's logs and reports the old build's exit status as this deployment's result"). The same bug, already learned once, one file away from three that had not |
| `saas/backend/src/k8s/orchestrator.ts` — Kaniko job removal wait | clean by construction: it waits for a **404**, an absence the previous state cannot satisfy. Waiting for a thing to be gone is immune to this class |
| `saas/backend/src/k8s/baseline.ts` — `waitForDeployments` | clean by construction: installs cluster components that did not exist before, so there is no previous version whose readiness could be borrowed |
| `saas/backend/src/k8s/baseline.ts` — `applyClusterIssuers` | clean: retries an *action* until it stops throwing, rather than reading a state that might be stale |
| `saas/backend/src/managed/tenant-live-stream.ts`, `saas/backend/functions/metrics.ts` | clean, and the distinction worth keeping: both read `readyReplicas` to **show** a number in the console. The same counter is correct as a report and wrong as a verdict |
| `saas/backend/functions/deploy.ts` — which Deployment the deploy waits on | **BUG, one level up.** The wait takes a single Deployment name and the deploy used the default, so a split tenant had its functions and worker units unobserved: a worker crash-looping still deployed "successfully", surfacing days later as jobs not running |

**Gated by** `saas/backend/src/k8s/rollout-counter-guard.test.ts`: a file that
reads a summed counter must read a per-template one too, or be named as
reporting-only with its reason. Comments are stripped before matching — all
three fixes explain the old counters at length, and a guard that reads prose
finds the explanation instead of the defect. Proved failing against a planted
violation.

**Watch for:** the fix that only moves the failure. Making a rollout-in-progress
report `not-ready` would revert healthy tenants for being mid-move; making it
`unknown` stalls forever on a pod that can never be scheduled. Three states and
Kubernetes' own progress deadline are what let both be right — when a wait gains
a "not yet" answer, ask what happens to something that stays in it.

**The same class in a browser** — 2026-11-12. The admin Playwright specs move
between screens with `go()` (a `pushState` and a `popstate`), and React Router
commits that navigation inside a transition, so the screen being left stays
drawn for 70–320 ms afterwards. `openCollection` waited for "a view-mode button
is visible", which the outgoing collection's toolbar satisfies: from the tickets
board, the check passed on the tickets toolbar in 9 of 10 samples. Nearly always
harmless, because the click came after the commit. When it did not,
`switchViewMode` opened the outgoing toolbar's menu, the new screen replaced it,
and the click on the menu's option waited out the test's minute. That stopped the
0.30.1 publish run (`admin-display.spec.ts:94`, a pass on retry, and
`--fail-on-flaky-tests`). It passed 100 of 100 unthrottled. At 6× CPU throttling
it failed 10 of 16 with the CI call log. With the fix it passed 8 of 8.
`openCollection` now marks the toolbar it is leaving and waits for that element to
be gone, which is the fix above (a disappearance the old state cannot fake).

| checked | result |
|---|---|
| `tests/e2e/tests/admin-helpers.ts` — `openCollection` | **BUG**, fixed as above |
| `tests/e2e/tests/admin-fixtures.ts` — the `page` fixture's "home is drawn" check | **same shape, OPEN.** It waits for the "Orders" navigation link, which every screen has, so a test can start while the previous test's screen is still drawn. Harmless today: the first step of every spec either goes through `openCollection` or waits for something only its own screen has |
| `admin-record-form.spec.ts:129` — `not.toHaveValue("")` on the edit form's shipped date after `go()` | **weak, not failing.** A negative predicate that another order's form could satisfy. The previous test's order has no shipped date, so nothing satisfies it today |
| every other check after `go()` in `admin-*.spec.ts` | clean: each names the record it made (`itemFor(id)`, an exact field value) or something only that screen draws ("All 2 entries loaded", "Last 30 days") |

---

## 51. The reassuring half, and the same defect run backwards

Class 49 says an unknown must have a channel. Two things a full UX sweep of the
SaaS console's project view (2026-08-27) added to it.

**First: fixing the class once does not fix it.** `read-failure-states.test.ts`
was written for two catches and keyed its assertions to those two BY NAME
(`fetchBackups`, `fetchDeployments`). Three more of exactly the same shape were
invisible to it, all reachable from the tab an owner opens first:

| site | what a failed read said |
|---|---|
| `fetchMetrics` — swallowed into `console.error` | `metrics` stays at its initial literal (no `placement`), `describeHealth` reads zero desired replicas, and the Compute page announces **"Not deployed — no instance is scheduled for this project yet"** over a project serving traffic |
| `<OverviewTab>` — never passed the `deploymentsError` the fix had already created | the project HOME PAGE answered a failed query with "No deploys yet" plus **first-run onboarding**, telling the owner of a months-old project how to make their first deploy |
| `ResourcesPanel` — `.catch(() => undefined)` on both price quotes | an empty line-item list and **"—" per month**, under a Save button that changes the invoice |

The lesson is about the guard, not the code: a test that names the call sites it
covers cannot see a fourth. Assert the SHAPE — a catch whose only effect is a log
line — not the identifier.

**Second: the class runs backwards, and reads as a fault that is not there.**
`StorageSettings` set `sources = []` in its catch and gated the "could not be
read" branch on `sources.length === 0`. So a project with genuinely no storage
was told its storage state was unreadable. Its own comment says the branch exists
because "silence is what this screen is being fixed for" — it simply could not
tell the two silences apart. **Gate on the failure, never on the count**: the
count is what the failure sets.

**Watch for:** a message that is correct in isolation and false in its branch.
The backups tab said "what you see below may be out of date" from inside an
`if/else` that rendered no rows — a sentence promising a stale list, over an
empty tab. That one shipped as the FIX for class 49, and reading the message
convinced three reviewers the branch was right.

**Gated by** `saas/frontend/src/views/project/read-failure-states.test.ts`
(extended) and `saas/frontend/src/test/untranslated-literals.test.ts`. Both
mutation-tested in both directions — restoring each swallowed catch fails, and
so does re-gating storage on the count.

---

## 52. Zero is exactly the value the fallback was written to catch

`useDataTableController` restores how many rows a collection had loaded, so
coming back to a scrolled table does not snap to page one:

```js
const initialItemCount = collectionScroll?.data.length ?? pageSize;
```

`??` falls back on `null`/`undefined`. It does not fall back on `0` — and `0` is
precisely the value that means "nothing was restored". A saved entry with an
empty `data` array is ordinary: `updateCollectionScroll` records what was on
screen, so any filter combination matching no rows persists `data: []` under its
own `(path, filters)` key. Return to that view and the count restores as `0`,
which becomes the read's `limit`, which the API refuses. The table rendered
`Invalid limit: 0. Expected a whole number between 1 and 1000.` — a client bug
wearing an API failure's clothes. Reported from the field against 0.17.3, in the
published bundle as well as in source.

The API is right to refuse; `resolveClientListLimit`'s rule — reject, never
coerce, because a silently narrowed window is indistinguishable from the whole
collection — is what makes the symptom loud instead of a table that quietly
shows 50 of 4 000 rows. The defect is that the browser could produce the input
at all.

**The sweep question:** `??` (or `||`) with a *non-zero* default, over a
`.length`, count, size or index. Then ask which of `0` and absent the default
was written for. Both answers are common, so neither operator is the bug —
`maxRetries ?? 5` is right because `0` retries is a real setting, and
`data.length ?? pageSize` is wrong because no caller ever wants a page of no
rows.

| checked | result |
|---|---|
| `packages/app/.../useDataTableController.tsx` — `initialItemCount` | **BUG.** The reported one. Floored at `pageSize` |
| same file — `pageSize` from `typeof collection.pagination === "number"` | **BUG, latent, same class one line up.** The line above it reads `pagination: 0` as *pagination disabled*; this one read it as *a page of zero rows*, and hands that on to the card, board and relation views as the number of rows each of them reads |
| `packages/cms/.../useBoardDataController.tsx` — `columnItemCounts[column] ?? pageSize` (×4) | clean: counts are seeded and reset to `pageSize` and only ever incremented, so the key is absent or ≥ 1 — but only as long as `pageSize` itself cannot be `0`, which is the fix above |
| `packages/ui/.../CollectionTableView.tsx` — `itemCount ?? pageSize ?? 50`; `CardView`/`ListView` — `(ic ?? ps) + ps` | clean by arithmetic: a restored `0` still had a page added to it. They would have loaded rows on scroll while the first read was being refused |
| `packages/client/src/offline.ts` — `maxRetries ?? 5`, `maxCachedQueriesPerCollection ?? 50` | clean, and the counter-example that keeps the sweep honest: `0` is a real setting on both, and `??` is what preserves it |
| `useSlot`, `ContentHomePage` — `order ?? 50`; `VirtualTable` — `headerHeight ?? 48`; `useDebounceCallback` — `delay ?? 200` | clean, all for the same reason: `0` means first / no header / no debounce, and is meant to survive |
| `packages/cms/.../fetch_export_data.ts` — the export walk | clean, and the model: page size is a constant at or below the ceiling, and the walk advances by rows *received*, never by the page it asked for |
| `packages/cms/.../UserSelector.tsx`, `useRelationSelector.tsx` | clean: page size is a defaulted prop no caller overrides, and the relation selector's limit only grows |

**Gated by** `packages/app/test/hooks/useDataTableController.scroll-restoration.test.tsx`
(nothing saved → a page; rows saved → that many; **empty entry saved → a page,
not zero**; and `pagination: 0` → a real page size) and the `toFindParams` cases
in `collection-query.test.ts`. Proved failing: reverting both source changes
fails five of them.

**And gated one level in**, because a floor at one call site only fixes one call
site: `toFindParams` — the single place a collection read's parameters are
assembled — now drops a `limit` that is not a whole number ≥ 1, with a warning
naming it as the client bug it is, so the read falls back to the server's
default page size instead of a 400. Deliberately one-sided: a limit *above* the
ceiling still travels and is still refused there, because that one states an
intent and trimming it would hand back a page the caller cannot tell apart from
the whole collection.

**Watch for:** the two read paths that build their `find`/`listen` params by
hand — `useBoardDataController` and `useRelationSelector` — sit outside
`toFindParams` and so outside that floor. They are safe by their own arithmetic
today. `toFindParams` exists because four hand-built call sites disagreed about
`searchExplain`; these two are the same shape, one guard later.

---

The eight classes below come from the two full DX sweeps of 2026-09-05 (183
findings across 13 surfaces) and 2026-09-06 (244 findings across 16). They are
written from the root cause each sweep converged on rather than from a single
incident, so the "sweep" line matters more than the story.

## 53. Documentation that describes the release before last

Six platform guides told readers to build `backend/Dockerfile`; seventeen backend
pages showed `initializeRebaseBackend`; `frontend/index.md`, `plugins/index.md`
and the deployment sub-path recipe composed the admin panel by hand and crash if
copied. All of it was true of the project shape before the managed runtime, and
none of it had been true for releases.

What makes this a class rather than a backlog is *why the verifier could not see
it*: 96 fences carried `no-verify`, the snippet map had no entry for
`@corabase/cms-types`, TS1005 was ignored, and `strictNullChecks` was off in the
snippet program. Every one of those is a decision that made a red bar green, and
together they meant `verify:docs` reported on a subset nobody had written down.

**Sweep:** for every opt-out mechanism a verifier has — a fence flag, an ignore
list, a suppressed diagnostic code, a loosened compiler option — count the
members and ask what fraction of the corpus is inside it. A verifier with an
uncounted opt-out is a verifier reporting on an unknown denominator.

## 54. A revert nobody reverted

`d55d17ad9` is a commit whose own message says it is a temporary revert to be
undone. It deleted `first-run.test.ts`, the npm-12 Atlas `allowScripts` entry,
the scaffold `.npmrc`, and the quickstart's Docker wording — and it sat on main
for weeks, so every first run since carried the defects those four things had
fixed. The sweep found it by reading the log, not the code: nothing in the tree
says "this is missing", because a deletion leaves no marker.

**Sweep:** `git log --grep` for "revert", "temporar", "restore later", "put back"
over the range since the last release, and for each hit ask whether the thing it
promised to restore is in the tree. A revert is the one commit shape whose
follow-up has no artefact to remind anyone.

## 55. A contract documented in the opposite direction from the code

Five in one sweep, all verified in source. `afterSave`/`afterDelete` run *inside*
the transaction and a throw rolls the write back as a 500, while `hooks.md:121`
described them as post-commit. `afterRead` is read-only, and the page implied it
could mutate. `beforeDelete` returning `false` answers 204, not 4xx. A required
`belongsTo` defaults to `ON DELETE CASCADE` — the destructive option — where the
docs implied `RESTRICT`. A relation carries *two* `required` knobs, and the SDK
generator reads `relation.validation` while the DDL reads `property.validation`,
so the two halves of one declaration can disagree.

Each of these is cheap to write and expensive to discover: the reader gets a
correct-looking program whose failure mode is data loss or a rolled-back write,
and no tier of testing compares prose to behaviour.

**Sweep:** for every lifecycle hook, every default that is destructive, and every
field name that appears in two schemas, find the sentence that states it and the
line that implements it, and read them side by side. `verify:docs` compiles
snippets; nothing checks a claim about *semantics*, so this one stays manual.

## 56. A migration described from both ends at once

The first-admin story was mid-transition and every artefact told a different
half. The closed production bootstrap window was merged locally and unreleased;
the launch checklist said the opposite; the self-hosting guide said "four values"
while the compose file required `CORABASE_ADMIN_*`; the Helm guide's headline
command is refused by the chart; and the scaffold's compose file had no
`CORABASE_ADMIN_*` at all, which locks a user out at the next runtime release.

**Sweep:** when a security-shaped default is being changed, enumerate every place
that states the old contract — docs, checklists, charts, scaffolds, the compose
files a user already has on disk — before the change lands, and treat the list as
part of the change. The scaffolded file is the one everyone forgets, because it
is not in this repository's runtime path at all.

## 57. A silent failure in the inner loop

Eleven in one sweep, all of the same shape: a command accepted input it did not
act on. A duplicate slug dropped; unknown flags swallowed by `db`, `schema` and
`generate-sdk`; `schema generate --help` *running* the generator; `cloud webhooks
--url` eaten by the global `--url`; five cloud command groups treating a
mistyped action as `list`; `--no-db` starting PGlite and `--docker` starting
nothing; new function files unwatched; MCP environment variables ignored when
`~/.rebase/projects.json` has a default; `rls-check --role` accepting a typo.

This is the most expensive class per line of code, because the cost is not the
bug — it is that the user's mental model is now wrong and everything they do next
is built on it.

**Sweep:** for every argument parser, ask what an unknown token does. For every
watcher, ask what a *new* file does. For every flag that selects a resource, ask
what happens when it names one that does not exist. The answer must never be
"nothing, quietly"; `check:ui-string-paths` and `check:doc-links` are the
written-down half of the same instinct.

## 58. An error that drops its cause

`logger.ts:164`'s `serialiseError` did not read `.cause`, so a boot against an
unreachable database printed `Failed query: [redacted]` and nothing else —
provisioning runs before driver diagnosis, so the one message that names the host
never reached the log. `PersistService.ts:541` threw a bare `Error` and lost the
SQLSTATE. `doctor` printed a raw stack. `corabase dev` never noticed the backend
exiting at all.

Node has carried `error.cause` since 16, and every layer in this repository wraps
errors. A serialiser that stops at `message` and `stack` therefore discards
exactly the part that was added to survive the wrapping.

**Sweep:** grep every `catch` that constructs a new error and check it passes
`{ cause }`; then grep every serialiser, log formatter and error-to-HTTP mapper
and check it *reads* one. Both halves are needed and they are usually written by
different people months apart.

## 59. The site runs ahead of npm

`corabase status`, `db branch switch`, `db branch prune`, `CORABASE_ADMIN_*` and the
zod-dedup fix were all documented on corabase.dev and none of them was in the
published 0.17.3. The mechanism is structural, not careless: the website
publishes weekly from `main`, and npm publishes when someone runs a release. Any
gap between those two cadences is a page describing a command the reader cannot
run, and the reader has no way to tell which side is wrong.

**Sweep:** for anything a docs page tells a reader to *type*, ask which released
version first accepts it. `check:version-pins` holds the version numbers written
into prose; the harder half — a command name or a flag that exists only on main
— is what the "since" badge on a docs page is for.

## 60. A fix reported done whose acceptance check was never run

The 2026-09-06 sweep re-ran the 195 acceptance checks written for the 2026-09-05
tasks. 185 were re-checkable and **32 of them did not hold** — tasks whose fix
had been written, committed and reported, against a `Check:` line that was never
executed. Several were not partial work: the change had been made somewhere other
than the path the check exercised, so the code moved and the behaviour did not.

The task format is what makes this visible at all — every task carries the
command that proves it — and the discipline it needs is one line long: run the
check, paste the output. A fix without its check is a claim.

**Sweep:** when closing a batch of work, re-run the acceptance line of every item
rather than reading the diff. And when an item is reported done and its check was
not run, that is the finding — not the code.

## 61. A dead entry that is only wrong the day it starts working

`app/frontend/vite.config.ts` aliased `@corabase/ui/index.css` to
`packages/ui/index.css`, a file that has never existed — the stylesheet is
`src/index.css`, published as `dist/index.css`. The import resolved correctly
anyway: Vite matches an alias against the prefix up to a `/` boundary and takes
the FIRST hit, so the spread above it had already rewritten the specifier. The
entry was never consulted. Its comment said the opposite — "subpath exports are
not covered by the package-name aliases above" — and the same false belief had
put the missing path in `packages/ui/package.json`'s `files` and `sideEffects`
too. `saas/frontend` aliased `@corabase/client-postgres`, a package deleted
from this repo.

Four entries, no symptom. That is the shape: a dead entry costs nothing until
something reorders the list or a matcher changes, and then it is not a style
problem, it is a dev server that will not start — blamed on whatever moved,
because the entry that breaks it has been sitting there passing for months.

The `sideEffects` one had a second edge. It read as though the stylesheet were
named twice, which made the `**/*.css` glob beside it look redundant; deleting
that glob would have shipped an unstyled admin panel. A dead entry does not just
fail to work, it can make the thing doing the work look disposable.

**Sweep:** `check:config-paths` loads every vite config and asserts each alias
target exists. The general rule is broader than aliases: any config that names a
path — a manifest's `files`, a chunking rule's `id.includes()`, a copy plugin's
`src` — is unchecked by anything until it happens to be the entry that matters.
Prefer one entry that does the work over two that agree, and when a package is
deleted, grep its name across configs, not only across imports.

## 62. A side effect written on its own connection while its write is still open

`rebase.jobs`, `rebase.entity_history` and webhook deliveries were all written
*while* a write's transaction was open and awaited inside it — and all of them on
a different connection. The job store was built on the default driver and ran
`executeSql` on its pool; `HistoryService` was constructed once, on the pool, and
every transaction driver reused it. So a job enqueued from an `afterSave` that
then threw stayed queued for a row that never existed, another connection (a
worker) could claim it before the row committed, and a batch that rolled back
after its first row kept that row's history entry. Four docblocks, two guides and
the history service's own contract said the opposite, and every unit test agreed
with them, because a mocked `transaction()` has one connection.

The tell is a service that holds a database handle of its own and is called from
code that runs inside a transaction it was never given. "Awaited inside the
transaction" and "written on the transaction" read the same in review and are not.

The fix is not "pass `tx` everywhere": the callers (a queue handle, a topic, the
dispatcher) are in a package that knows no driver. The driver publishes the write
transaction it opened (`db/ambient-transaction.ts` ← `write-transaction-scope.ts`),
the stores write on it, and because it runs as the restricted request role — which
is revoked from those tables — through narrow `SECURITY DEFINER` functions rather
than a role switch that would elevate the whole connection for anything
interleaved.

**Sweep (2026-09-13):** jobs, queue messages, topic events — fixed (one store).
History — fixed. Webhook deliveries — now held until commit. Realtime
notifications — clean, already flushed after commit. `rebase.dataAsAdmin` inside a
callback — a separate transaction by design, documented as such. Open: a realtime
channel broadcast from inside a hook goes out at once; the hooks guide already
says to publish after the write returns. Test with a real pool
(`write-transaction-scope-e2e.test.ts`): "another connection sees it early" cannot
be asked of PGlite or of a mock.

## 63. Trusting the client's copy of server state

A request type that carries a copy of something the server can read for itself
lets the caller supply the copy. `DeleteProps` carried `row.values`, and the
driver took them as the row being deleted: they were what `beforeDelete` and
`afterDelete` judged and what history recorded as the row's final state. The
REST routes filled them from a read of their own, so over HTTP they were true.
The WebSocket `DELETE` forwarded the client's frame, so over the socket the
caller wrote the audit record of their own deletion, and got past a
`beforeDelete` that refused on a column — the callbacks guide's own example — by
sending `values: {}`. The in-process SDK sent `{}` on every delete, so nothing
had to be forged there: every `rebase.data.x.delete(id)` recorded an empty row.

It hides because the correct callers are the ones you read first. The REST route
reads the row, passes it on, and looks like the contract. The field is optional,
so a door that fills it with nothing type-checks as well as one that fills it
with the truth, and one that fills it with the client's guess type-checks too.

The save path was the correct sibling the whole time. `SaveProps` also declares
`previousValues`, and both drivers ignore it and read the previous row
themselves — which is why nobody ever forged a save's history.

**Fix the shape, not the door.** The props carry the address and the caller's
*intent*; anything the server can look up, it looks up. `DeleteProps.row` is
`{ id, path }` now, the driver reads the row under the caller's own scope, and a
row that is not there, or not there for this caller, is a 404 before any
callback runs. Taking the field out of the type is the guard: a door that tries
to pass a copy no longer compiles. The wire can still carry it — published
clients do — and it is ignored.

**Watch for:** a copy of *configuration* is the same class. The socket also
forwarded the frame's `collection`, and the driver merges a caller's collection
*under* the registry's — so a key the registry does not declare survives.
`softDelete: { field: "title" }` turned a DELETE into an UPDATE of `title` that no
`beforeSave` and no write validator saw.

**Sweep (2026-09-14):**

| checked | result |
|---|---|
| WebSocket `DELETE`, Postgres | **BUG** — the client's `row.values` judged by `beforeDelete`, recorded by history. Fixed: the driver reads the row. |
| WebSocket `DELETE`, Mongo | **BUG** — same shape; authorized against a read, then called the hooks with the client's copy. Fixed. |
| in-process SDK `delete(id)` | **BUG** — sent `values: {}`: an empty history record, nothing for `beforeDelete` to judge. Fixed. |
| MCP `delete_document` | **BUG** — sent no values; same result as the SDK. Fixed by the driver change alone. |
| REST single and nested `DELETE`, `deleteMany`, `batchWrite` | clean — each read the row first. The bulk reads are gone (the driver's read replaces them); REST keeps its read for `If-Match` and its own 404. |
| `deleteMany` with `hard` | **BUG**, found on the way — its read hid rows in the trash, so a hard bulk delete of the trash was a 404. The driver's read carries `withDeleted`. Fixed. |
| WebSocket `DELETE`'s `collection` | **BUG** — merged under the registry's; `softDelete` made the delete an UPDATE. Fixed: the socket forwards the address and `hard` only. |
| `SaveProps.previousValues` | clean — both drivers ignore it and read the previous row. |
| WebSocket `SAVE`'s `collection` | **OPEN** — the same merge. The validators use the registry's collection, the driver the merged one. Reach, read from the driver and not yet tested: a client can turn `history` on for a collection that did not declare it; tenancy only ever narrows. |
| Mongo rules through the same merge | clean for widening — the registry wins where it declares `securityRules`, and no rules already means allow. |
| history revert | clean — restores values stored server-side, and checks `entity_id`/`table_name` against the URL. |
| `If-Match` | clean — the caller's tag is compared with one computed from a server read. |

Gate: `test/e2e/delete-reads-stored-row-e2e.test.ts` sends the forged frame over a
real socket to a real Postgres with RLS and the history table. Four mutations —
callbacks handed `{}`, history handed `{}`, the 404 skipped, the frame's
`collection` forwarded again — each turn a case red.

## 64. A mechanical rewrite of a file another tool fingerprints

The release runs `check-version-pins.mjs --write`, which moves every
`rebasepro/server:0.20.0` a reader could copy to the new version, in English and
in the five translations in the same pass. It covers the locales on purpose,
because they used to sit a release behind. Each translation records `sourceHash`,
the hash of the English page it was made from, and `check-translation-freshness`
reads that stamp back. Both are correct on their own. Together, the writer changed
ten English pages and their stamps went on naming pages that no longer existed.
The 0.21.0 cut left fifty translations reading as stale when all fifty had
received the same edit as their source. The bump commit is `[skip ci]`, so the
first run to see it was an unrelated push, failing on findings none of its own.

The tell is a writer built to be exhaustive (every pin, every mirror, every
generated page) whose output is the input to a hash, checkpoint or snapshot kept
somewhere else. The writer knows nothing about the stamp, and the stamp knows
nothing about the writer, so a correct run of one invalidates the other.

The writer is where this gets fixed, because it is the only party that knows
what it changed. `writeVersionPins` now carries a translation's stamp when the
stamp was true just before the write and the translation received the same
substitutions as English: the same versions, the same number of times. The other
option was a gate that hashes a pin-normalised page. That changes the digest
three writers share, re-stamps all 515 pages, and stops the gate from seeing an
English pin edited by hand that never reached a locale.

**Sweep (2026-09-14):** every writer the release or the build runs over tracked
content, against every stamp or copy computed from that content.

| checked | result |
|---|---|
| `check-version-pins --write` → translation `sourceHash` | **BUG**, fixed. Replaying the 0.21.0 bump on its parent (8af1f7813): 50 stale before, 0 after, and every page byte-identical to the real bump apart from the stamp line. |
| the same writer → `llms.txt`, `sitemap.md` | clean. `publish.yml` and `release.sh` run `generate-all` straight after it, and `check:generated` diffs the copies. |
| the bump's changelog stamp → the website `CHANGELOG.md` copies | clean. They are mirrored on every build and `NOT_TRANSLATED`. |
| the UI reference generator → `docs/ui/**` | clean. Regenerated wholesale, and `NOT_TRANSLATED`. |
| landing-page fingerprints (`src/i18n/.translation-checkpoint.json`) | clean. The pin writer does not glob `src/i18n/`, and `en.ts` holds no pin. |
| the same cut → `Since 0.21` badges, `NOT_NEW`, the upgrade guide | first logged here as needing a person's call. Wrong for two of the three, and the three were a sibling problem; see below. |

Gate: `tooling/scripts/test/version-pins.test.mjs` (in `test:gates`) builds a
one-page docs tree, runs the writer and asks the freshness gate. It kills five
mutations: the carry removed, the fresh-before check dropped, the
same-substitutions check dropped, substitution counts ignored, and the old hash
stamped.

### The other three: a gate whose two states straddle an ungated event — 2026-09-14

The badges, `NOT_NEW` and the upgrade guide are not a writer breaking a stamp.
They are rules that require one state before the cut and the opposite state
after it. "Since 0.21" is required on a 0.21 feature until 0.21 ships, and a
finding the moment it does. The upgrade page for `[Unreleased]` had to be named
`-to-next`, and a released 0.21 needed a page naming 0.21. So the pre-bump tree
and the post-bump tree could not both pass, whatever anyone edited by hand. And
the bump commit is `[skip ci]`, so the one tree where the flip had to happen was
the one tree no gate ever read. Adding `verify:docs` to the bump would not have
been enough on its own. It would have failed every release with a badge in it,
and the only fix on main (dropping the badges early) turns `verify-stable` red
instead. That is a deadlock.

What it takes: the event performs every flip that is mechanical, the gate then
runs on the event's own output, and a flip that is not mechanical gets a state
that is valid on both sides. `tooling/scripts/release-docs.mjs` drops the
released badges (matching b738e0f82's hand edits line for line) and prunes
`NOT_NEW`, which moved to `not-new.json` so a script can write it. Then
`publish.yml` and `release.sh` run `verify:docs:strict` before anything is
published. The upgrade page can be named for its release before the cut, and
`check-upgrade-coverage` accepts that as `[Unreleased]`'s destination. Replayed
on 8af1f7813, the 0.21.0 cut goes from 57 findings to 1, and that 1 names the
page to rename. With that page renamed first, the pre-bump and post-bump trees
both pass, where the old checker failed the pre-bump tree.

**Sweep:** for every check that reads `[Unreleased]`, the current version or a
released-versions list, ask what it demands the day before a release and the
day after. If the answers differ, either the release makes the difference, or
there has to be a state that satisfies both. Swept by running the replayed
release commit (8af1f7813, prepared, through the new bump) against all 43
`ci:static` gates. All pass, including every one that reads the version or
`[Unreleased]`: `check:runtime-image`, `check:publishable-set`, and
`check-changelog-sections`, which accepts the empty `[Unreleased]` the stamp
leaves. `check:release-bump` runs inside the release, before the stamp.

Gate: `tooling/scripts/test/release-docs.test.mjs` (in `test:gates`) kills
twelve mutations. The badge writer: space handling, blank-line handling, the
fence guard, the locales skipped, the removals not counted, every badge treated
as released. The `NOT_NEW` pruner, the pending-page rule, the rename hint, the
release skipping badges or `NOT_NEW`, and the stamp carry ignoring counts.

**One the sweep missed:** the upgrade guide's day-after answer was "nothing".
Its one rule for `[Unreleased]`'s page, one `## ` section per Breaking bullet,
only ran while `[Unreleased]` had a `### Breaking`, and straight after a cut it
has none. So a page left as `-to-next` was judged only by "names the version",
which one sentence of prose satisfies. On a simulated 0.22.0 cut of main, a
`0-21-to-next.mdx` that said "this ships as 0.22" went through the release's own
`verify:docs:strict` still opening "Nothing here is released yet". The count now
holds at zero: an empty `[Unreleased]` may not have a page with sections, and the
finding names the release that shipped them and the name to rename it to. A
second `-to-next` page beside the one `[Unreleased]` goes to, which is what a
rename by copy leaves, is a finding too. The replayed 0.22.0 cut, prepared, still
passes on both sides. Gate: two more cases in `release-docs.test.mjs` kill six
mutations: the zero-count rule off, applied with bullets too, said twice beside the
rename hint, naming no release, and the stray check off or counting the page
`[Unreleased]` goes to.

## 65. A shared vocabulary on a component that does not speak it

`size="small"` is correct on almost everything in `@corabase/ui`: `Chip`,
`IconButton`, `CircularProgress`, `IconForView`, `GitHubIcon`. The lucide icons
the same barrel re-exports look like the rest of the kit and do not share the
vocabulary. A lucide icon writes `size` into the SVG's `width` and `height`, and
types it `string | number`, so `<StarIcon size="small"/>` compiles. The browser
drops `width="small"` as an invalid length and the SVG falls back to filling its
container. The favourites chip on the CMS home page rendered a 300px star where a
20px one belonged.

It hides because the wrong call site looks exactly like the one next to it, and
the type is too wide to object. `GitHubIcon` already carried a comment describing
this failure (it resolves the keyword itself). That fixed the wrapper, not the
callers of the raw icons.

**Sweep:** for any prop name several components share (`size`, `color`,
`variant`), find the components where it has a different domain, and check every
call site that passes one component's value to the other. Here that meant
walking the TSX AST for JSX whose tag is imported from `lucide-react` or is a
lucide re-export of `@corabase/ui`, with a string `size`. A text search misses
the attribute on its own line, and four of the five were on their own line.

**Sweep (2026-09-16):**

| checked | result |
|---|---|
| `FavouritesView` — `StarIcon size="small"` | **BUG**, the reported one. Fixed. |
| `CollectionRelationsTab` — `Trash2Icon size="smallest"` | **BUG**. Fixed. |
| `BasicExportAction` — `DownloadIcon size="small"` | **BUG**. Fixed. |
| `UserSelectPopover` — `CircleUserIcon size="smallest"` | **BUG**. Fixed. |
| `FirebaseLoginView` — `UserIcon size="medium"` | **BUG**. Fixed. |
| lucide icons sized by a variable or ternary (`Alert`, `Checkbox`, `Select`, `MultiSelect`, `SearchBar`, `SortButton`, `RelationSelector`, `UserSelector`, `property_utils`) | clean. Each resolves to a number. |
| `IconForView`, `AIIcon`, `GitHubIcon`, `LucideIconByName` | clean. The first three map the keyword to pixels; the last takes `number` only. |

Gate: `rebase/lucide-icon-numeric-size` in `eslint.config.mjs`, an error under
`check:lint`. It reads the lucide re-exports from `packages/ui/src/icons/index.ts`,
so a new icon is covered without editing the rule. Each of the five files as they were
before the fix fails it, as do a direct `lucide-react` import and a relative
`../icons` import. `GitHubIcon size="small"` and `size="1.5rem"` pass.

## 66. A node removed while focus is between two elements, inside a focus trap

Radix's `FocusScope` watches a modal for removed nodes. If one goes while
`document.activeElement` is `body`, it assumes the focused element was deleted
and focuses the modal container. But `activeElement` is also `body` during every
ordinary focus move: the browser fires `focusout` before focus lands on the next
element. So anything that unmounts in response to a blur is removed inside that
window. The scope focuses the container, the browser abandons the move it was
making, and Tab from one field lands on the dialog. The next Tab starts again
from the header.

The reported trigger was the CMS "Property ID" tooltip. It wrapped each text
field's input, opened when the input took focus, and closed again on blur. The
tooltip portals into the dialog's popup host, which is inside the focus trap
because the scroll lock only lets a popup scroll there (see the comment on
`popupHost` in `Dialog.tsx`). Neither piece is wrong by itself. The failure
depends on when the removal happens, not on which component does it. A
validation message cleared on blur would do the same.

It hides because clicking into the next field works: the mouse sets focus again
after the correction. Only the keyboard shows it, and jsdom cannot reproduce it.
jsdom finishes the whole focus move before the observer's microtask runs.

**Sweep:** list every focus trap and ask whether anything inside it can remove a
node from a `focusout` or `blur` handler. The fix belongs to the trap, not to
the removers, because the list of removers is open.

**Sweep (2026-09-16):**

| checked | result |
|---|---|
| `@corabase/ui` `Dialog`, the record dialog | **BUG**, the reported one. Fixed by `useRestoreInterruptedFocus`. |
| `@corabase/ui` `Sheet`, the side panel | **BUG**. Same trap, and popups portal into its content. Fixed by the same hook. |
| Direct `@radix-ui/react-dialog`, `react-alert-dialog` or `FocusScope` use outside the kit (`packages/*/src`, `saas/frontend/src`) | clean. None. |
| CMS field bindings wrapping a control in a tooltip | **BUG** (the trigger). The tooltip is removed; the key is an inline `PropertyKeyHint`. |

Gate: `tests/e2e/tests/entity-dialog.spec.ts`. In real Chromium it removes a
node from the dialog in the Email field's `focusout`, then presses Tab and
Shift+Tab. With the hook call removed from `Dialog`, Tab lands on the dialog and
the test fails. The hook takes its note in a `window` capture listener: a note
taken on the container, while bubbling, is too late for a removal made by a
listener on the field itself.

## 67. State that outlives the identity it was computed for

A value computed under one user's permissions is kept somewhere the next user
reads from: a module-level cache, a subscription's last delivery, a connection
authenticated once, a grant that copied the roles it saw. Signing out ends the
session and leaves the value. Signing in as someone else, on the same tab, is
the one path nothing tests — every suite signs in once.

Five instances in one night, in five packages, none aware of the others:

- `plugin-insights` keyed its result cache by widget and path, not user. The
  next account on the tab saw the previous one's figures, computed under the
  previous one's RLS, for the length of `cacheTTL`.
- The admin table's scroll-restoration cache seeded the next user's first
  render with the last user's rows, and kept them when the new user's read was
  refused — `VirtualTable` shows an error only when it has no rows.
- The client socket kept each subscription's `latestData` across a sign-out, and
  a new `listen()` on the same query replayed it without subscribing.
- The client re-authenticated the socket in place when a different account
  signed in, and the server keeps each subscription's identity from when it was
  made, so the old account's rows kept arriving.
- An MCP OAuth refresh re-issued the roles recorded at consent, so a demoted or
  deleted admin kept admin through `/mcp` as long as the client kept
  refreshing.

**Sweep:** list every module-level `Map`/cache, every long-lived connection and
every token or grant that copies claims. For each, ask which identity its
contents were computed under, and what clears it on sign-out *and* on a change
of uid without a sign-out in between. "Keyed by user" is one fix; "cleared by
one function both auth controllers call" is the other, and it is the one that
stays true when the next cache is added.

**Sweep (2026-09-23):**

| checked | result |
|---|---|
| insights cache | **BUG**. Keyed by user now. |
| table scroll cache, edit handoff, display cache, drafts | **BUG**. `clearSessionCaches()` on sign-out and on a different uid; drafts survive a sign-out and go when someone else signs in. |
| client socket cached rows, account switch | **BUG** ×2. Cache dropped with the socket; a different account rebuilds the socket. |
| socket token after a failed refresh | **BUG**. Fell back to the token read before the refresh — the signed-out one. |
| MCP grant roles | **BUG**. Roles, account existence and the revocation watermark re-read on every refresh. |
| `useFetch`, `useCollection`, `useRelationSelector` caches | clean. Keyed by query and cleared by the fetch-cache reset. |

**Sweep (2026-10-02, the server's half of "a connection authenticated once"):**
the Postgres socket stored `session.user` at `AUTHENTICATE` and scoped every
later frame with it, so an open socket read *and wrote* as an identity that had
signed out everywhere, been demoted, deleted, or whose token had expired
(IDENTITY-3). It now keeps the credential and asks `resolveIdentity` — the same
verification `AUTHENTICATE` runs — before each frame (channel frames at most
once a second), on a sweep for sockets that only listen, and on a timer at the
token's `exp`. An ended identity gets `AUTH_ERROR` and close `4001`; changed
roles re-scope the socket's subscriptions. Re-reading the database rather than
publishing a kick event is what makes it hold across instances without the
opt-in bus. `identity-e2e.test.ts` mutation-tests each of the three triggers.

| checked | result |
|---|---|
| Postgres socket, frames after sign-out / logout / demotion / deletion | **BUG**. Re-checked per frame. |
| Postgres socket, subscriptions that only listen | **BUG**. Re-checked by the sweep (30 s, `identityRecheckIntervalMs`). |
| Postgres socket, token expiry | **BUG**. Closed at `exp`; the SDK re-authenticates on every refresh. |
| API-key sockets | **BUG** by construction (same stored identity). The same re-check re-resolves the key; not separately tested. |
| Mongo socket | **OPEN** — same shape, Mongo is out of scope for now. |

## 68. A value the store replaces whole, written as a diff

The unit a write can express is not always the unit the store replaces. A
JSONB column, a Firestore map, a Realtime Database node and a `Date` are each
replaced whole by an update, so a diff finer than that is a destructive write:
what the diff leaves out is deleted, not kept. The inverse is the same bug read
backwards — a whole-value write where the store would have merged.

- The CMS form's `getChanges` walked into objects. A `Date` has no own keys, so
  a date-only edit produced an empty diff and was silently dropped; a map
  sub-key edit sent `{ address: { city } }` and erased `street`; a geopoint
  edit sent half a geopoint and got a 400.
- The table's inline editor built `setIn({}, "address.street", v)` — the same
  partial map — and the popup editor read the nested key flat and saved `{}`.
- The drivers merged a `beforeSave` hook's result with `mergeDeep`, which merges
  arrays index by index: a hook that filtered `lineItems` got the dropped
  elements back. (`mergeDeep` itself is right for the thing that depends on it
  — draft restore — so the fix is at the driver, not the util.)
- The Realtime Database driver saved every update with `set()`, replacing the
  node: editing one field deleted the rest.

**Sweep:** for every write path, name the unit the *store* replaces and check
the diff is never finer than it. The test that finds this edits one leaf of a
nested value and reads the whole value back from the store — not from the form.

## 69. An encoder and its decoder written apart

A value is serialised in one place and parsed in another, and the two were
written by different people against different edge cases. Each passes its own
tests; the round trip is what nobody runs. The failures come from exactly the
values the encoder treats as "nothing": `false`, `0`, `""`, `null`, a
microsecond, a `%`, a quote.

Found in one sweep:

| encoder | decoder | what the round trip lost |
|---|---|---|
| table filter → URL (`encodedValue ? … : "null"`) | URL → live filter | `false`, `0` and `""` became IS NULL on the next row click |
| same | same (`key.replace("_op","")`) | any field whose name contains `_op` |
| search → URL | `decodeURIComponent` twice | a `%` crashed the view on reload |
| GET's ETag over the REST row | write's ETag over the admin row (`{__type:"date"}` → `[object Object]`) | every conditional write got 412; the 412's tag was one constant |
| keyset cursor from the served row (ms) | cursor compared with the column (µs) | rows skipped, or page 2 repeating page 1 forever |
| REST filter `String(date)` | Postgres parsing a local-time string | the zone name, and every millisecond |
| `cloud env pull` `JSON.stringify` | dotenv (unescapes `\n`, `\r` only) | quotes and backslashes |
| CSV export's formula-escape `'` | CSV import | the apostrophe stayed |
| CSV cell text | `JSON.parse` before the target type is known | `1.10`, twenty-digit ids, Excel's `TRUE` |
| MCP gate's `.env` regex (first match) | the CLI's dotenv (last match, `export`) | the gate cleared localhost while the CLI connected to production |
| CDC payload keyed by SQL column | address derived by property key | single-row subscriptions on a `columnName` key |
| collection export, CSV and JSON (`export.ts`) | import: file reader, mapping step, `processValueMapping` | JSON: every geopoint, key-value map and vector, split into `location.latitude` columns no property holds; CSV: every vector, a block list written one cell per item, the dates inside an array of maps or a fixed list, a time of day exported as a timestamp. **2026-10-05:** guarded by `packages/cms/test/data_import/export_import_round_trip.test.ts`, which exports a record holding every admin field (checked against `DEFAULT_FIELD_CONFIGS` and every `DataType`) under all six export settings and imports it back with the real reader, mapping and conversion |

**Sweep:** list every serialise/parse pair and write *one* test per pair that
round-trips `false`, `0`, `""`, `null`, a value containing the format's own
delimiter or escape, and the highest precision the store keeps. Where the pair
can share one implementation, make it share one; the MCP gate now parses with
the same dotenv the CLI does, and the ETag hashes one row shape on both sides.

### Sweep — 2026-09-23, the whole OSS tree

Fifteen read-only hunters, one per slice of `packages/*`, `app/`, `examples/`
and `tooling/scripts` (everything but `saas/` and `website/`), each told to
confirm a failure scenario before reporting and to list what came back clean.
Then one fixer per slice: regression test first, seen red for the stated reason,
fix, mutation-checked by reverting it, committed one finding per commit.

About 270 findings reported and about 250 fixed, plus some forty siblings the
fixers found in the code next to their own — the worst of them the collection
editor's "Import from table", which read `pg_policy` instead of `pg_policies`
and so turned every imported `SELECT` policy into a `FOR ALL` write grant. The
per-slice reports, with every finding's failure scenario and the areas each
hunter found clean, are summarised here; the commits carry the detail (`git log
452c22d10..` from this date).

| slice | found | fixed | notable | left open |
|---|---|---|---|---|
| server auth | 18 | 18 | pre-account-takeover through an unverified email + auto-link (class 42 at the policy's other direction); MFA challenge accepting a revoked token; cookie mode leaking the refresh token on 4 doors; auth limiters ignoring `CORABASE_RATE_LIMIT_STORE` (class 21) | Mongo `unlinkUserIdentity` (Mongo is out of scope for now) |
| server REST/MCP | 18 | 17 + 1 partial | nested routes resolving the parent by exact slug, so the kebab or table spelling switched every nested check off (class 2); ETag over two row shapes (class 69); MCP grants surviving revocation (class 67) | `$inc` crossing `validation.min/max` — needs a guard in the UPDATE, a design call |
| server runtime | 13 | 12 | history revert writing fields the caller may not write (class 42); cron claim retention shorter than the catch-up window that depends on it (new shape: a retention horizon shorter than the lookback it serves); a hung job freezing the worker, the reaper and shutdown | cron enable/disable is per process (needs a persisted state design) |
| storage/email | 10 | 9 | TUS door skipping the rendition prefix → stored XSS (class 42); writes naming any bucket on S3/GCS (class 42) | `mergeDeep` semantics (see class 68 — fixed at the driver instead) |
| Postgres data path | 12 | 12 | driver reads serving `excludeFromApi` columns over the socket and MCP — password hashes (class 42, the worst finding of the night); socket filters as an oracle on hidden fields; composite keys matched on the first column | — |
| Postgres schema | 16 | 16 | FK `REFERENCES` naming the property key, not the column; boot refusing to start over an unmanaged table named `2024_archive`; `db push` auto-approving lossy `ALTER … TYPE` | — |
| MongoDB | 15 | 5 (+3 via auth) | create over an existing id as an upsert — row takeover (class 42) | 10 — Mongo out of scope for now |
| Firebase | 8 | 7 | RTDB update via `set()` (class 68) | RTDB reference storage — needs a format decision |
| client SDK | 15 | 15 | reconnect judged by a counter the recovery resets; stale tab wiping the shared session; offline create without an idempotency key → duplicate on replay | — |
| CMS form | 18 | 18 | date edits dropped, map sub-key edits erasing siblings (class 68); stale field overwriting a concurrent change (class 63's client-side sibling) | — |
| CMS views | 17 | 17 | URL filter round trip (class 69); bulk delete continuing after Escape (class 42) | cms-views-13 partly: a create that doesn't come back through the collection view |
| collection editor + Studio | 17 | 17 | RLS import writing DB roles as app roles — restrictive policies fail open; EXPLAIN ANALYZE executing a DELETE; table rename orphaning every row | — |
| app | 19 | 19 | reset-password and invitation links landing nowhere (class 21); MFA-enrolled accounts locked out of the admin; Back skipping every unsaved-changes blocker | — |
| UI kit + plugins | 15 | 15 | disabled props dropped by `VirtualTableSwitch`, `MultiSelect` (class 12); insights cache (class 67) | — |
| CLI | 19 | 19 | source upload shipping `backups/*.dump` and dev secrets outside git; telemetry sending project names | — |
| MCP pkg, rls-check, tooling | 28 | 28 | MCP destructive gate approving a local URL while the CLI hits prod (class 69); `rls-check` fix SQL injectable through names (class 35); the kubectl hook blind to an env/path prefix (class 18) | three gate fixes landed only after the docs they flagged were corrected |

**What the night says about the classes.** Class 42 (a second door) was the
most common shape again, and the socket, MCP and in-process doors were where it
lived: every one of the worst findings was a door that skipped a check REST
applies. The rule that would have caught most of them is the one class 42
already states — one implementation behind every door — and the fixes followed
it: `assertQueryFieldsReadable` is now exported and called by the socket, MCP
passes a viewer, nested routes share `createRow`/`updateRow`/`deleteRow` with
the root ones.

**UNCOVERED, found on the way:** `packages/firebase` has tests and no `test`
script, so CI has never run them (class 3). ESLint could not load in this
checkout (`zod-validation-error/v4` missing), so none of tonight's commits was
linted until the wrap-up.


### Sweep — 2026-09-27, a second pass over the OSS tree

Four days after the first, seven read-only hunters took angles the first sweep
did not: the CLI's cloud half against the handlers it talks to, the runtime's
contract with the pods that run it, concurrency and transaction state in the
Postgres driver, and a door × operation matrix of every check each door runs
(class 42 read as a table rather than door by door). Same method: a confirmed
failure scenario per finding, a test seen red, the fix mutation-checked, one
commit per finding (`git log df41b1af5..` from this date).

| slice | found | fixed | notable | left open |
|---|---|---|---|---|
| CLI ↔ control plane | 12 | 12 | `deploy` answered a 409 by following an earlier deploy and exited 0 with the new code never shipped; `db backup list` read `filename`/`size` the server never sent (class 69); a repo's `.rebase/cloud.json` chose where `login` sent the password | — |
| runtime contract | 9 | 7 (+2 in the control plane) | SIGTERM never finishing while a WebSocket was open; an install killed partway vouched for by a marker written before it; `JobStore.complete`/`fail` not fenced by the claim, so a stale attempt overwrote a live one | — |
| Postgres concurrency | 10 | 9 | a callback that caught a failed statement turned the write's COMMIT into a silent ROLLBACK while the request answered 200 and webhooks fired; the new `$inc` bound check as an oracle on unreadable fields; a Studio `SET ROLE` surviving on a pooled connection | `dataAsAdmin` inside `afterSave` runs outside the request's transaction — a design call |
| door matrix | 14 | 14 (+4 siblings) | an upsert ran the CREATE pipeline over a stored row (defaults and `created_by` rewritten); `save({ id, status: "new" })` was an UPDATE; history served withheld fields in `previous_values`; the users collection as a second door into user admin on REST, `_batch`, the socket and MCP | an upsert on the users collection took neither rule set (refused on every door since 2026-10-11); the soft-delete condition vs. the documented restore |
| CMS + Studio | 9 | 9 | a spread map's cell saving the whole map from a stale row (class 67, regressing part of d43d5766e); the SQL console editing the wrong row of a JOIN whose tables share an `id` | hover-only destructive buttons in the Studio editors |
| client + plugins | 10 | 7 | channel catch-up stopping at the first page of 200; a parenthesised filter value decoded as a list (class 69); the MCP data fence closable by a row's text | codegen keeping `write: []` fields on `Insert`; `$`-keys in maps; the shared `rebase_auth` storage key |

**What the pass says.** The first sweep's doors were fixed one by one; the matrix
found that the users collection and upsert were doors in their own right, each
reaching the same rows through a path none of the per-door fixes touched. The
transaction finding is class 57's sibling at the database: the error was caught,
so nothing looked wrong, and the database quietly refused to keep what the
request reported saved.

### Sweep — 2026-10-01, by system instead of by package

The two passes above sliced the tree by package, and the next topical audit
(permissions) still found a batch: the problems lived between packages. This
pass sliced by **system** — the seventeen of `docs/audits/systems.json` — and
asked each one the questions of `docs/audits/CHARTER.md` across every door into
it. Sixteen read-only auditors (permissions was being rebuilt in parallel and
was left to that work), then one fixer per system with the same rules as before;
one commit per finding, test seen red, fix mutation-checked
(`git log 11adfaa2a..` on `sweep/2026-10-01`). Unfixed findings went to the
nightly audit routine's backlog, not to a list.

| system | found (C/H/M/L) | fixed | notable | left open |
|---|---|---|---|---|
| data doors | 17 (0/2/8/7) | 5 + door-parity kit | upsert onto a trashed row edited the hidden row and answered 201; `include` + `fields` dropped the relation on REST but not on `listen()` | DD-6, 8–17; socket reads still serve the admin view model (decision) |
| schema pipeline | 18 (1/2/10/5) | 7 | `db push` applied lossy type changes unasked — the detector glued Atlas's header onto the first statement, and 55 unit tests used hand-written plans; introspect → push did not round-trip | SCHEMA-6–8, 11–15, 17–18; `hasOne` UNIQUE (decided, not built) |
| Studio + schema editing | 36 (1/6/21/8) | 16 | SQL console edited the wrong row of a JOIN; a panel save deleted code it could not serialise; the change classifier missed most physical changes | -8, -11, -14–17, -21–26 |
| identity | 24 (0/4/12/8) | 0 | verify-email link as an account-takeover step; a deleted user's revoked tokens worked again | all — the auth files were being rewritten by the permissions work |
| realtime + offline | 18 + 23 re-checked (0/9/9/2) | 13 + offline H1/H3/H4 | CDC NOTIFY carried whole rows (password hashes) to any database login; the client stopped reconnecting after ~60 s; 1000 identical subscribers cost 2002 pool acquisitions for one insert (now 4) | RTO-8, 11, 12, 15, 16; offline H2, M3 |
| storage | 22 (0/3/13/6) | 12 | S3/GCS reported the read time as mtime — no 304, a new rendition object per GET; markdown images embedded a 300 s token | STORAGE-4 (anonymous read via a non-canonical path — middleware), 6, 10, 11, 13–15, 18–22 |
| server logic | 14 (2/1/8/3) | 7 | queues and topics dead in every running backend (a module registry split across two copies); history recorded `afterRead`'s masked view, so a revert wrote the mask | -5 (DD), -9–14 |
| CLI journey | 17 (1/7/9/0) | 11 | `init .` refused a fresh clone; every collection save restarted `corabase dev` twice | CLIJ-10–15 |
| CMS views | 13 (0/1/9/3) | 7 | table, list and card views stopped at row 1,000 | CMSV-2, 9–13 |
| CMS forms | 27 (1/4/14/8) | 9 | duplicating a record moved the original's children to the copy; `conditions` were never evaluated | 6–9, 11, 13, 14, 17–27 |
| UI kit | 24 (0/3/9/12) | 9 | dialogs never took focus; no visible focus ring on filled buttons and switches | UIKIT-8 rest, 10–24, kit strings |
| SDK + types | 24 (0/3/10/11) | 13 | `upsert()` was a plain INSERT over HTTP; no `Access-Control-Expose-Headers`, so `ifMatch` was silently dropped cross-origin | SDK-8, 11, 12, 14–18, 20–23 |
| server ops | 16 (0/2/8/6) | 12 | the self-hosting systemd example could not boot; the runtime image had no `pg_dump`, so scheduled backups never ran | -5, -7, -12, -13, -16 |
| docs vs code | 24 (0/4/13/7) | 10 | the quickstart's first collection could not hold a row (implicit key with no default) | DOCS-13–20, 24 |
| gates | 18 (0/3/7/8) | 9 | one failing e2e package hid the rest; the CLI e2e had been red on main for three days | GATES-7, 10–14, 16–18; gating main (decision) |
| MCP, AI, rls-check | 33 (2/7/17/7) | 23 | the CMS import silently corrupted data (nested keys dropped, `"02134"` → 2134); rls-check graded a Supabase anonymous bypass as clean | AIX-11–15, 21–24, 33 |

**What the pass says.** Ask a system rather than a package and the findings
change shape: three of the worst (the CDC payload, the module-registry split,
the `db push` gate) had passing suites whose fixtures were written by hand —
a stub driver, a single loaded module, a plan without Atlas's header — so the
test agreed with the code and neither met the thing it stood in for. The new
guards run the real thing: real Atlas output, two copies of `@corabase/types`,
a LISTEN as a role with no grants, one contract suite over all three storage
controllers, and the door-parity kit over six doors on real Postgres.

## 70. A multi-step apply whose protective step runs last

An operation changes state in several steps, and the step that makes the new
state safe comes last, after steps that can fail. Every step is right on its
own and every success path ends safe; a failure ends wherever it stopped — with
the dangerous half applied and the protection never reached. Nothing about it
is silent (that is class 57): the command exits 1 and says why. What nobody
asked is what the database looks like at the moment it stops.

The instance: `corabase db push` ran Atlas — which commits a new table with RLS
off, while `rebase_user` already holds DML on it through the schema's default
privileges — then the vector, search and trigger DDL, then the policies, which
were what switched RLS on. A refused search step left a new `secrets` table
readable and writable by every authenticated request, with no policy, until a
later push or boot; with `CORABASE_MIGRATE_ON_BOOT=none`, for good (SCHEMA-11).
The boot door had the same order, and a mirror image of it: a table the
policies step could not lock was closed by revoking the user role — and the
boot's final schema-wide `GRANT … ON ALL TABLES` then handed the privileges
back. The protection ran; a later, broader step that did not know about it
undid it, and the log still said "unreachable rather than unprotected".

**Sweep:** for every multi-step apply, list the steps in order and, for each one
that can fail, write down the state it leaves behind. Any state in which
something is reachable that was not before is the bug: move the protection to
the front, or make it atomic with the change it protects. Then look for a later
broad step that redoes what an earlier narrow one undid on purpose — a
schema-wide grant after a per-table revoke — and make it honour the exception.

**Sweep (2026-10-05, the schema doors):**

| checked | result |
|---|---|
| `db push`: Atlas → vector, search, triggers → policies | **BUG** (SCHEMA-11). Every collection and junction table is locked right after the apply, before anything that can fail; one that cannot be locked is revoked and the push stops before the role step. `db-push-rls-on-failure-e2e.test.ts`. |
| boot and the live schema editor: `CREATE TABLE`, policies only after driver and auth init | **BUG**. The ensure plan emits `ENABLE ROW LEVEL SECURITY` right after each `CREATE TABLE`, junctions included. `ensure-tables-born-locked.test.ts`. |
| boot: a table the policies step revoked, then the final `ensureAppRole` | **BUG**. The bootstrapper keeps what it withdrew and withholds it again after the final grant, and refuses to start if it cannot. `boot-withheld-table-stays-withheld.test.ts`. |
| `db push`'s role step after a table it could not lock | clean — the push exits before it. |
| `db migrate` | clean for the order: `db generate` appends `policies.sql`, every `ENABLE` included, to the migration that creates the tables, and Atlas applies each file in one transaction. |
| `db push`, between Atlas's COMMIT and the lock | **OPEN** — milliseconds in which only a killed process or a lost connection leaves a new table open. Closing it (suspend the default privilege around the apply, or run the plan in Corabase's own transaction) is a decision. |
| processes that do not provision, `CORABASE_MIGRATE_ON_BOOT=none`, every boot's `initializeDriver`, the role steps of `db migrate` and `db pull` | **OPEN** — each grants schema-wide without knowing which collection tables could not be locked, so a table the provisioning boot withdrew is granted again by them. A decision: have `ensureAppRole` withhold every declared table whose RLS is off — fail-closed for deployments serving RLS-off collection tables today. |
| `db generate`, a failure while finishing the migration | **OPEN** (low) — reported as a warning; a failure before the policies are appended leaves a migration that creates tables without RLS. No deterministic trigger found. |

## 71. A word's role decided by a reader that does not hold the spec

A dispatcher names the subcommand before the command parses its line, and
names it as "the first word that is not a flag". But a flag's value is a word
that is not a flag. Which flags take a value is in each command's own spec, and
the dispatcher reads none of them, so a value written before the subcommand, or
standing where a group's default action would be, becomes the subcommand. The
command's own parse would have got it right. It never runs, because the
dispatcher has already refused the line as an unknown command or sent it to the
wrong handler.

The instances: `corabase cloud deployments --limit 5` ran an action called "5",
`corabase cloud debug --host staging.example.com` one called
"staging.example.com", `corabase cloud projects --name shop create` one called
"shop" (and `--help` on that line printed the group's page, not `create`'s).
At the top level, `corabase db --collections ./c push`, `corabase api-keys --name ci
create` and `corabase skills --agent claude install` were each refused as an
unknown subcommand. Every one is a line its command's help offers.
`corabase cloud cron` first shipped with its own re-parse to work around it, and
that is how the class was found.

**Sweep:** for every place that names a command, group or action from the
line, ask what it believes about the flags in front of it. A reader that knows
none of them must either be given the specs (the `cloud` family:
`CLOUD_VALUE_FLAGS`, held to the commands' specs by `value-flags.test.ts`), or
decide from something it does hold, such as the group's vocabulary (`cli.ts`:
`resolveSubcommand`). Then drive the real dispatcher with a value flag *before*
the action, and with the action omitted on a group that has a default.

**Sweep (2026-10-05, the CLI's dispatchers):**

| checked | result |
|---|---|
| `corabase cloud` group and action (`positionals()` in `commands/cloud/index.ts`) | **BUG**. It declares every value flag of the family now. The list is checked against every spec in the directory in both directions, and no flag may be a boolean in one command and take a value in another. `value-flags.test.ts`. |
| `corabase <group> <subcommand>` (`cli.ts`) for `db`, `schema`, `auth`, `apps`, `skills`, `api-keys` | **BUG**. The subcommand is read against the group's vocabulary: a known word wins, a word straight after a flag may be its value, and when no word is known the first word is the subcommand, as before, so a typo is still refused by name. `subcommand-resolution.test.ts`. |
| `corabase cloud cron`'s own action re-parse | removed — the dispatcher is right now. |
| each cloud handler's operands (`parseCloudArgs` with `commandWords`) | clean — a strict parse of the whole line consumes every declared flag with its value (`cloud-args.test.ts`). |
| `corabase telemetry` | clean — resolves its own subcommand with `parseCommandArgs`. |
| a value equal to a subcommand word (`corabase api-keys --name list create` reads `list`) | **OPEN** (low) — unchanged from before. Only the command's spec could tell, and at the top level that spec can live in the database driver's CLI. |
| a value flag before the command itself (`rebase --x y db push`) | **OPEN** (low) — the root parse knows only the root flags. No command documents a flag before its own name. |

## 72. A name with two spellings, looked up by the one the fixtures happen to share

A column has two names: the SQL column (`order_id`) and the Drizzle property it
is keyed under (`orderId`). A table has two ways to be named in a join step: a
`table.column` qualifier, or its position in the path. Config is written in one
spelling; a reader looks the thing up by the other. Every test fixture used the
spelling where both are the same — hand-written tables keyed by column name,
join steps written qualified — so the lookup passed everywhere except on a
generated schema, written the way the docs say.

Found 2026-10-08 from the demo: opening an order from a product's Orders tab
(`products → order_items → orders`, a `via`) failed with "Could not load data",
while the tab listed the same order. The listing and the count that gates a
nested read were two builders; only the listing read both names.

| reader | looked up by | result |
|---|---|---|
| `buildJoinPathConditions` / `buildJoinPathCountQuery` — step tables | `table.column` qualifier only | **BUG** — a documented step named no table. By position now, qualifier wins. |
| `buildSingleJoinCondition` — step columns | property key | **BUG** — fixed with `joinColumn` (SQL name or key). |
| `joinStepCondition` (`RelationService`, includes) | property key | **BUG** — same fix. |
| `buildJoinPathScopeCondition` — last step's target column | property key | **BUG** (latent: a one-step `via` onto a camelCase foreign key) — same fix. |
| `countRelatedRows` for a single-key `via` | the old join builder | **BUG** — now counts through the listing's own scope condition, so the two cannot disagree. |
| `resolveJoinPathWriteMapping` (one-to-one `via` writes) | qualifier only | **BUG** — refused every documented write. By position now. |
| `junction-writes.ts` / `manyToMany` reads | column names | clean — the generator keys junction tables by column name, and the code resolves by `.name`. |

**Sweep:** for every lookup of a column or table from config, ask which of its
names the config holds and which the lookup uses. Then make one fixture
realistic: a table keyed the way the generator keys it (camelCase property,
snake_case column), reached by a step written the way `JoinStep` documents it.
The guard is in `packages/server-postgres/test/e2e/nested-path-writes.test.ts`
(`bylines`), red on the old code for reads, listings and one-step foreign keys.

## 73. A mandatory check passed along inside an optional one

Two questions share a function: "may this credential do this at all?" and "does
this project's hook allow this object?". The second is optional and the first is
not. A caller that wires the function in only when the hook exists drops both, and
every test of the first question had a hook configured, or went through a door
that wired it unconditionally.

Found 2026-11-01 by reading `backend/storage-authorization.md` against the routes:
`POST /api/storage/tus` passed `authorizeUpload` only when `authorize` was set, so
with no hook a key with no storage scope created an upload.

| door | question it reached | result |
|---|---|---|
| `POST /tus` | scope only behind `authorize ? … : undefined` | **BUG** — always passed now. |
| `POST /upload`, `/folder`, `/file/*`, `/metadata`, `/list` | `checkAuthorized` directly | clean. |
| `/tus/:id` | `createTusScopeGuard`, any source: the create checked the source | clean once the create asks. |

The sibling in the same file: `compileStoragePolicies` read "nothing granted" as
"nothing matched", so the hook could override a denial its header says it cannot.

**Sweep:** for every optional hook, list what else the function it guards checks.
The guard is `packages/server/test/storage-scopes.test.ts`, which mounts no hook.

## 74. A name of ours that is someone else's on the registry

A package manager resolves a plain range across every place it knows. A local
package on `"*"` is only local until someone publishes that name higher.

Found 2026-11-01 by following the quickstart literally: `my-app-config` exists on
npm at 1.1.2, so `pnpm install` took it over the workspace's 1.0.0 and ran its
install script, which the scaffold had allowlisted. `workspace:*` would close it
for pnpm and break npm, which the template supports on purpose.

| place | result |
|---|---|
| `template/pnpm-workspace.yaml`, `overlays/baas/pnpm-workspace.yaml` | **BUG** — `preferWorkspacePackages: true`. |
| `allowBuilds` naming `{{PROJECT_NAME}}-config` | **BUG** — removed. |
| `collectDeclaredDependencies` | **BUG** — it trusted the symlink, so the registry package reached the bundle. |
| npm workspaces | not reproduced: a run on a name that exists was not finished. |

**Sweep:** for every dependency a template writes without a scope, ask who owns the
name. The guard is `packages/cli/src/scaffold-workspace-resolution.test.ts`.

## 75. Another dialect's spelling, read as a value in ours

A wire format that falls back to "the whole string is the value" when it does
not recognise an operator will take a condition written in a neighbouring
dialect and run it as an equality. The query is valid, so nothing refuses it:
it matches no rows on a text column and fails with a type error on any other,
and neither says the operator was the problem.

Found 2026-11-07 through the MCP `list_documents` tool. An agent wrote
PostgREST's `difficulty: "is.null"`, then `"eq.null"`, got "not a valid
smallint" for both, and counted the rows by paging the whole collection.

| place | result |
|---|---|
| `deserializeSingle`: `is.null`, `not.is.null`, `is.not.null`, `isNull.null` | **BUG**: 400 naming `isnull.null`/`notnull.null` (`foreignWireSpelling`). |
| `deserializeSingle`: `not.<op>.<value>` | **BUG**: 400 naming `neq`/`nin`/`nlike`/`nilike`, or a `not=(…)` group. |
| `deserializeSingle`: a canonical name (`>=.18`, `is-null.null`) | **BUG**: a parameter reads only REST names, so 400 naming the REST one. |
| group leaves (`or(d.is.null)`, `and(s.not.eq.x)`, which filtered a column `s.not`) | **BUG**: same rejection (`rejectForeignLeaf`). Canonical names stay accepted there, as before. |
| `eq.null` on a non-text column | **BUG** (message only): `describeDataException` names `isnull.null`. `eq.null` stays the text "null" by design. |
| `serializeFilter` given `null`/a number/a boolean | **BUG**: threw "expected a tuple"; now an equality, matching `deserializeFilter`. |
| `list_documents` `where` description | **BUG**: two examples, no operator list, no null test. |
| hosted `query_collection` `where` | clean: tuples with the operator list; a null example added. |
| `serializeFilter` given an object (`{ gte: 100 }`) | clean: throws `TypeError`. |
| `list_documents` given `["gte.10", "lt.99"]` | **OPEN** (low): `serializeFilter` reads it as a tuple and throws. The description shows the tuple form, which works. |

**Sweep:** for every reader that falls back to a value, list the spellings
callers bring from the dialects next door (PostgREST, Supabase, Mongo, the
canonical names of our own), and drive each through every position: query
parameter, JSON `where`, group leaf. The guards are
`packages/common/test/filter-dialect-foreign-spellings.test.ts` and
`packages/server/test/rest-filter-operator-contract.test.ts`.
