#!/usr/bin/env node
/**
 * The Helm chart, rendered.
 *
 * The chart shipped with no coverage of any kind — no lint, no render, nothing
 * in CI. That is a bad trade for this particular artifact, because a chart's
 * failure mode is not a stack trace: it is a cluster that comes up looking
 * right. `_validate.tpl` exists precisely for that, with nineteen refusals
 * guarding topologies that produce no error at runtime — and every one of them
 * was unexercised, so a template edit could quietly stop refusing and nothing
 * would notice until a deployment counted its rate limits three times.
 *
 * Three things are checked, in increasing order of what they can catch:
 *
 *   1. `helm lint` — the chart parses and its metadata is well-formed.
 *   2. Renders. Each topology is rendered and read: the roles, who provisions,
 *      which units exist, where the ingress sends `/api/functions`. These are
 *      the decisions the chart makes on the operator's behalf, and they are
 *      invisible in the values file.
 *   3. Refusals. Every `fail` in `_validate.tpl` must be reachable from a case
 *      below. The list is extracted from the template rather than written out
 *      here, so a refusal added later fails this check until it has a case —
 *      the same shape as `runtime-surfaces.test.ts`'s "has a probe for every
 *      declared surface", and for the same reason.
 *
 * Run:  node tooling/scripts/check-chart.mjs
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { probeTool } from "./probe-tool.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const CHART = path.join(ROOT, "infra/charts/corabase");

const RED = "\x1b[0;31m";
const GREEN = "\x1b[0;32m";
const YELLOW = "\x1b[1;33m";
const DIM = "\x1b[2m";
const NC = "\x1b[0m";

const problems = [];

/** The four values every valid render needs, plus an image that is not the stock one. */
const BASE = [
    "--set", "config.databaseUrl=postgres://corabase:corabase@db:5432/corabase",
    "--set", "config.jwtSecret=0123456789012345678901234567890123456789",
    "--set", "config.serviceKey=9876543210987654321098765432109876543210",
    // The chart ships with self-registration off, so a release has to name the
    // account its operator signs in with — otherwise it comes up with an empty
    // user table and no way to produce the first authenticated caller.
    "--set", "config.adminEmail=ops@example.com",
    "--set", "config.adminPassword=an-adequately-long-password",
    "--set", "ingress.host=api.example.com",
    "--set", "image.repository=example/my-app"
];

