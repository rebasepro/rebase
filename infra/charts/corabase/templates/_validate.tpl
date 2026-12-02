{{/*
Refusals.

Every check here guards a failure that produces no error at runtime — the
deployment comes up, readiness passes, and something quietly stops being true.
A chart that rendered them anyway would be handing over a cluster that looks
right, which is the state these are all about avoiding.

`fail` aborts the render, so none of this can be skipped by not reading it.
Each message names the value to change, because the reader is looking at a
failed `helm install` and has one screen to work from.
*/}}

{{- define "corabase.validate" -}}

{{/* ── Credentials ──────────────────────────────────────────────────────── */}}
{{- if not .Values.existingSecret }}
  {{- if not .Values.config.databaseUrl }}
    {{- fail "config.databaseUrl is required (or set existingSecret to a Secret carrying DATABASE_URL)." }}
  {{- end }}
  {{- if not .Values.config.jwtSecret }}
    {{- fail "config.jwtSecret is required (or set existingSecret). Use at least 32 random characters." }}
  {{- end }}
  {{- if not .Values.config.serviceKey }}
    {{- fail "config.serviceKey is required (or set existingSecret). Use at least 32 random characters." }}
  {{- end }}
{{- end }}

{{/* ── The first account ────────────────────────────────────────────────── */}}
{{/*
  With self-registration off and no seeded admin, the release comes up with an
  empty user table and no way to produce the first authenticated caller — a
  deployment nobody can sign in to. That is a values mistake, and it is worth
  catching here rather than at the sign-in form, so the two settings are
  checked against each other.

  `existingSecret` is trusted to carry the credentials: the chart cannot read a
  Secret it does not own, and refusing on that basis would block the correct
  way to manage them.
*/}}
{{- if and (not .Values.config.allowSelfRegistration) (not .Values.config.adminEmail) (not .Values.existingSecret) }}
  {{- fail "Set config.adminEmail and config.adminPassword — with self-registration off (the default) there is otherwise no way to sign in to this release. Or set config.allowSelfRegistration=true, understanding that the first person to reach the sign-up form becomes its administrator." }}
{{- end }}
{{- if and .Values.config.adminPassword (lt (len .Values.config.adminPassword) 12) }}
  {{- fail "config.adminPassword must be at least 12 characters — the runtime refuses to create the account otherwise, and the release would come up with no way to sign in." }}
{{- end }}
{{/* The login route parses its body with `z.string().email()`, which wants a dot
     in the domain. `admin@localhost` seeds fine and then 400s on every sign-in,
     leaving a release with an admin account and no way to reach it. Caught here
     rather than at boot, because a chart that installs and cannot be signed in
     to looks like a working install. */}}
{{- if and .Values.config.adminEmail (not (regexMatch "^[^@[:space:]]+@[^@[:space:]]+\\.[^@[:space:]]+$" .Values.config.adminEmail)) }}
  {{- fail (printf "config.adminEmail must be an address the login route accepts — %s has no dot in its domain, so the account would seed and then refuse every sign-in." .Values.config.adminEmail) }}
{{- end }}

