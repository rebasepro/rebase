{{/*
Names, labels, and the one thing that matters here: deriving each unit's
environment from the topology rather than asking an operator to restate it.

The variables below are the ones a human gets wrong silently. `CORABASE_ROLE` on
the wrong unit serves no HTTP while `/health` still answers, so readiness passes
and every request 404s. A missing `CORABASE_MIGRATE_ON_BOOT=none` is a boot
refusal on a non-provisioning role — correct, and on Kubernetes that is a crash
loop with its reason in a log nobody is watching. `TRUSTED_PROXY_HOPS` off by
one puts every caller in one rate-limit bucket.

The chart knows all three from the values it was given. So it writes them, and
`config.env` cannot override them: a value that cannot apply is worse than no
value, because the deployment then looks configured.
*/}}

{{- define "corabase.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "corabase.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name (include "corabase.name" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{- define "corabase.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
app.kubernetes.io/name: {{ include "corabase.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{/* Selector labels for one unit. `component` is what separates the units. */}}
{{- define "corabase.selectorLabels" -}}
app.kubernetes.io/name: {{ include "corabase.name" .root }}
app.kubernetes.io/instance: {{ .root.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "corabase.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "corabase.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "corabase.secretName" -}}
{{- if .Values.existingSecret -}}
{{- .Values.existingSecret -}}
{{- else -}}
{{- printf "%s-config" (include "corabase.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "corabase.image" -}}
{{- printf "%s:%s" .Values.image.repository (default .Chart.AppVersion .Values.image.tag) -}}
{{- end -}}

{{/*
The image for ONE unit, which is how a unit gets released on its own.

Takes {root, unit}. A unit that names neither a repository nor a tag renders
exactly what `corabase.image` renders, so the common deployment is unchanged and
stays a single artifact.

The repository is inherited when only a tag is pinned, because pinning a tag is
the overwhelmingly common case: one project, one image, one unit held a build
behind while the rest move. Naming a different repository is for the case where
the units are genuinely built separately.

What this cannot do is make skew safe — see `_validate.tpl` and the schema stamp
in the runtime. It only makes it deliberate.
*/}}
{{- define "corabase.unitImage" -}}
{{- $root := .root -}}
{{- $unit := default (dict) .unit -}}
{{- $image := default (dict) $unit.image -}}
{{- $repository := default $root.Values.image.repository $image.repository -}}
{{- $tag := default (default $root.Chart.AppVersion $root.Values.image.tag) $image.tag -}}
{{- printf "%s:%s" $repository $tag -}}
{{- end -}}

{{/*
Whether anything other than the api provisions the schema.

One answer, derived once: the Job owns DDL when it is enabled, and otherwise the
api does exactly what an unsplit deployment already does. Two places deciding
this independently is how you get either nobody provisioning or a race.
*/}}
{{- define "corabase.jobOwnsSchema" -}}
{{- if and .Values.migrationJob.enabled .Values.provision -}}true{{- else -}}false{{- end -}}
{{- end -}}

{{/* Resolved rate-limit store: `auto` becomes sql as soon as a second HTTP
     process exists, and memory otherwise — the default that costs nothing. */}}
{{- define "corabase.rateLimitStore" -}}
{{- $store := .Values.sharedState.rateLimitStore -}}
{{- if eq $store "auto" -}}
  {{- $httpUnits := int .Values.api.replicas -}}
  {{- if and .Values.split .Values.functions.enabled -}}
    {{- $httpUnits = add $httpUnits (int .Values.functions.replicas) -}}
  {{- end -}}
  {{- if gt $httpUnits 1 -}}sql{{- else -}}memory{{- end -}}
{{- else -}}
  {{- $store -}}
{{- end -}}
{{- end -}}

{{/*
One credential from the release Secret, by reference. Takes {root, key,
optional}; `key` is the CORABASE_ name.

Under a chart-owned Secret the chart wrote the key itself, so the reference is
exactly what it was: required unless `optional` says otherwise.

Under `existingSecret` the Secret is the operator's, and until 0.39 this chart
told them to fill it with REBASE_SERVICE_KEY, REBASE_ADMIN_EMAIL and so on. A
required reference to the new name turned every pod of an upgraded release
into CreateContainerConfigError ("couldn't find key CORABASE_SERVICE_KEY"),
and an optional one dropped the seeded admin without a word. So both spellings
are referenced, both optional: whichever key the Secret has becomes an env var,
the missing one is simply not set, and the image's entrypoint copies REBASE_*
to CORABASE_* when the new name is unset — the new spelling wins when both are
there.

Making the service key optional here costs nothing the chart could check: it
cannot read a Secret it does not own (`lookup` is empty under `helm template`),
and a required reference only ever caught the spelling, not the value.
*/}}
{{- define "corabase.secretEnv" -}}
{{- $root := .root -}}
{{- $legacy := printf "REBASE_%s" (trimPrefix "CORABASE_" .key) -}}
- name: {{ .key }}
  valueFrom:
    secretKeyRef:
      name: {{ include "corabase.secretName" $root }}
      key: {{ .key }}
{{- if or .optional $root.Values.existingSecret }}
      optional: true
{{- end }}
{{- if $root.Values.existingSecret }}
- name: {{ $legacy }}
  valueFrom:
    secretKeyRef:
      name: {{ include "corabase.secretName" $root }}
      key: {{ $legacy }}
      optional: true
{{- end }}
{{- end -}}

{{/*
The environment shared by every backend unit.

Secrets arrive by reference, never by value: a Deployment's env is readable by
anyone who can read Deployments, which is a wider set than anyone who can read
Secrets.
*/}}
{{/*
Takes {root, unit}. `unit` may be empty — the migration Job has no unit-level
overrides and passes one — and the only thing read from it is the bundle, which
is what lets one Deployment carry a different build than its siblings.
*/}}
{{- define "corabase.commonEnv" -}}
{{- $unit := default (dict) .unit -}}
{{- with .root -}}
- name: PORT
  value: {{ .Values.service.port | quote }}
- name: NODE_ENV
  value: production
- name: DATABASE_URL
  valueFrom:
    secretKeyRef:
      name: {{ include "corabase.secretName" . }}
      key: DATABASE_URL
- name: JWT_SECRET
  valueFrom:
    secretKeyRef:
      name: {{ include "corabase.secretName" . }}
      key: JWT_SECRET
{{ include "corabase.secretEnv" (dict "root" . "key" "CORABASE_SERVICE_KEY") }}
{{- if .Values.config.corsOrigins }}
- name: CORS_ORIGINS
  value: {{ .Values.config.corsOrigins | quote }}
{{- else if .Values.ingress.host }}
- name: CORS_ORIGINS
  value: {{ printf "https://%s" .Values.ingress.host | quote }}
{{- end }}
{{/* Self-registration is off unless the chart is told otherwise: the Ingress
     and its certificate come up before anyone has opened the sign-up form, so
     an open form is a race the operator can lose for their own deployment.
     The first account is named below instead. */}}
{{- if not .Values.config.allowSelfRegistration }}
- name: DISABLE_SELF_REGISTRATION
  value: "true"
{{- end }}
{{- if or .Values.config.adminEmail .Values.existingSecret }}
{{ include "corabase.secretEnv" (dict "root" . "key" "CORABASE_ADMIN_EMAIL" "optional" true) }}
{{ include "corabase.secretEnv" (dict "root" . "key" "CORABASE_ADMIN_PASSWORD" "optional" true) }}
{{- end }}
- name: CORABASE_RATE_LIMIT_STORE
  value: {{ include "corabase.rateLimitStore" . | quote }}
{{- if .Values.mcp.enabled }}
{{/* Written by the chart, not by the project: CORABASE_MCP_ENABLED is a topology
     variable and `_validate.tpl` refuses it in `config.env`. Without this block
     the refusal would leave a Helm operator no supported way to turn the surface
     on at all. */}}
- name: CORABASE_MCP_ENABLED
  value: "true"
- name: CORABASE_PUBLIC_URL
  value: {{ .Values.mcp.publicUrl | quote }}
{{- if not .Values.mcp.openRegistration }}
- name: CORABASE_MCP_OPEN_REGISTRATION
  value: "false"
{{- end }}
{{- end }}
{{- if .Values.sharedState.requireSchemaMatch }}
- name: CORABASE_REQUIRE_SCHEMA_MATCH
  value: "true"
{{- end }}
{{- if eq .Values.bundle.mode "url" }}
{{/* A unit may fetch a bundle of its own — that is what makes one unit
     releasable without the others. Absent, it fetches the release's. */}}
- name: CORABASE_BUNDLE_URL
  value: {{ default .Values.bundle.url $unit.bundleUrl | quote }}
{{/* Unpack into the volume above rather than the container's writable layer.
     The runtime fetches, unpacks and installs the bundle's dependencies itself,
     and an install holds three copies of the tree at once — the archive, npm's
     cache and the extracted node_modules — so this is the one place in a pod's
     life that needs real disk. CORABASE_BUNDLE is deliberately NOT set: it means
     "already on disk" and would skip the fetch entirely. */}}
- name: CORABASE_BUNDLE_FETCH_DIR
  value: {{ .Values.bundle.path | quote }}
{{- if .Values.bundle.token }}
{{ include "corabase.secretEnv" (dict "root" . "key" "CORABASE_BUNDLE_TOKEN") }}
{{- end }}
{{- else }}
- name: CORABASE_BUNDLE
  value: {{ .Values.bundle.path | quote }}
{{- end }}
{{- range $key, $value := .Values.config.env }}
- name: {{ $key }}
  value: {{ $value | quote }}
{{- end }}
{{- end -}}
{{- end -}}

{{/*
The topology environment for one unit, written by the chart and not overridable.

Mirrors what the platform pins for a managed pod, for the same reason: these are
statements about who decides, and a deployment where the operator and the chart
both have an opinion is one where the failure is invisible.
*/}}
{{- define "corabase.roleEnv" -}}
{{- $role := .role -}}
{{- $root := .root -}}
{{- if $root.Values.split }}
- name: CORABASE_ROLE
  value: {{ $role | quote }}
{{- end }}
{{- $provisions := and $root.Values.provision (eq (include "corabase.jobOwnsSchema" $root) "false") (or (eq $role "api") (eq $role "all")) -}}
{{- if not $root.Values.provision }}
{{/* The database changes only through the operator's own change process:
     nothing in this release creates or alters anything in it. */}}
- name: CORABASE_PROVISION
  value: "false"
- name: CORABASE_MIGRATE_ON_BOOT
  value: "none"
{{- else if $provisions }}
- name: CORABASE_MIGRATE_ON_BOOT
  value: {{ $root.Values.migrationJob.mode | quote }}
{{- else }}
{{/* Every non-provisioning process, including the api when the Job owns DDL.
     The runtime REFUSES to boot a functions or worker role that would also
     provision, so omitting this is a crash loop rather than a race. */}}
- name: CORABASE_MIGRATE_ON_BOOT
  value: "none"
{{- end }}
{{/*
How many proxies stand between a caller and this process.

Left unset the runtime reads 0, which means it IGNORES X-Forwarded-For and keys
every rate limit on the socket address it sees — the ingress controller. One
caller then exhausts the shared bucket for everyone, including the auth limiter,
and the only sign is a single warning line the runtime logs once.

The `functions` unit below has always been given this, with a comment saying
"same as the api". The api was never given it. A default install renders an
ingress and no hops, so every self-hosted deployment counted every client as one
client.

The chart knows about the ingress it renders, and about nothing in front of it —
so this is `ingress.trustedProxyHops`, defaulting to 1 when the chart's own
ingress is enabled and 0 when it is not. An operator fronting the ingress with a
CDN or a cloud load balancer of their own raises it, because only they can know.
*/}}
{{- if or (eq $role "api") (eq $role "all") }}
- name: TRUSTED_PROXY_HOPS
  value: {{ (default (ternary 1 0 $root.Values.ingress.enabled) $root.Values.ingress.trustedProxyHops) | quote }}
{{- end }}
{{- if eq $role "functions" }}
{{- with $root.Values.functions.only }}
- name: CORABASE_FUNCTIONS_ONLY
  value: {{ join "," . | quote }}
{{- end }}
{{- with $root.Values.functions.exclude }}
- name: CORABASE_FUNCTIONS_EXCLUDE
  value: {{ join "," . | quote }}
{{- end }}
{{/* This unit sits behind the ingress only — one hop, same as the api. It is
     stated rather than left to the default because the api-side proxy path
     (CORABASE_FUNCTIONS_UPSTREAM) would add a second hop, and the difference
     between them is every caller sharing one rate-limit bucket. */}}
- name: TRUSTED_PROXY_HOPS
  value: "1"
{{- end }}
{{- if eq $role "worker" }}
{{- if ne (toString $root.Values.worker.cronScheduler) "<nil>" }}
- name: CORABASE_CRON_SCHEDULER
  value: {{ $root.Values.worker.cronScheduler | quote }}
{{- end }}
{{- if ne (toString $root.Values.worker.jobWorkers) "<nil>" }}
- name: CORABASE_JOB_WORKERS
  value: {{ $root.Values.worker.jobWorkers | quote }}
{{- end }}
{{- end }}
{{- if and (or (eq $role "api") (eq $role "all")) $root.Values.split }}
{{/* Cron and the job queue stay on the api by default, so a two-unit split is
     complete without a worker. With a worker present they move there, and this
     is what takes them off the request path — whether or not a functions unit
     exists beside them. */}}
{{- if $root.Values.worker.enabled }}
- name: CORABASE_CRON_SCHEDULER
  value: "false"
- name: CORABASE_JOB_WORKERS
  value: "false"
{{- end }}
{{- end }}
{{- end -}}

{{/*
Scratch space for a fetched bundle.

`mode: url` re-fetches on every pod start rather than depending on a volume
surviving a reschedule — a pod that comes back on another node has to be able to
get its own project, or the deployment is one eviction away from an empty
container.

The runtime downloads and unpacks into a temporary directory of its own
choosing, and `CORABASE_BUNDLE` is deliberately NOT set in this mode because an
explicit path always wins over a URL. So what this mounts is writable scratch at
/tmp, not a bundle directory: the download is several hundred megabytes for a
project with real dependencies, and a node whose ephemeral storage fills up
evicts pods for reasons that read as unrelated.
*/}}
{{/*
The volume a fetched bundle is unpacked into.

Only `mode: url` has one. Under `mode: image` the bundle is already in the image
at `bundle.path` and nothing is written at runtime.

An emptyDir rather than a PVC: the tree is derived entirely from a tarball the
runtime can fetch again, so it belongs to the pod's lifetime. It survives a
container restart within the pod, though, which is deliberate — the runtime
reuses an unpacked tree it finds, so a restart costs a manifest check instead of
a download and an `npm ci`.
*/}}
{{- define "corabase.bundleVolumes" -}}
{{- if eq .Values.bundle.mode "url" }}
{{- if .Values.bundle.sizeLimit }}
- name: bundle-scratch
  emptyDir:
    sizeLimit: {{ .Values.bundle.sizeLimit }}
{{- else }}
{{/* `emptyDir:` with nothing under it parses as null, not as an empty object,
     and the API server rejects the volume. */}}
- name: bundle-scratch
  emptyDir: {}
{{- end }}
{{- end }}
{{- end -}}

{{- define "corabase.bundleVolumeMounts" -}}
{{- if eq .Values.bundle.mode "url" }}
- name: bundle-scratch
  mountPath: {{ .Values.bundle.path | quote }}
{{- end }}
{{- end -}}