function helm(args) {
    try {
        return { ok: true, out: execFileSync("helm", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
    } catch (err) {
        // helm writes refusals to stderr and exits non-zero. Both streams matter:
        // a template error names the file on one and the message on the other.
        return { ok: false, out: `${err.stdout ?? ""}${err.stderr ?? ""}` };
    }
}

function render(extra = []) {
    return helm(["template", "corabase", CHART, ...BASE, ...extra]);
}

// ── 0. helm must exist ───────────────────────────────────────────────────────
const helmProbe = probeTool("helm");
if (!helmProbe.ok) {
    console.error(
        `${RED}✗ helm is not available: ${helmProbe.reason}.${NC}\n` +
        `  This check renders the chart; it cannot be done without helm.\n` +
        `  macOS: brew install helm   ·   CI: azure/setup-helm@v4\n`
    );
    process.exit(1);
}

// ── 1. lint ──────────────────────────────────────────────────────────────────
const lint = helm(["lint", CHART, ...BASE]);
if (!lint.ok) problems.push(`helm lint failed:\n${lint.out.split("\n").map(l => `      ${l}`).join("\n")}`);

// ── 2. renders ───────────────────────────────────────────────────────────────

/** Deployment/Service/Job names in a rendered manifest, by kind. */
function namesOf(yaml, kind) {
    const names = [];
    for (const doc of yaml.split(/^---$/m)) {
        if (!new RegExp(`^kind:\\s*${kind}\\s*$`, "m").test(doc)) continue;
        const m = /^metadata:\s*\n(?:\s+.*\n)*?\s+name:\s*(\S+)/m.exec(doc);
        if (m) names.push(m[1]);
    }
    return names.sort();
}

/** The container env of one Deployment, as a map. */
function envOf(yaml, deploymentName) {
    const doc = yaml.split(/^---$/m).find(d =>
        /^kind:\s*Deployment\s*$/m.test(d) && new RegExp(`name:\\s*${deploymentName}\\s*$`, "m").test(d));
    if (!doc) return undefined;
    const env = {};
    const re = /^\s+- name: ([A-Z_][A-Z0-9_]*)\n\s+value: (.*)$/gm;
    for (const m of doc.matchAll(re)) env[m[1]] = m[2].replace(/^["']|["']$/g, "");
    return env;
}

function check(label, condition, detail) {
    if (!condition) problems.push(`${label}: ${detail}`);
}

// 2a. Unsplit — the default, and the shape everything else must not disturb.
const single = render();
if (!single.ok) {
    problems.push(`the default topology does not render:\n${single.out}`);
} else {
    check("unsplit", namesOf(single.out, "Deployment").length === 1,
        `expected one Deployment, got ${namesOf(single.out, "Deployment").join(", ")}`);
    const env = envOf(single.out, "corabase-corabase-api") ?? {};
    check("unsplit", !("CORABASE_ROLE" in env),
        "CORABASE_ROLE is set on the single-process deployment — the unsplit shape must be byte-identical to what compose runs");
}

// 2b. Split, all three units.
const split = render([
    "--set", "split=true",
    "--set", "functions.enabled=true",
    "--set", "worker.enabled=true"
]);
if (!split.ok) {
    problems.push(`the split topology does not render:\n${split.out}`);
} else {
    const deployments = namesOf(split.out, "Deployment");
    check("split", deployments.length === 3, `expected three Deployments, got ${deployments.join(", ")}`);

    const roles = Object.fromEntries(
        deployments.map(d => [d, envOf(split.out, d)?.CORABASE_ROLE])
    );
    check("split", roles["corabase-corabase-api"] === "api", `api unit has CORABASE_ROLE=${roles["corabase-corabase-api"]}`);
    check("split", roles["corabase-corabase-functions"] === "functions", `functions unit has CORABASE_ROLE=${roles["corabase-corabase-functions"]}`);
    check("split", roles["corabase-corabase-worker"] === "worker", `worker unit has CORABASE_ROLE=${roles["corabase-corabase-worker"]}`);

    // Exactly one owner of the schema. This is the refusal the runtime enforces
    // at boot, so a chart that renders two provisioners produces a crash loop on
    // one pod — recoverable, but only after someone reads the log.
    const provisioning = deployments.filter(d => (envOf(split.out, d)?.CORABASE_MIGRATE_ON_BOOT ?? "ensure") !== "none");
    check("split", provisioning.length === 0,
        `with the migration Job enabled no pod should provision, but ${provisioning.join(", ")} does`);
    check("split", namesOf(split.out, "Job").length === 1,
        "the migration Job is the schema owner in a split and it is not rendered");

    // The worker mounts no HTTP anyone routes to, so a Service for it would be
    // an object a routing mistake could successfully resolve to.
    check("split", !namesOf(split.out, "Service").includes("corabase-corabase-worker"),
        "the worker got a Service; it serves no HTTP surface at all");

    // Functions are reached through the ingress, one hop, not through the api's
    // proxy — two hops means one rate-limit bucket for every caller.
    check("split", /corabase-corabase-functions/.test(split.out.split(/^---$/m).find(d => /^kind:\s*Ingress/m.test(d)) ?? ""),
        "the ingress does not route anything to the functions Service");
    check("split", !("CORABASE_FUNCTIONS_UPSTREAM" in (envOf(split.out, "corabase-corabase-api") ?? {})),
        "the api forwards to the functions unit as well as the ingress routing there — that is two hops");

    // More than one HTTP process, so the rate limit must not be per-process.
    check("split", (envOf(split.out, "corabase-corabase-api") ?? {}).CORABASE_RATE_LIMIT_STORE === "sql",
        "a multi-process topology did not force the shared rate-limit store");
}

// 2b1. Split with a worker and no functions unit — `api` + `worker`.
const noFunctions = render([
    "--set", "split=true",
    "--set", "worker.enabled=true"
]);
if (!noFunctions.ok) {
    problems.push(`the api + worker topology does not render:\n${noFunctions.out}`);
} else {
    const api = envOf(noFunctions.out, "corabase-corabase-api") ?? {};
    // With no functions unit and no upstream, the api is the only process that
    // can serve /api/functions. CORABASE_ROLE=api mounts no functions at all, so
    // every call would 404 while every probe passes.
    check("api+worker", api.CORABASE_ROLE === "all",
        `the api is the only HTTP unit and has CORABASE_ROLE=${api.CORABASE_ROLE}, which serves no functions`);
    // A worker exists, so cron and the job queue move off the request path —
    // whether or not a functions unit exists beside them.
    check("api+worker", api.CORABASE_CRON_SCHEDULER === "false" && api.CORABASE_JOB_WORKERS === "false",
        "a worker exists but the api still runs cron and the job queue");
}
// And the three-unit split takes them off the api too.
if (split.ok) {
    const api = envOf(split.out, "corabase-corabase-api") ?? {};
    check("split", api.CORABASE_CRON_SCHEDULER === "false" && api.CORABASE_JOB_WORKERS === "false",
        "a worker exists but the api still runs cron and the job queue");
}
// Without a worker they stay on the api, which is what makes a two-unit split complete.
const apiAndFunctions = render(["--set", "split=true", "--set", "functions.enabled=true"]);
if (apiAndFunctions.ok) {
    const api = envOf(apiAndFunctions.out, "corabase-corabase-api") ?? {};
    check("api+functions", !("CORABASE_CRON_SCHEDULER" in api) && !("CORABASE_JOB_WORKERS" in api),
        "with no worker the api must keep cron and the job queue, or nothing runs them");
    check("api+functions", api.CORABASE_ROLE === "api", `api unit has CORABASE_ROLE=${api.CORABASE_ROLE}`);
}

// 2b2. A database only the operator's change process changes.
const external = render([
    "--set", "provision=false",
    "--set", "split=true",
    "--set", "functions.enabled=true",
    "--set", "worker.enabled=true"
]);
if (!external.ok) {
    problems.push(`provision=false does not render:\n${external.out}`);
} else {
    // Every unit, the api included: one that still provisions is the boot-time
    // DDL the setting exists to remove, and it would pass every probe.
    for (const deployment of namesOf(external.out, "Deployment")) {
        const env = envOf(external.out, deployment) ?? {};
        check("provision", env.CORABASE_PROVISION === "false",
            `${deployment} boots without CORABASE_PROVISION=false, so it still changes the database`);
        check("provision", env.CORABASE_MIGRATE_ON_BOOT === "none",
            `${deployment} has CORABASE_MIGRATE_ON_BOOT=${env.CORABASE_MIGRATE_ON_BOOT}; nothing in this release provisions`);
    }
    // The Job would be a provisioning run, which the runtime refuses beside
    // CORABASE_PROVISION=false — and the provisioning step is the operator's here.
    check("provision", namesOf(external.out, "Job").length === 0,
        "provision=false still renders the migration Job");
}

// 2c. Split with a static app — the independently released unit.
const withStatic = render([
    "--set", "split=true",
    "--set", "functions.enabled=true",
    "--set-json", 'staticApps=[{"name":"admin","path":"/admin","image":{"repository":"example/admin","tag":"1.4.0"}}]'
]);
if (!withStatic.ok) {
    problems.push(`the static-app topology does not render:\n${withStatic.out}`);
} else {
    check("static", namesOf(withStatic.out, "Deployment").includes("corabase-corabase-admin"),
        "the static app has no Deployment of its own");
    // The Service carries the same name and is rendered first, so narrow to the
    // Deployment or this reads a document with no container in it and reports
    // a missing image that is perfectly present.
    const doc = withStatic.out.split(/^---$/m).find(d =>
        /^kind:\s*Deployment\s*$/m.test(d) && /name:\s*corabase-corabase-admin\s*$/m.test(d)) ?? "";
    check("static", /image:\s*example\/admin:1\.4\.0/.test(doc),
        "the static app did not take its own image and tag — independent release is the whole point of the unit");
    // A static bundle needs no database and no JWT; the runtime short-circuits
    // before it reads either, so these pods should carry no credentials.
    check("static", !/secretKeyRef|envFrom/.test(doc),
        "the static app's pod carries the release Secret; it needs neither a database nor a JWT");
}

// 2d. A functions unit pinned to its own build — independent release.
const pinned = render([
    "--set", "split=true",
    "--set", "functions.enabled=true",
    "--set", "functions.image.tag=0.0.1-pinned"
]);
if (!pinned.ok) {
    problems.push(`the pinned-unit topology does not render:\n${pinned.out}`);
} else {
    const api = pinned.out.split(/^---$/m).find(d =>
        /^kind:\s*Deployment\s*$/m.test(d) && /name:\s*corabase-corabase-api\s*$/m.test(d)) ?? "";
    const fns = pinned.out.split(/^---$/m).find(d =>
        /^kind:\s*Deployment\s*$/m.test(d) && /name:\s*corabase-corabase-functions\s*$/m.test(d)) ?? "";

    check("pinned", /image:\s*\S+:0\.0\.1-pinned/.test(fns),
        "the functions unit did not take its pinned tag — per-unit release is the point of the values key");
    check("pinned", !/0\.0\.1-pinned/.test(api),
        "pinning the functions unit moved the api too, which is the opposite of independent release");
    // The repository is inherited when only a tag is pinned: one project, one
    // image, one unit held behind.
    check("pinned", /image:\s*example\/my-app:0\.0\.1-pinned/.test(fns),
        "a tag-only pin did not inherit the release-wide repository");
}

// 2e. The strict policy reaches every unit that could disagree.
const strict = render([
    "--set", "split=true",
    "--set", "functions.enabled=true",
    "--set", "worker.enabled=true",
    "--set", "sharedState.requireSchemaMatch=true"
]);
if (!strict.ok) {
    problems.push(`the strict-schema topology does not render:\n${strict.out}`);
} else {
    for (const unit of ["api", "functions", "worker"]) {
        check("strict", (envOf(strict.out, `corabase-corabase-${unit}`) ?? {}).CORABASE_REQUIRE_SCHEMA_MATCH === "true",
            `${unit} did not get CORABASE_REQUIRE_SCHEMA_MATCH — a unit that does not check is a unit that cannot refuse`);
    }
}

// ── 2e2. bundle.mode=url — the path that had never worked ────────────────────
/**
 * A documented topology that nothing exercised, and it was broken end to end.
 *
 * The runtime's fetch looked for a marker file no bundle has ever carried, so
 * every `mode: url` install rejected its own bundle as "not a Corabase bundle".
 * `helm lint` and a render cannot see that — but they can see the four things
 * the working version needs, which is what this checks.
 */
const urlMode = render([
    "--set", "bundle.mode=url",
    "--set", "bundle.url=https://control-plane.example/bundles/p1"
]);
if (!urlMode.ok) {
    problems.push(`the url-bundle topology does not render:\n${urlMode.out}`);
} else {
    const env = envOf(urlMode.out, "corabase-corabase-api") ?? {};
    check("bundle url", env.CORABASE_BUNDLE_URL === "https://control-plane.example/bundles/p1",
        "CORABASE_BUNDLE_URL is not set, so the runtime has no bundle to fetch");
    check("bundle url", !("CORABASE_BUNDLE" in env),
        "CORABASE_BUNDLE is set alongside a URL — it means \"already on disk\" and wins, " +
        "so the fetch would be skipped and the runtime would boot against an empty directory");
    check("bundle url", Boolean(env.CORABASE_BUNDLE_FETCH_DIR),
        "CORABASE_BUNDLE_FETCH_DIR is not set, so the bundle unpacks into the container's " +
        "writable layer instead of the volume sized for it");

    const doc = urlMode.out.split(/^---$/m).find(d =>
        /^kind:\s*Deployment\s*$/m.test(d) && /name:\s*corabase-corabase-api\s*$/m.test(d)) ?? "";
    const mount = doc.match(/- name: bundle-scratch\n\s+mountPath: "?([^"\n]+)"?/)?.[1];
    check("bundle url", mount === env.CORABASE_BUNDLE_FETCH_DIR,
        `the bundle volume is mounted at ${mount ?? "(nowhere)"} but the runtime is told to ` +
        `unpack into ${env.CORABASE_BUNDLE_FETCH_DIR} — the install would land on the ` +
        "container's writable layer and exhaust it");
    check("bundle url", /emptyDir: \{\}|emptyDir:\n\s+sizeLimit:/.test(doc),
        "the bundle volume renders `emptyDir:` with nothing under it, which parses as null " +
        "and is rejected by the API server");
    check("bundle url", /ephemeral-storage:/.test(doc),
        "no ephemeral-storage is reserved — Autopilot grants 1Gi by default and a real " +
        "dependency tree exhausts it mid-install, where npm neither errors nor is evicted");
}

// 2e3. mode=image must NOT carry any of that.
const imageMode = render([]);
if (imageMode.ok) {
    const env = envOf(imageMode.out, "corabase-corabase-api") ?? {};
    check("bundle image", !env.CORABASE_BUNDLE_URL && !env.CORABASE_BUNDLE_FETCH_DIR,
        "a baked-image bundle is being told to fetch one");
    check("bundle image", Boolean(env.CORABASE_BUNDLE),
        "CORABASE_BUNDLE is not set, so the runtime would look for a bundle in its working directory");
    check("bundle image", !/bundle-scratch/.test(imageMode.out),
        "a scratch volume is mounted for a bundle that is already in the image");
}

// ── 2e3b. an operator's Secret written before the rename still boots ─────────
/**
 * Until 0.39 the values and README told an `existingSecret` operator to put
 * REBASE_SERVICE_KEY, REBASE_ADMIN_EMAIL and REBASE_ADMIN_PASSWORD in their own
 * Secret. The 0.40 chart referenced only CORABASE_SERVICE_KEY, and required it,
 * so every pod of an upgraded release sat in CreateContainerConfigError
 * ("couldn't find key CORABASE_SERVICE_KEY") and the optional admin pair went
 * missing without a word. Both spellings are referenced now, both optional; the
 * image's entrypoint copies REBASE_* to CORABASE_* when the new one is unset.
 *
 * The chart-owned Secret is the other half: the chart writes CORABASE_* itself
 * and refuses to render without `config.serviceKey`, so its reference stays
 * required and no legacy spelling is added beside it.
 */
/** Every secretKeyRef in one manifest document, by env var name. */
function secretRefsOf(doc) {
    const refs = {};
    const re = /^\s+- name: ([A-Z_][A-Z0-9_]*)\n\s+valueFrom:\n\s+secretKeyRef:\n\s+name: (\S+)\n\s+key: (\S+)(\n\s+optional: true)?/gm;
    for (const m of doc.matchAll(re)) refs[m[1]] = { secret: m[2], key: m[3], optional: Boolean(m[4]) };
    return refs;
}
function docOf(yaml, kind, name) {
    return yaml.split(/^---$/m).find(d =>
        new RegExp(`^kind:\\s*${kind}\\s*$`, "m").test(d) && new RegExp(`name:\\s*${name}\\s*$`, "m").test(d)) ?? "";
}
const RENAMED_SECRET_KEYS = ["SERVICE_KEY", "ADMIN_EMAIL", "ADMIN_PASSWORD", "BUNDLE_TOKEN"];
const ownSecret = render(["--set", "existingSecret=ops-managed", "--set", "config.adminEmail=",
    "--set", "bundle.mode=url", "--set", "bundle.url=https://control-plane.example/bundles/p1",
    "--set", "bundle.token=from-the-secret"]);
if (!ownSecret.ok) {
    problems.push(`existingSecret does not render:\n${ownSecret.out}`);
} else {
    check("existingSecret", !/^kind:\s*Secret\s*$/m.test(ownSecret.out),
        "the chart renders a Secret of its own beside the operator's");
    for (const [kind, name] of [["Deployment", "corabase-corabase-api"], ["Job", "corabase-corabase-migrate"]]) {
        const doc = docOf(ownSecret.out, kind, name);
        if (!doc) { problems.push(`existingSecret: no ${kind} ${name} rendered`); continue; }
        const refs = secretRefsOf(doc);
        for (const suffix of RENAMED_SECRET_KEYS) {
            for (const env of [`CORABASE_${suffix}`, `REBASE_${suffix}`]) {
                const ref = refs[env];
                check("existingSecret", ref?.secret === "ops-managed" && ref?.key === env,
                    `${name} has no ${env} reference to key ${env} in the operator's Secret — a Secret ` +
                    "written for the chart before the rename must keep working after `helm upgrade`");
                check("existingSecret", ref?.optional === true,
                    `${name}'s ${env} reference is not optional, so a Secret carrying only the other ` +
                    "spelling leaves every pod in CreateContainerConfigError");
            }
        }
    }
}
if (single.ok) {
    const refs = secretRefsOf(docOf(single.out, "Deployment", "corabase-corabase-api"));
    check("chart Secret", refs.CORABASE_SERVICE_KEY && !refs.CORABASE_SERVICE_KEY.optional,
        "the chart writes CORABASE_SERVICE_KEY into its own Secret; its reference should stay required");
    const legacy = Object.keys(refs).filter(k => k.startsWith("REBASE_"));
    check("chart Secret", legacy.length === 0,
        `the chart-owned Secret never carries ${legacy.join(", ")}, so referencing it is noise`);
}

// ── 2e4. every unit that answers a request knows how far away the caller is ──
/**
 * `TRUSTED_PROXY_HOPS` was the one topology variable this gate did not assert,
 * and it was the one the chart never set on the api.
 *
 * Unset, the runtime reads 0, ignores X-Forwarded-For, and keys every rate limit
 * on the socket address it sees — which behind an ingress is the ingress. One
 * caller then exhausts the shared bucket for everyone, the auth limiters
 * included, and the only sign is a single warning line logged once. The
 * `functions` unit had always been given it, with a comment saying "same as the
 * api".
 */
for (const [label, rendered, units] of [
    ["unsplit", single, ["api"]],
    ["split", split, ["api", "functions"]],
]) {
    if (!rendered.ok) continue;
    for (const unit of units) {
        const env = envOf(rendered.out, `corabase-corabase-${unit}`) ?? {};
        check("proxy hops", env.TRUSTED_PROXY_HOPS === "1",
            `${label}/${unit} got TRUSTED_PROXY_HOPS=${env.TRUSTED_PROXY_HOPS ?? "(unset)"} behind the ` +
            "chart's own ingress. Unset or 0 means X-Forwarded-For is ignored and every caller " +
            "shares one rate-limit bucket, including the auth limiters.");
    }
}

// With no ingress of the chart's own there is nothing to trust, and saying so
// explicitly is what stops a copied values file from trusting a header nobody
// is stripping — which lets a caller forge its own address.
const noIngress = render(["--set", "ingress.enabled=false"]);
if (noIngress.ok) {
    const env = envOf(noIngress.out, "corabase-corabase-api") ?? {};
    check("proxy hops", env.TRUSTED_PROXY_HOPS === "0",
        `with ingress.enabled=false the api got TRUSTED_PROXY_HOPS=${env.TRUSTED_PROXY_HOPS ?? "(unset)"}; ` +
        "trusting a hop that no longer exists lets a client set its own X-Forwarded-For");
}

// ── 2f. parity with the runtime's pod contract ───────────────────────────────
/**
 * The chart cannot import TypeScript, so this is where it is held to the
 * contract the control plane gets by importing it.
 *
 * Only the parts that are statements about the *runtime* are compared. The
 * chart and the control plane legitimately differ on resources, scheduling,
 * where the environment comes from and what the container is called — those are
 * different jobs producing different manifests. What is compared here is what
 * a deployment cannot get wrong without producing a cluster that looks healthy.
 */
const contractSrc = fs.readFileSync(
    path.join(ROOT, "packages/server/src/deploy/pod-contract.ts"), "utf-8");

/** Read a `export const NAME = "value"` / `= 5` out of the contract, or out of `src`. */
function contractValue(name, src = contractSrc) {
    const m = src.match(new RegExp(`export const ${name}\\s*=\\s*([^;\n]+)`));
    return m ? m[1].trim().replace(/^["']|["']$/g, "") : undefined;
}

/** The probe → path map, read out of RUNTIME_PROBE_PATHS. */
function contractProbePaths() {
    const block = contractSrc.slice(contractSrc.indexOf("RUNTIME_PROBE_PATHS = {"));
    const body = block.slice(0, block.indexOf("}"));
    const out = {};
    for (const m of body.matchAll(/(\w+):\s*(RUNTIME_\w+)/g)) {
        out[m[1]] = contractValue(m[2]);
    }
    return out;
}

/** Probe → path as the chart actually renders it, for one Deployment. */
function probesOf(yaml, deploymentName) {
    const doc = yaml.split(/^---$/m).find(d =>
        /^kind:\s*Deployment\s*$/m.test(d) && new RegExp(`name:\\s*${deploymentName}\\s*$`, "m").test(d));
    if (!doc) return {};
    const out = {};
    for (const m of doc.matchAll(/(liveness|readiness|startup)Probe:\s*\n\s+httpGet:\s*\n\s+path:\s*(\S+)/g)) {
        out[m[1]] = m[2];
    }
    return out;
}

const CONTRACT_PROBES = contractProbePaths();
check("contract", Object.keys(CONTRACT_PROBES).length === 3,
    `could not read RUNTIME_PROBE_PATHS out of pod-contract.ts (got ${JSON.stringify(CONTRACT_PROBES)}) — ` +
    "this check is vacuous until it parses, so it fails rather than passing empty");

/**
 * Every Deployment the render produced, by name.
 *
 * Enumerated rather than listed: the drain check below was written against
 * three hardcoded unit names, and the static-app Deployment — added later, and
 * the one actually serving the page a person is looking at — was not among
 * them, so it shipped with no preStop hook at all. A workload added after this
 * is covered the day it is added.
 */
function deploymentNames(yaml) {
    return [...yaml.matchAll(/^kind:\s*Deployment\s*$[\s\S]*?^\s*name:\s*(\S+)\s*$/gm)]
        .map(m => m[1]);
}

/** Every rendered Deployment must drain before SIGTERM, whatever it serves. */
function checkDrain(label, rendered) {
    if (!rendered.ok) return;
    const drain = contractValue("RUNTIME_PRESTOP_DRAIN_SECONDS");
    for (const name of deploymentNames(rendered.out)) {
        const doc = rendered.out.split(/^---$/m).find(d =>
            /^kind:\s*Deployment\s*$/m.test(d) && new RegExp(`name:\\s*${name}\\s*$`, "m").test(d)) ?? "";
        check("contract", new RegExp(`preStop[\\s\\S]*?sleep ${drain}`).test(doc),
            `${label}/${name} has no preStop drain. Kubelet signals the pod and removes its ` +
            "endpoint concurrently, so without one the ingress keeps routing to a process that " +
            "has stopped accepting, and in-flight responses are truncated at exit.");
    }
}

if (single.ok) {
    const probes = probesOf(single.out, "corabase-corabase-api");
    for (const [probe, wanted] of Object.entries(CONTRACT_PROBES)) {
        check("contract", probes[probe] === wanted,
            `the ${probe} probe targets ${probes[probe] ?? "(none)"}, and pod-contract.ts says ${wanted}. ` +
            "Liveness and startup must not depend on the database: /health opens every configured " +
            "driver and answers 503, so a database blip on liveness is a restart loop and on startup " +
            "is a pod that never starts.");
    }

}

// Every topology, every workload in it — including the static apps, which are
// the reason this enumerates instead of listing.
checkDrain("unsplit", single);
checkDrain("split", split);
checkDrain("static", withStatic);

if (split.ok) {
    // Every unit, not just the api: a worker that restart-loops on a database
    // blip is the same bug in a process nobody is watching.
    for (const unit of ["api", "functions", "worker"]) {
        const probes = probesOf(split.out, `corabase-corabase-${unit}`);
        for (const [probe, wanted] of Object.entries(CONTRACT_PROBES)) {
            check("contract", probes[probe] === wanted,
                `${unit}'s ${probe} probe targets ${probes[probe] ?? "(none)"}, contract says ${wanted}`);
        }
    }
}

/**
 * The refusal list and the contract list must be the same set.
 *
 * A variable the runtime treats as topology but the chart does not refuse is
 * settable through `config.env`; one the chart refuses but the runtime no
 * longer reads is a refusal for nothing. Both directions are checked, because
 * only the first is dangerous and only the second is likely.
 */
const validateSrc = fs.readFileSync(
    path.join(CHART, "templates/_validate.tpl"), "utf-8");
const chartTopology = new Set(
    (validateSrc.match(/\$topologyEnv := list ([^\n]+)/)?.[1] ?? "")
        .match(/"([A-Z_][A-Z0-9_]*)"/g)?.map(q => q.replace(/"/g, "")) ?? []);
const contractTopology = new Set(
    (contractSrc.slice(contractSrc.indexOf("TOPOLOGY_ENV_VARS = ["))
        .split("]")[0].match(/"([A-Z_][A-Z0-9_]*)"/g) ?? []).map(q => q.replace(/"/g, "")));

check("contract", contractTopology.size > 0,
    "could not read TOPOLOGY_ENV_VARS out of pod-contract.ts");
const notRefused = [...contractTopology].filter(v => !chartTopology.has(v));
const refusedForNothing = [...chartTopology].filter(v => !contractTopology.has(v));
check("contract", notRefused.length === 0,
    `_validate.tpl does not refuse ${notRefused.join(", ")} in config.env, and pod-contract.ts calls ` +
    "it a topology variable — so an operator can set it and the chart will not stop them");
check("contract", refusedForNothing.length === 0,
    `_validate.tpl refuses ${refusedForNothing.join(", ")}, which pod-contract.ts no longer lists`);

// ── 2f2. the ingress lets through every body the runtime accepts ─────────────
/**
 * nginx answers a body over `proxy-body-size` with its own HTML 413, before
 * the runtime sees it. So the chart's ingress has to allow more than the
 * largest body the runtime accepts by default, or the runtime's JSON 413 is
 * never the one anyone gets.
 *
 * The largest is not the global limit. `POST /storage/upload` is exempt from
 * it and meets `DEFAULT_MAX_FILE_SIZE` instead. The default here was 12m, set
 * above the global 10 MB, and it stayed there when the upload route got its
 * own 50 MB limit. Uploads between 12 and 50 MB then failed at nginx on every
 * chart deployment, the admin panel's included.
 *
 * Both numbers are read from the source the runtime enforces them from, so
 * raising either one fails this until the chart follows.
 */
const storageTypesSrc = fs.readFileSync(
    path.join(ROOT, "packages/server/src/storage/types.ts"), "utf-8");

/** A size written as `N` or `N * N * …`, in bytes. Anything else is undefined. */
function bytesOf(expression) {
    if (!expression || !/^\d+(\s*\*\s*\d+)*$/.test(expression)) return undefined;
    return expression.split("*").reduce((product, factor) => product * Number(factor.trim()), 1);
}

/** An nginx size (`64m`, `1g`, `512k`, or plain bytes), in bytes. */
function nginxBytes(size) {
    const m = /^(\d+)([kmg]?)$/i.exec(String(size ?? "").trim());
    if (!m) return undefined;
    return Number(m[1]) * { "": 1, k: 1024, m: 1024 ** 2, g: 1024 ** 3 }[m[2].toLowerCase()];
}

const globalBodyLimit = bytesOf(contractValue("RUNTIME_DEFAULT_MAX_BODY_SIZE"));
const uploadBodyLimit = bytesOf(contractValue("DEFAULT_MAX_FILE_SIZE", storageTypesSrc));
check("ingress", globalBodyLimit !== undefined && uploadBodyLimit !== undefined,
    "could not read RUNTIME_DEFAULT_MAX_BODY_SIZE (pod-contract.ts) and DEFAULT_MAX_FILE_SIZE " +
    "(storage/types.ts) as byte counts — this check is vacuous until it parses, so it fails " +
    "rather than passing empty");

if (single.ok && globalBodyLimit !== undefined && uploadBodyLimit !== undefined) {
    const ingressDoc = single.out.split(/^---$/m).find(d => /^kind:\s*Ingress\s*$/m.test(d)) ?? "";
    const size = ingressDoc.match(/nginx\.ingress\.kubernetes\.io\/proxy-body-size:\s*"?([^"\n]*)"?/)?.[1];
    const allowed = nginxBytes(size);
    const largest = Math.max(globalBodyLimit, uploadBodyLimit);
    const mb = (bytes) => `${Math.round(bytes / 1024 / 1024)} MB`;
    check("ingress", allowed !== undefined && allowed > largest,
        `the ingress's proxy-body-size is ${size ?? "(not set)"}, which is not above the largest ` +
        `body the runtime accepts by default: ${mb(uploadBodyLimit)} on POST /storage/upload ` +
        `(DEFAULT_MAX_FILE_SIZE), beside ${mb(globalBodyLimit)} everywhere else ` +
        "(RUNTIME_DEFAULT_MAX_BODY_SIZE). nginx would refuse uploads the runtime accepts, with an " +
        "HTML page instead of the runtime's JSON 413. Raise ingress.maxBodySize in values.yaml. " +
        "0, nginx's \"no limit\", is refused as well: the chart keeps a cap on purpose.");
}

// ── 2g. the install command the documentation prints ─────────────────────────
//
// Everything above renders BASE, which is this script's own idea of a valid
// release. The command a reader actually runs is the one on the Kubernetes
// page, and the two had drifted: the page's headline `helm install` omitted
// `config.adminEmail` and `config.adminPassword`, so the very first command in
// the guide was refused by the chart it installs. Nothing could see that,
// because no gate read the page.
//
// So the flags are read out of the page rather than transcribed here. A
// documented command that stops rendering fails this, and so does a new
// refusal that the guide has not been updated for.
const K8S_DOC = path.join(ROOT, "website/src/content/docs/docs/deployment/kubernetes.md");

/** Split a shell command the way a shell would, respecting quotes. */
function shellTokens(text) {
    const tokens = [];
    let current = "";
    let quote = null;
    let started = false;
    for (const char of text) {
        if (quote) {
            if (char === quote) quote = null;
            else current += char;
            started = true;
        } else if (char === "'" || char === "\"") {
            quote = char;
            started = true;
        } else if (/\s/.test(char)) {
            if (started) { tokens.push(current); current = ""; started = false; }
        } else {
            current += char;
            started = true;
        }
    }
    if (started) tokens.push(current);
    return tokens;
}

/**
 * The `--set` flags from the page's headline install command.
 *
 * `$(openssl rand -hex N)` is stood in for rather than run: helm only needs a
 * value of the right length, and shelling out to reproduce a documented
 * substitution would test openssl.
 */
function documentedInstallSets() {
    const doc = fs.readFileSync(K8S_DOC, "utf8");
    const block = [...doc.matchAll(/```bash\n([\s\S]*?)```/g)]
        .map(m => m[1])
        .find(body => /helm install (?:corabase|rebase) oci:\/\//.test(body));
    if (!block) return undefined;
    const flattened = block
        .replace(/\\\r?\n\s*/g, " ")
        .replace(/\$\(openssl rand -hex (\d+)\)/g, (_m, n) => "0".repeat(Number(n) * 2));
    const tokens = shellTokens(flattened);
    const sets = [];
    for (let i = 0; i < tokens.length; i++) {
        if (tokens[i] === "--set" && tokens[i + 1]) sets.push("--set", tokens[++i]);
    }
    return sets;
}

const documented = documentedInstallSets();
check("docs", Array.isArray(documented) && documented.length > 0,
    `no \`helm install corabase oci://…\` block found in ${path.relative(ROOT, K8S_DOC)} — ` +
    "the guide's headline command is what this renders");

if (documented && documented.length > 0) {
    // Rendered on its own, NOT on top of BASE: the question is whether the
    // documented command is sufficient by itself, which is the question the
    // reader is asking.
    const fromDocs = helm(["template", "corabase", CHART, ...documented]);
    check("docs", fromDocs.ok,
        "the install command on the Kubernetes page does not render:\n" +
        `      ${fromDocs.out.trim().split("\n").slice(0, 3).join("\n      ")}\n` +
        `      Update ${path.relative(ROOT, K8S_DOC)} — a guide whose first command is refused ` +
        "is a guide nobody gets past.");
    if (fromDocs.ok) {
        check("docs", /CORABASE_ADMIN_EMAIL:/.test(fromDocs.out),
            "the documented command renders no CORABASE_ADMIN_EMAIL, so the release it installs " +
            "has an empty user table, self-registration off, and no way to sign in");
    }
}

// ── 2h. every unit boots as what the chart meant it to be ────────────────────
/**
 * The runtime decides what a unit is, not the chart. Every assertion above
 * reads a manifest, and a manifest that is right by every rule written here can
 * still be a process the runtime refuses: the migration Job ran as
 * `CORABASE_ROLE=worker` with `CORABASE_MIGRATE_ON_BOOT=ensure` from the day it was
 * written, `resolveRole` refuses exactly that pair, and so every default install
 * stopped at its pre-install hook. Nothing in this file could have said so.
 *
 * So each unit's env goes through the runtime's own boot-environment schema and
 * role rules (`chart-unit-roles.mts`), and the answer is held to the one thing
 * the chart promises about the schema: exactly one unit creates it — the Job
 * when it is rendered, otherwise the unit serving the api — and with
 * `provision: false`, none does.
 *
 * Units without a database (static apps) are left out: they never reach the
 * role or the schema.
 */
const ROLES_HELPER = path.join(ROOT, "tooling/scripts/chart-unit-roles.mts");

/** Every Deployment and Job that connects to the database, with its literal env. */
function databaseUnitsOf(yaml) {
    const units = [];
    for (const doc of yaml.split(/^---$/m)) {
        const kind = /^kind:\s*(Deployment|Job)\s*$/m.exec(doc)?.[1];
        if (!kind || !/- name: DATABASE_URL\b/.test(doc)) continue;
        const unit = /^metadata:\s*\n(?:\s+.*\n)*?\s+name:\s*(\S+)/m.exec(doc)?.[1];
        const env = {};
        for (const m of doc.matchAll(/^\s+- name: ([A-Z_][A-Z0-9_]*)\n\s+value: (.*)$/gm)) {
            env[m[1]] = m[2].replace(/^["']|["']$/g, "");
        }
        units.push({ unit, kind, env });
    }
    return units;
}

/** What the runtime makes of each unit, from `chart-unit-roles.mts`. */
function runtimeVerdicts(units) {
    try {
        const out = execFileSync(process.execPath, ["--import", "tsx", ROLES_HELPER], {
            cwd: ROOT,
            input: JSON.stringify(units.map(({ unit, env }) => ({ unit, env }))),
            encoding: "utf8",
            env: { ...process.env, TSX_TSCONFIG_PATH: path.join(ROOT, "tsconfig.typecheck.json") },
            stdio: ["pipe", "pipe", "pipe"]
        });
        return JSON.parse(out);
    } catch (err) {
        problems.push(`roles: could not ask the runtime about the rendered units:\n      ${String(err.stderr ?? err.message).trim().split("\n").slice(0, 4).join("\n      ")}`);
        return undefined;
    }
}

const schemaOwnershipCases = [
    { label: "default", args: [], owner: "job" },
    { label: "split", args: ["--set", "split=true", "--set", "functions.enabled=true", "--set", "worker.enabled=true"], owner: "job" },
    { label: "no migration Job", args: ["--set", "migrationJob.enabled=false"], owner: "api" },
    { label: "split, no migration Job", args: ["--set", "migrationJob.enabled=false", "--set", "split=true", "--set", "functions.enabled=true", "--set", "worker.enabled=true"], owner: "api" },
    { label: "provision=false", args: ["--set", "provision=false"], owner: "none" }
];
for (const { label, args, owner } of schemaOwnershipCases) {
    const rendered = render(args);
    if (!rendered.ok) {
        problems.push(`roles (${label}): does not render:\n${rendered.out}`);
        continue;
    }
    const units = databaseUnitsOf(rendered.out);
    const verdicts = runtimeVerdicts(units);
    if (!verdicts) break;
    for (const v of verdicts) {
        check(`roles (${label})`, !v.refused, `${v.unit} is a process the runtime refuses to start: ${v.refused}`);
    }
    const owners = verdicts.filter(v => v.provisionsCollections).map(v => v.unit);
    const jobs = units.filter(u => u.kind === "Job").map(u => u.unit);
    if (owner === "job") {
        check(`roles (${label})`, jobs.length === 1, `expected the migration Job to be rendered, got ${jobs.join(", ") || "none"}`);
        const job = verdicts.find(v => v.unit === jobs[0]);
        // A refused Job is reported above; what it would have done is moot.
        if (job && !job.refused) {
            check(`roles (${label})`, job.provisionOnly,
                `${jobs[0]} would boot and keep serving instead of provisioning and exiting (CORABASE_PROVISION_ONLY)`);
            check(`roles (${label})`, owners.length === 1 && owners[0] === jobs[0],
                `the Job must be the one unit that creates the collection schema; the runtime says ${owners.join(", ") || "no unit"} does`);
        }
    } else if (owner === "api") {
        check(`roles (${label})`, owners.length === 1 && /-api$/.test(owners[0]) && !verdicts.find(v => v.unit === owners[0])?.provisionOnly,
            `with no Job the serving api must be the one unit that creates the collection schema; the runtime says ${owners.join(", ") || "no unit"} does`);
    } else {
        check(`roles (${label})`, owners.length === 0 && jobs.length === 0,
            `nothing in this release may change the database, but ${[...owners, ...jobs].join(", ")} would`);
    }
}

// ── 3. every refusal is reachable ────────────────────────────────────────────

/**
 * The refusals, read out of the template.
 *
 * A `fail` message is matched by the literal text before its first format
 * specifier, which is the part `printf` leaves alone. Short prefixes are
 * ambiguous, so anything under 12 characters is reported rather than silently
 * matched loosely.
 */
function declaredRefusals() {
    const text = fs.readFileSync(path.join(CHART, "templates/_validate.tpl"), "utf8");
    const out = [];
    for (const m of text.matchAll(/fail\s*(?:\(printf\s*)?"((?:[^"\\]|\\.)*)"/g)) {
        const literal = m[1].replace(/\\"/g, '"');
        const stable = literal.split("%")[0].trim();
        out.push({ literal, stable });
    }
    return out;
}

/** Each case is a render that must fail. The union of their output must cover every refusal. */
const REFUSAL_CASES = [
    ["no database url", ["--set", "config.databaseUrl="]],
    ["no jwt secret", ["--set", "config.jwtSecret="]],
    ["no service key", ["--set", "config.serviceKey="]],
    ["bundle mode nonsense", ["--set", "bundle.mode=magnet"]],
    ["bundle url mode with no url", ["--set", "bundle.mode=url", "--set", "bundle.url="]],
    // url mode on a runtime that cannot fetch. The capability landed after
    // 0.16.0; the chart never had an init container to fetch a bundle either, so
    // this combination rendered happily and every pod exited with `No bundle
    // found at /bundle.` — while values.yaml, the README's mode table and the
    // `mode=image` refusal all pointed operators at it.
    ["url mode on a runtime that cannot fetch", [
        "--set", "bundle.mode=url", "--set", "bundle.url=https://example.com/b.tgz",
        "--set", "image.repository=corabase/server", "--set", "image.tag=0.16.0"
    ]],
    // An address the login route will not parse. `admin@localhost` was
    // quickstart.sh's default: it seeds without complaint and then 400s on every
    // sign-in, because `POST /auth/login` parses its body with
    // `z.string().email()` and that wants a dot in the domain. A release like
    // that installs cleanly, reports itself set up, and cannot be signed in to.
    ["admin email the login route would reject", [
        "--set", "config.adminEmail=admin@localhost",
        "--set", "config.adminPassword=a-perfectly-long-password"
    ]],
    ["stock image (pre-rename name) with mode=image", ["--set", "image.repository=rebasepro/server"]],
    // The same image under its post-rename Docker Hub name, which values.yaml defaults to.
    ["stock image with mode=image", ["--set", "image.repository=corabase/server"]],
    ["units enabled without a split", ["--set", "functions.enabled=true"]],
    ["only and exclude together", [
        "--set", "split=true", "--set", "functions.enabled=true",
        "--set-json", 'functions.only=["a"]', "--set-json", 'functions.exclude=["b"]'
    ]],
    ["memory rate limits across processes", [
        "--set", "split=true", "--set", "functions.enabled=true",
        "--set", "sharedState.rateLimitStore=memory"
    ]],
    ["rate limit store nonsense", ["--set", "sharedState.rateLimitStore=redis"]],
    ["migration mode the image refuses", ["--set", "migrationJob.mode=push"]],
    // The surface mounts or it does not, and the runtime decides that silently:
    // without an origin it logs and declines, leaving a release that is healthy
    // on every probe and has no /mcp.
    ["mcp enabled with no public url", ["--set", "mcp.enabled=true"]],
    ["migration mode nonsense", ["--set", "migrationJob.mode=sync"]],
    // A release with sign-up closed and no seeded admin is a release nobody can
    // sign in to, which is a values mistake worth catching at `helm install`
    // rather than at the sign-in form.
    ["no admin and no self-registration", ["--set", "config.adminEmail="]],
    ["an admin password too short to be created", ["--set", "config.adminPassword=short"]],
    ["topology variable in config.env", ["--set", "config.env.CORABASE_ROLE=worker"]],
    // Every pod a Deployment runs would provision, exit 0 and be restarted.
    ["provision-only in config.env", ["--set-string", "config.env.CORABASE_PROVISION_ONLY=true"]],
    // The pre-rename spelling: the runtime copies REBASE_X to CORABASE_X when
    // the new name is unset, so unsplit it takes effect exactly as the new one.
    ["topology variable in config.env under its REBASE_ name", ["--set", "config.env.REBASE_ROLE=worker"]],
    ["provision-only in config.env under its REBASE_ name", ["--set-string", "config.env.REBASE_PROVISION_ONLY=true"]],
    ["static app with no name", ["--set-json", 'staticApps=[{"path":"/x","image":{"repository":"e/x"}}]']],
    ["static app with no path", ["--set-json", 'staticApps=[{"name":"x","image":{"repository":"e/x"}}]']],
    ["static app path without a slash", ["--set-json", 'staticApps=[{"name":"x","path":"x","image":{"repository":"e/x"}}]']],
    ["two static apps on one path", ["--set-json",
        'staticApps=[{"name":"a","path":"/x","image":{"repository":"e/a"}},{"name":"b","path":"/x","image":{"repository":"e/b"}}]']],
    ["two static apps with one name", ["--set-json",
        'staticApps=[{"name":"a","path":"/x","image":{"repository":"e/a"}},{"name":"a","path":"/y","image":{"repository":"e/a"}}]']],
    ["static app with no image", ["--set-json", 'staticApps=[{"name":"x","path":"/x"}]']],
    ["static app inside the api prefix", ["--set-json", 'staticApps=[{"name":"x","path":"/api/x","image":{"repository":"e/x"}}]']],
    ["ingress with no host", ["--set", "ingress.host="]],
    ["migration mode nonsense", ["--set", "migrationJob.mode=obliterate"]],
    ["a unit pinned without a split", ["--set", "functions.image.tag=0.0.1"]],
    ["a unit bundle URL with a baked-in bundle", [
        "--set", "split=true", "--set", "functions.enabled=true",
        "--set", "functions.bundleUrl=https://example.com/b.tgz"
    ]]
];

let refusalOutput = "";
for (const [label, extra] of REFUSAL_CASES) {
    const result = render(extra);
    if (result.ok) {
        problems.push(`${YELLOW}${label}${NC} rendered successfully — it should have been refused`);
        continue;
    }
    refusalOutput += `\n${result.out}`;
}

for (const { literal, stable } of declaredRefusals()) {
    if (stable.length < 12) {
        problems.push(
            `a refusal in _validate.tpl starts with a format specifier ("${literal.slice(0, 40)}…"), ` +
            "so this check cannot match it. Put some literal text first."
        );
        continue;
    }
    if (!refusalOutput.includes(stable)) {
        problems.push(
            `no case in REFUSAL_CASES triggers: ${YELLOW}"${stable.slice(0, 70)}…"${NC}\n` +
            "      A refusal nothing reaches is a refusal that can stop refusing without anyone noticing.\n" +
            `      Add a case to ${DIM}tooling/scripts/check-chart.mjs${NC}.`
        );
    }
}

// ── Report ───────────────────────────────────────────────────────────────────
const refusalCount = declaredRefusals().length;
console.log(`\n${DIM}Linted the chart, rendered 5 topologies, and reached ${refusalCount} refusal(s) ` +
    `from ${REFUSAL_CASES.length} case(s).${NC}`);

if (problems.length > 0) {
    console.error(`\n${RED}✗ ${problems.length} problem(s):${NC}\n`);
    for (const p of problems) console.error(`  ${RED}•${NC} ${p}\n`);
    process.exit(1);
}

console.log(`${GREEN}✓ the chart renders every topology it documents, and every refusal is reachable.${NC}\n`);