{{/* ── Bundle ───────────────────────────────────────────────────────────── */}}
{{- if not (has .Values.bundle.mode (list "image" "url")) }}
  {{- fail (printf "bundle.mode=%q is not a mode. Use \"image\" (bundle baked into your own image) or \"url\" (fetched at pod start)." .Values.bundle.mode) }}
{{- end }}
{{- if and (eq .Values.bundle.mode "url") (not .Values.bundle.url) }}
  {{- fail "bundle.mode=url needs bundle.url. With no bundle the runtime has no project to serve." }}
{{- end }}
{{/*
  `url` mode is served by the runtime fetching its own bundle at boot. That
  capability landed after 0.16.0, and the stock image at or below it looks only
  for a bundle already on disk: it exits with `No bundle found at /bundle.`
  before @corabase/server is imported, so every workload in the release
  crashloops — or, with the migration Job enabled, `helm install` aborts at the
  pre-install hook.

  The chart had no init container to fetch one either (`git log -S initContainers`
  over this directory is empty), so this mode has never worked in a published
  chart while values.yaml, the README's mode table and the `mode=image` refusal
  below all recommended it. Refusing is the whole fix: there is nothing to
  repair at runtime, and an operator reading a failed `helm install` has one
  screen to work from, so the message names the value to change.
*/}}
{{- /* The stock runtime image, under its Docker Hub name before and after the rename. */ -}}
{{- $stockImage := has .Values.image.repository (list "rebasepro/server" "corabase/server") }}
{{- if eq .Values.bundle.mode "url" }}
  {{- $tag := default .Chart.AppVersion .Values.image.tag }}
  {{- if and $stockImage (semverCompare "<=0.16.0" $tag) }}
    {{- fail (printf "bundle.mode=url needs a runtime that fetches its own bundle, and %s:%s cannot — it looks only for a bundle already on disk and exits with `No bundle found at /bundle.`. Pin image.tag to a release above 0.16.0, or use bundle.mode=image with a bundle baked into your own image." .Values.image.repository $tag) }}
  {{- end }}
{{- end }}
{{- if and (eq .Values.bundle.mode "image") $stockImage }}
  {{- fail (printf "bundle.mode=image means the bundle is baked into image.repository, but that is still the stock runtime image (%s), which contains no project. Build one FROM %s with `COPY dist-bundle /bundle` and set image.repository to it — or use bundle.mode=url." .Values.image.repository .Values.image.repository) }}
{{- end }}

{{/* ── The MCP surface needs an origin ──────────────────────────────────── */}}
{{/*
`CORABASE_PUBLIC_URL` is not optional once the surface is on. Every document it
serves names absolute URLs and the token audience is one of them, so the runtime
declines to mount without it — and says so in a boot log nobody reads, on a
release that otherwise comes up healthy and simply has no /mcp. Refusing at
render time puts the failure where the mistake was made.
*/}}
{{- if .Values.mcp.enabled }}
  {{- if not .Values.mcp.publicUrl }}
    {{- fail "mcp.enabled is true but mcp.publicUrl is empty. The MCP surface serves absolute URLs — the OAuth issuer identity and the audience its own tokens are checked against — and cannot take them from the Host header without letting the caller choose them. The runtime declines to mount the surface without it, so the release would come up healthy with no /mcp. Set mcp.publicUrl to this release's externally reachable origin, e.g. https://app.example.com" }}
  {{- end }}
{{- end }}

{{/* ── Topology variables in config.env ─────────────────────────────────── */}}
{{/*
Who decides the topology.

`config.env` is the operator's own environment for the project, and it is
rendered into the same `env` list the chart writes its topology decisions into.
Under `split` the chart's entry is written after the operator's and Kubernetes
takes the last one, so theirs silently does nothing. Unsplit — the default —
the chart writes no CORABASE_ROLE at all, so theirs is the only one and it takes
effect.

That second case is why this refuses instead of ignoring. `CORABASE_ROLE=worker`
on the single pod produces a deployment that serves no HTTP, and because
`/livez` and `/health` both answer on every role, the startup, liveness and
readiness probes all pass and the rollout reports success. Every request 404s.
The cloud shipped exactly this failure before pinning the same list.

Each is refused under its `REBASE_` spelling too: the runtime copies
`REBASE_X` to `CORABASE_X` when the new name is unset, so unsplit
`REBASE_ROLE=worker` is the same pod that serves nothing.

Kept in step with `TOPOLOGY_ENV_VARS` in
`packages/server/src/deploy/pod-contract.ts` by `scripts/check-chart.mjs`,
which cannot import TypeScript and so compares the two lists as text.
*/}}
{{- $topologyEnv := list "CORABASE_ROLE" "CORABASE_FUNCTIONS_ONLY" "CORABASE_FUNCTIONS_EXCLUDE" "CORABASE_FUNCTIONS_UPSTREAM" "CORABASE_CRON_SCHEDULER" "CORABASE_JOB_WORKERS" "CORABASE_RLS_AUDIT" "CORABASE_MCP_ENABLED" "CORABASE_MIGRATE_ON_BOOT" "CORABASE_PROVISION" "CORABASE_PROVISION_ONLY" "TRUSTED_PROXY_HOPS" "CORABASE_RATE_LIMIT_STORE" "CORABASE_REQUIRE_SCHEMA_MATCH" -}}
{{- range $name, $value := .Values.config.env }}
  {{- $current := $name }}
  {{- if hasPrefix "REBASE_" $name }}
    {{- $current = printf "CORABASE_%s" (trimPrefix "REBASE_" $name) }}
  {{- end }}
  {{/* `config.env` reaches every unit, so this one turns each Deployment into
       a run that provisions and exits 0. The migration Job sets it in its own
       env, which is the chart deciding. Its own message, because the one below
       points at `split`, and the step this asks for is the Job's. */}}
  {{- if eq $current "CORABASE_PROVISION_ONLY" }}
    {{- fail (printf "config.env sets the provision-only switch (%s), which reaches every unit in this release: each pod would provision, exit 0 and be restarted, and the rollout would never become ready. The chart already runs that step as its migration Job (migrationJob.enabled). With provision=false, run the image with CORABASE_PROVISION_ONLY=true under your own change process, outside this release." $name) }}
  {{- end }}
  {{- if has $current $topologyEnv }}
    {{- fail (printf "config.env sets %s, which decides this release's topology and is the chart's to own. Set here it either does nothing (under split, the chart's value is written last and wins) or takes effect unsupervised (unsplit, where nothing overrides it) — and a wrong topology passes every probe, because /livez and /health answer on every role. Use `split` and the api/functions/worker blocks instead." $name) }}
  {{- end }}
{{- end }}

{{/* ── Topology ─────────────────────────────────────────────────────────── */}}
{{- if and (not .Values.split) (or .Values.functions.enabled .Values.worker.enabled) }}
  {{- fail "functions.enabled / worker.enabled do nothing while split=false — one process already serves everything. Set split=true to run them separately, or turn them off." }}
{{- end }}

{{- if and .Values.functions.enabled .Values.functions.only .Values.functions.exclude }}
  {{- if and (gt (len .Values.functions.only) 0) (gt (len .Values.functions.exclude) 0) }}
    {{- fail "functions.only and functions.exclude are mutually exclusive — set one or neither. Both together describes a selection nobody can read." }}
  {{- end }}
{{- end }}

{{/* ── Per-unit release ─────────────────────────────────────────────────────
     Pinning a unit is how one gets rolled without the others. Both refusals
     below are about a pin that cannot take effect: one unit means there is
     nothing to pin apart, and a baked-in bundle is not fetched from a URL. A
     pin that quietly does nothing is worse than no pin — the operator believes
     a unit is held at a version it is not held at. */}}
{{- range $name := list "api" "functions" "worker" }}
  {{- $unit := index $.Values $name }}
  {{- $pinned := or (and $unit.image (or $unit.image.repository $unit.image.tag)) $unit.bundleUrl }}
  {{- if and $pinned (not $.Values.split) }}
    {{- fail (printf "A unit pinned to its own build needs split=true: %s.image / %s.bundleUrl do nothing while one process serves everything, because there is no second unit to hold at a different build. Set split=true, or remove the pin." $name $name) }}
  {{- end }}
  {{- if and $unit.bundleUrl (ne $.Values.bundle.mode "url") }}
    {{- fail (printf "A per-unit bundle URL is only fetched when bundle.mode=url. %s.bundleUrl is set, but bundle.mode=%q, so the bundle comes from the image and that URL is never read. Use bundle.mode=url, or pin %s.image instead." $name $.Values.bundle.mode $name) }}
  {{- end }}
{{- end }}

{{/* ── Shared state ─────────────────────────────────────────────────────────
     The count of processes that serve HTTP and could therefore hold a private
     rate-limit budget. Static units are excluded: they mount no API surface.  */}}
{{- $httpUnits := int .Values.api.replicas }}
{{- if and .Values.split .Values.functions.enabled }}
  {{- $httpUnits = add $httpUnits (int .Values.functions.replicas) }}
{{- end }}

{{- if gt $httpUnits 1 }}
  {{- if eq .Values.sharedState.rateLimitStore "memory" }}
    {{- fail (printf "This topology runs %d processes that serve HTTP, and sharedState.rateLimitStore=memory gives each one its own budget — so every caller gets %d times the limit, with nothing in any log to say so. Use \"sql\" (or \"auto\", which picks it for you)." $httpUnits $httpUnits) }}
  {{- end }}
{{- end }}

{{- if not (has .Values.sharedState.rateLimitStore (list "auto" "sql" "memory")) }}
  {{- fail (printf "sharedState.rateLimitStore=%q is not a store. Use auto, sql, or memory." .Values.sharedState.rateLimitStore) }}
{{- end }}

{{/* ── Static apps ──────────────────────────────────────────────────────── */}}
{{- $seenPaths := dict }}
{{- $seenNames := dict }}
{{- range .Values.staticApps }}
  {{- if not .name }}
    {{- fail "every entry in staticApps needs a name — it is the Deployment and Service name." }}
  {{- end }}
  {{- if not .path }}
    {{- fail (printf "staticApps entry %q needs a path, e.g. /admin. Several apps share one host, so each has to say where it answers." .name) }}
  {{- end }}
  {{- if not (hasPrefix "/" .path) }}
    {{- fail (printf "staticApps entry %q has path %q, which must start with a slash." .name .path) }}
  {{- end }}
  {{- if hasKey $seenPaths .path }}
    {{- fail (printf "two staticApps claim path %q. The ingress would route both to whichever rule nginx sorted first, and the other would never answer." .path) }}
  {{- end }}
  {{- if hasKey $seenNames .name }}
    {{- fail (printf "two staticApps are named %q." .name) }}
  {{- end }}
  {{- if not .image }}
    {{- fail (printf "staticApps entry %q needs an image — a static bundle is its own build, not part of the backend's." .name) }}
  {{- end }}
  {{- if hasPrefix "/api" .path }}
    {{- fail (printf "staticApps entry %q claims %q, which is inside the API's own prefix. It would shadow routes the SDK depends on." .name .path) }}
  {{- end }}
  {{- $_ := set $seenPaths .path true }}
  {{- $_ := set $seenNames .name true }}
{{- end }}

{{/* ── Ingress ──────────────────────────────────────────────────────────── */}}
{{- if and .Values.ingress.enabled (not .Values.ingress.host) }}
  {{- fail "ingress.enabled needs ingress.host. Set ingress.enabled=false if something else fronts this release." }}
{{- end }}

{{/*
`push` is deliberately absent. The runtime image refuses it — "not supported by
the runtime image" — and this chart both validated it and recommended it, so a
values file that took the recommendation produced a migration Job that failed
four times and, with migrationJob.enabled=false, put the same value on the API
Deployment and crash-looped every pod.

The reason it is not there is not an omission to be corrected: applying
collection schema changes at boot is destructive, and `corabase db push` from a
checkout or CI dry-runs it, refuses destructive changes without confirmation,
and can take a backup first. None of that is available to a pod starting at 3am.
*/}}
{{- if eq .Values.migrationJob.mode "push" }}
  {{- fail "migrationJob.mode=push is refused by the runtime image, so a Job set to it fails and a release with migrationJob.enabled=false crash-loops the API instead. Use \"ensure\" — it creates missing tables, columns and enum types additively — and run `corabase db push` from a checkout or CI for a change that drops or rewrites something." }}
{{- end }}
{{- if not (has .Values.migrationJob.mode (list "ensure")) }}
  {{- fail (printf "migrationJob.mode=%q is not a mode. The only one the runtime image accepts is \"ensure\", which creates what is missing." .Values.migrationJob.mode) }}
{{- end }}

{{- end -}}
