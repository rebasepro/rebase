/**
 * Loading, validating and synthesizing `corabase.json`.
 *
 * The manifest declares *topology*: which runtime major a project targets and
 * which apps this repository contributes. It is deliberately small — tables,
 * security rules, hooks and functions stay in TypeScript under `backend/`,
 * where a type system can check them.
 *
 * Two properties matter more than the file format itself:
 *
 * - **A missing manifest is never an error.** Every project that exists today
 *   predates this file. One is synthesized from the conventions the template
 *   already follows, so nothing breaks and nobody is forced to migrate.
 * - **Validation reports every problem at once**, with the path to each. A
 *   config file that surfaces its mistakes one run at a time is a bad config
 *   file.
 */
import fs from "fs";
import path from "path";
import {
    findStorageSuffixCollision,
    LEGACY_LAYOUT_REMEDY,
    parseAppAddress,
    parseFrameAncestor,
    reservedPrefixFor,
    RUNTIME_CONTRACT_VERSION,
    validateStaticRedirect,
    validateStaticRoute,
    type AppAddress,
    type ManagedCompatibility,
    type CorabaseAppConfig,
    type CorabaseBackendAppConfig,
    type CorabaseProjectManifest,
    type CorabaseStaticAppConfig,
    type CorabaseStaticRedirect,
    type CorabaseStaticRoute
} from "@corabase/types";
import { MANIFEST_FILENAME, manifestFileIn } from "./utils/project";
import { detectPackageManager, getPMCommands } from "./utils/package-manager";

/**
 * Runtime range written into new manifests: `^1`, the contract Corabase's line
 * starts at (`RUNTIME_CONTRACT_VERSION`), and what every shipped manifest says
 * (the init template, the headless overlay, the reference app) — so a
 * synthesized manifest and a scaffolded one never disagree.
 */
export const CURRENT_RUNTIME_RANGE = `^${RUNTIME_CONTRACT_VERSION}`;

/**
 * Conventional locations, matching what `cora init` scaffolds. This one is
 * the directory whose `index.ts` exports the tables (`corabase.json` key `tables`).
 */
export const DEFAULT_TABLES_DIR = "backend/schema";
export const DEFAULT_FUNCTIONS_DIR = "backend/functions";
export const DEFAULT_CRONS_DIR = "backend/crons";
/** The generated Drizzle module (`corabase.json` key `schema`) — not the tables directory. */
export const DEFAULT_SCHEMA_FILE = "backend/src/schema.generated.ts";

/**
 * Backend modules at fixed places — not `corabase.json` keys. Each held one
 * export of the old config package: `resources.ts` its `database()` /
 * `bucket()` / `topic()` declarations, `storage.ts` its `storageAuthorize`,
 * `hooks.ts` its global `callbacks` (now `hooks`), and `generated/` what
 * `cora generate-sdk --register` writes.
 */
export const RESOURCES_FILE = "backend/resources.ts";
export const STORAGE_FILE = "backend/storage.ts";
export const HOOKS_FILE = "backend/hooks.ts";
export const GENERATED_DIR = "backend/generated";

/**
 * Where the tables directory's entry module may be, in the order looked for:
 * TypeScript in a source tree, JavaScript in a built bundle.
 */
export const TABLES_INDEX_FILES = ["index.ts", "index.mts", "index.js", "index.mjs"] as const;

/**
 * The config package of the layout before `backend/schema`.
 *
 * @deprecated — read only by the commands not yet moved onto the tables
 * directory (`cora build`, `cora resources`, `cora status`, `cora
 * eject`, dev's runtime environment), so they keep building what they built
 * until their own migration; deleted with the last of them. Nothing new reads
 * it: a `corabase.json` naming `config` is refused.
 */
export const LEGACY_CONFIG_DIR = "config";

export interface ManifestValidationIssue {
    /** Dotted path to the offending value, e.g. `apps.web.output`. */
    path: string;
    message: string;
}

export interface LoadedManifest {
    manifest: CorabaseProjectManifest;
    /** Where it came from — a real file, or inferred from the directory layout. */
    source: "file" | "synthesized";
    /** Absolute path to `corabase.json`, when one exists. */
    filePath?: string;
}

export class ManifestError extends Error {
    constructor(message: string, readonly issues: ManifestValidationIssue[] = []) {
        super(message);
        this.name = "ManifestError";
    }
}

const APP_TYPES = ["backend", "static"] as const;

/**
 * App types that used to exist, and what replaced each one.
 *
 * Kept so a manifest written against the old vocabulary fails with the fix in
 * hand rather than with `must be one of: backend, static`, which tells a reader
 * what is wrong but not what to write instead.
 */
const REMOVED_APP_TYPES: Record<string, string> = {
    admin:
        "the admin panel is an ordinary static app now — declare it as " +
        '{ "type": "static", "root": "frontend", "output": "frontend/dist", "path": "/admin" }',
    custom:
        "who owns the server is a property of the backend now — declare " +
        '{ "type": "backend", "runtime": "custom" } instead of a separate app',
    mobile:
        "mobile apps are no longer declared in the manifest — nothing consumed this type. " +
        "Remove the entry"
};

/**
 * Backend fields of the `config/collections` layout, and what replaced each.
 *
 * Refused rather than warned about as unknown, the way the retired `mode` is:
 * a `"config": "shared"` that merely warned would leave the project's tables
 * undeclared — the runtime would introspect the database and serve whatever
 * it found there, which looks like a working deploy. The message names the
 * codemod that moves the project (see `LEGACY_LAYOUT_REMEDY`).
 */
const REMOVED_BACKEND_FIELDS: Record<string, string> = {
    config: 'tables are declared in backend/schema (or the directory "tables" names), ' +
        "resources in backend/resources.ts, storageAuthorize in backend/storage.ts and " +
        "global hooks in backend/hooks.ts — there is no config package any more",
    usersCollection: "the auth table is the one declared with defineAuthTable in backend/schema"
};

/** Reserved because they name things in URLs and CLI output. */
const RESERVED_APP_NAMES = new Set(["api", "health", "metrics", "livez", "_corabase", "_rebase"]);

/**
 * Validate a URL path an app is served at: a static app's `path`, or the path
 * part of it when `path` is a URL, and `cms`.
 *
 * Normalizes to "no trailing slash, except for the root" so that mounting and
 * the `CORABASE_APP_BASE` build variable have one shape to reason about.
 *
 * `origin` is `https://<host>` when the path came out of a URL, and is only
 * used to phrase the fix in the form the author wrote: telling someone who
 * wrote `"https://admin.example.com/cms/"` to write `"/cms"` would be telling
 * them to drop the hostname.
 */
function checkAppPath(
    value: unknown,
    fieldPath: string,
    issues: ManifestValidationIssue[],
    origin = ""
): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string" || !value.startsWith("/")) {
        issues.push({
            path: fieldPath,
            message: 'must be an absolute path like "/admin"'
        });
        return undefined;
    }
    // Before the `..` and empty-segment rules, which it would otherwise trip
    // with a message about paths. `//admin.example.com` is a URL with the
    // scheme left off, and mounting it as a path is not what was meant.
    if (!origin && value.startsWith("//")) {
        issues.push({
            path: fieldPath,
            message: `looks like a URL without its scheme — write "https:${value}" to give this app its own hostname`
        });
        return undefined;
    }
    if (value.includes("..") || value.includes("//")) {
        issues.push({
            path: fieldPath,
            message: origin
                ? `must have a plain path after the hostname, with no ".." and no empty segment — like "${origin}/admin"`
                : 'must be an absolute path like "/admin", with no ".." and no empty segment'
        });
        return undefined;
    }
    if (value !== "/" && value.endsWith("/")) {
        issues.push({
            path: fieldPath,
            message: `must not end with a slash — write "${origin}${value.slice(0, -1)}", not "${origin}${value}"`
        });
        return undefined;
    }
    // Mounting is longest-path-first, so an app at `/api` outranks the API and
    // every request to it is answered with that app's index.html — a 200 of HTML
    // where the caller wanted JSON, from a deployment that looks healthy. A
    // hostname does not change that: the backend's routes are registered before
    // any app's, on every hostname the project answers on.
    const reserved = reservedPrefixFor(value);
    if (reserved) {
        issues.push({
            path: fieldPath,
            message: `cannot be "${reserved}" or nest under it — the backend serves that path` +
                (origin ? " on every hostname, this one included" : "") +
                ", and an app mounted there would answer the API's requests with its own index.html"
        });
        return undefined;
    }
    return value;
}

/**
 * Validate a static app's `path`, which is either a path or an https URL that
 * also gives the app a hostname of its own.
 *
 * The split is {@link parseAppAddress}, shared with the control plane and the
 * runtime so that all three read one value the same way. What it leaves to the
 * caller — the path rules — are {@link checkAppPath}'s, applied to the path
 * part of either form.
 */
function checkAppAddress(
    value: unknown,
    fieldPath: string,
    issues: ManifestValidationIssue[]
): AppAddress | undefined {
    if (value === undefined) return undefined;
    if (typeof value !== "string") {
        issues.push({
            path: fieldPath,
            message: 'must be an absolute path like "/admin", or a URL like "https://admin.example.com"'
        });
        return undefined;
    }
    const parsed = parseAppAddress(value);
    if (!parsed.ok) {
        issues.push({ path: fieldPath, message: parsed.reason });
        return undefined;
    }
    const { host } = parsed.address;
    const appPath = checkAppPath(parsed.address.path, fieldPath, issues, host ? `https://${host}` : "");
    if (appPath === undefined) return undefined;
    return host ? { host, path: appPath } : { path: appPath };
}

/**
 * Where a validated static app answers: its hostname, if its `path` names one,
 * and the path under it.
 *
 * The manifest keeps `path` as it was written, URL and all, because it is also
 * what `writeManifest` puts back: storing the split pieces instead would have
 * `cora eject` rewrite `"https://admin.example.com"` to `"/"` and drop the
 * hostname from a file the developer never asked it to touch. Everything that
 * mounts, builds or prints an app reads it through here instead, so there is
 * one reading of the field.
 *
 * Throws on a value `validateManifest` would have refused. Every caller holds a
 * manifest that came through it, so reaching the throw means one did not — and
 * guessing an address for it would build or mount the app somewhere it was
 * never declared.
 */
export function staticAppAddress(name: string, app: { path?: string }): AppAddress {
    if (app.path === undefined) return { path: "/" };
    const parsed = parseAppAddress(app.path);
    if (!parsed.ok) {
        throw new ManifestError(`apps.${name}.path ${parsed.reason}`, [{ path: `apps.${name}.path`, message: parsed.reason }]);
    }
    return parsed.address;
}

/**
 * An address as a developer would type it: the path alone for an app on every
 * hostname, the https URL for one on its own. The root of a hostname prints as
 * the bare origin — `https://admin.example.com`, which is how it is declared.
 */
export function formatAppAddress(address: AppAddress): string {
    if (!address.host) return address.path;
    return `https://${address.host}${address.path === "/" ? "" : address.path}`;
}

/**
 * The order static apps are mounted in, and the order a bundle lists them.
 *
 * Longest path first, so an app at `/` is registered after the apps beneath it
 * and its catch-all cannot claim their URLs. At an equal path, the app bound to
 * a hostname goes first: on that hostname it is the one that answers, and the
 * app on every hostname answers the rest. That is the runtime's matching rule,
 * restated as a sort so a bundle reads in the order it is served.
 */
export function compareMountOrder(a: AppAddress, b: AppAddress): number {
    if (a.path.length !== b.path.length) return b.path.length - a.path.length;
    return (a.host ? 0 : 1) - (b.host ? 0 : 1);
}

/**
 * Is `candidate` the path `parent`, or something beneath it?
 *
 * Segment-aware for the same reason `isForbiddenStaticPath` is: a plain
 * `startsWith` reads `/admin` as living under `/adm`.
 */
function isUnderPath(candidate: string, parent: string): boolean {
    if (parent === "/") return true;
    return candidate === parent || candidate.startsWith(`${parent}/`);
}

/**
 * Validate where an app says it mounts the Corabase CMS.
 *
 * The same shape as {@link checkAppPath} — it is a URL path and ends up in the
 * same places — plus one rule of its own: it has to be inside the app declaring
 * it. The app's SPA fallback is what answers that URL, so a `cms` outside its
 * `path` names an address this app will never serve. That is a link the console
 * would then offer to a 404, which is worse than the missing link it replaces.
 *
 * Always a path, even on an app whose `path` is a URL. The app's address
 * already says which hostname it answers on, and a second hostname here could
 * only disagree with it; `cms` says where on that hostname the CMS is.
 */
function checkCmsPath(
    value: unknown,
    app: AppAddress,
    fieldPath: string,
    issues: ManifestValidationIssue[]
): string | undefined {
    if (value === undefined) return undefined;
    if (typeof value === "string" && (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith("//"))) {
        const parsed = parseAppAddress(value.startsWith("//") ? `https:${value}` : value);
        issues.push({
            path: fieldPath,
            message: "must be a path, not a URL — the CMS is a route of this app, which is served where its " +
                "`path` says" + (parsed.ok ? `. Write "${parsed.address.path}"` : "")
        });
        return undefined;
    }
    const cms = checkAppPath(value, fieldPath, issues);
    if (cms === undefined) return undefined;
    if (!isUnderPath(cms, app.path)) {
        issues.push({
            path: fieldPath,
            message: `must be inside this app's path — it is at "${formatAppAddress(app)}", so it cannot serve "${cms}". ` +
                "The CMS is a route of this app, not a separate deployment; if it really lives elsewhere, " +
                "declare that app and put `cms` on it instead"
        });
        return undefined;
    }
    return cms;
}

/**
 * Validate a static app's `routes`: the paths a custom function answers
 * instead of the app's build.
 *
 * Each route is held to `validateStaticRoute`, the rule the runtime applies to
 * the bundle as well. Two routes at one path are refused here, where the
 * manifest is the only place both are visible: the runtime would serve the
 * first and the second would look declared and never answer.
 */
function checkRoutes(
    value: unknown,
    app: AppAddress,
    fieldPath: string,
    issues: ManifestValidationIssue[]
): CorabaseStaticRoute[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) {
        issues.push({
            path: fieldPath,
            message: 'must be a list like [{ "path": "/sitemap.xml", "function": "sitemap" }]'
        });
        return undefined;
    }
    const routes: CorabaseStaticRoute[] = [];
    const byPath = new Map<string, number>();
    value.forEach((entry: unknown, index) => {
        const result = validateStaticRoute(entry, app.path);
        if (!result.ok) {
            issues.push({
                path: `${fieldPath}[${index}]${result.field ? `.${result.field}` : ""}`,
                message: result.reason
            });
            return;
        }
        const unknownKeys = isRecord(entry)
            ? Object.keys(entry).filter(key => key !== "path" && key !== "function")
            : [];
        for (const key of unknownKeys) {
            console.warn(`⚠ corabase.json: ${fieldPath}[${index}].${key} is not a field of a route — it is ignored.`);
        }
        const earlier = byPath.get(result.route.path);
        if (earlier !== undefined) {
            issues.push({
                path: `${fieldPath}[${index}].path`,
                message: `"${result.route.path}" is already routed by ${fieldPath}[${earlier}] — one path has one function`
            });
            return;
        }
        byPath.set(result.route.path, index);
        routes.push(result.route);
    });
    return routes;
}

/**
 * Validate a static app's `frameAncestors`: the origins, besides its own, that
 * may put it in an iframe.
 *
 * Each value goes into a `Content-Security-Policy` header, so each is held to
 * `parseFrameAncestor`'s exact-origin rule — the same one the runtime applies
 * before it writes the header.
 */
function checkFrameAncestors(
    value: unknown,
    fieldPath: string,
    issues: ManifestValidationIssue[]
): string[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) {
        issues.push({ path: fieldPath, message: 'must be a list of origins like ["https://admin.example.com"]' });
        return undefined;
    }
    const origins: string[] = [];
    value.forEach((entry: unknown, index) => {
        const result = parseFrameAncestor(entry);
        if (!result.ok) {
            issues.push({ path: `${fieldPath}[${index}]`, message: result.reason });
            return;
        }
        origins.push(result.origin);
    });
    return origins;
}

/**
 * Validate a static app's `redirects`: the requests it answers with a
 * redirect before its files.
 *
 * Each is held to `validateStaticRedirect`, the rule the runtime applies to
 * the bundle as well. Two redirects matching the same requests are refused
 * here, where both are visible: the first match answers, so the second would
 * look declared and never fire.
 */
function checkRedirects(
    value: unknown,
    app: AppAddress,
    fieldPath: string,
    issues: ManifestValidationIssue[]
): CorabaseStaticRedirect[] | undefined {
    if (value === undefined) return undefined;
    if (!Array.isArray(value)) {
        issues.push({
            path: fieldPath,
            message: 'must be a list like [{ "from": "/old", "to": "/new" }]'
        });
        return undefined;
    }
    const redirects: CorabaseStaticRedirect[] = [];
    const byMatch = new Map<string, number>();
    value.forEach((entry: unknown, index) => {
        const result = validateStaticRedirect(entry, app);
        if (!result.ok) {
            issues.push({
                path: `${fieldPath}[${index}]${result.field ? `.${result.field}` : ""}`,
                message: result.reason
            });
            return;
        }
        const unknownKeys = isRecord(entry)
            ? Object.keys(entry).filter(key => !REDIRECT_FIELDS.has(key))
            : [];
        for (const key of unknownKeys) {
            const hint = key === "source" || key === "destination"
                ? ` — write "${key === "source" ? "from" : "to"}"`
                : key === "permanent" ? ' — write "status": 308 (or 307 for a temporary one)'
                : key === "has" ? ' — write a host condition as "host" and a query one as "query"'
                : key === "missing" ? ' — write a missing host as "notHost"' : "";
            console.warn(`⚠ corabase.json: ${fieldPath}[${index}].${key} is not a field of a redirect — it is ignored${hint}.`);
        }
        const { from, host, notHost, query } = result.redirect;
        const key = JSON.stringify([from, host ?? "", notHost ?? "", Object.entries(query ?? {}).sort()]);
        const earlier = byMatch.get(key);
        if (earlier !== undefined) {
            issues.push({
                path: `${fieldPath}[${index}].from`,
                message: `matches the same requests as ${fieldPath}[${earlier}], which answers first — this one would never fire`
            });
            return;
        }
        byMatch.set(key, index);
        redirects.push(result.redirect);
    });
    return redirects;
}

/** The fields a redirect has. Anything else is a typo, or Vercel's spelling. */
const REDIRECT_FIELDS = new Set(["from", "to", "status", "host", "notHost", "query"]);

/** The leading literal segments of a redirect's `from`: what every match is under. */
function redirectPrefix(from: string): string {
    const literals: string[] = [];
    for (const segment of from.split("/").slice(1)) {
        if (segment.startsWith(":")) break;
        literals.push(segment);
    }
    return `/${literals.join("/")}`;
}

/**
 * Report routes another app answers instead.
 *
 * A route belongs to the app that answers its path, and that is not always
 * the app declaring it: an app at `/` cannot route `/docs/feed.xml` when
 * another app sits at `/docs`, because `/docs` wins every request under it.
 * Judged by the runtime's rule — candidates on the declaring app's hostname,
 * longest path first, a hostname before none at an equal path — and only
 * where the other app wins on every hostname the route could apply to. A
 * host-less app's route under an app on one hostname still answers on all
 * the others, so that is not refused.
 */
function checkRouteOwnership(
    apps: Record<string, CorabaseAppConfig>,
    issues: ManifestValidationIssue[]
): void {
    const statics = Object.entries(apps)
        .filter((entry): entry is [string, CorabaseStaticAppConfig] => entry[1].type === "static")
        .map(([name, app]) => ({ name, app, address: staticAppAddress(name, app) }));

    for (const { name, app, address } of statics) {
        const ownerOf = (prefix: string) => statics
            .filter(other => (address.host
                ? other.address.host === undefined || other.address.host === address.host
                : other.address.host === undefined)
                && isUnderPath(prefix, other.address.path))
            .sort((a, b) => compareMountOrder(a.address, b.address))[0];
        app.routes?.forEach((route, index) => {
            const owner = ownerOf(route.path.endsWith("/*") ? route.path.slice(0, -2) || "/" : route.path);
            if (owner && owner.name !== name) {
                issues.push({
                    path: `apps.${name}.routes[${index}].path`,
                    message: `"${route.path}" is answered by "${owner.name}", at "${formatAppAddress(owner.address)}" — ` +
                        "declare the route on that app instead"
                });
            }
        });
        // The same rule for a redirect, judged by the literal part of its
        // `from`: everything it matches is under that, and another app nested
        // there answers every request it would.
        app.redirects?.forEach((redirect, index) => {
            const owner = ownerOf(redirectPrefix(redirect.from));
            if (owner && owner.name !== name) {
                issues.push({
                    path: `apps.${name}.redirects[${index}].from`,
                    message: `"${redirect.from}" is answered by "${owner.name}", at "${formatAppAddress(owner.address)}" — ` +
                        "declare the redirect on that app instead"
                });
            }
        });
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reject paths that escape the repository.
 *
 * A manifest is committed and reviewed, so this is not a security boundary so
 * much as a guard against `../../` typos that would otherwise have `cora build`
 * writing outside the project.
 *
 * `mayEscape` is for `context`, and only for `context`. Every other path here
 * names something Corabase *reads* — tables, functions, the generated
 * schema, the built assets to serve — and those have to be inside the project
 * or the bundle cannot carry them. A Docker build context is the one field that
 * names something Corabase never opens: it is handed to `docker build`, and in
 * any workspace repository the thing it has to name is the workspace root,
 * above the app. That is not exotic. It is what pnpm, turbo and nx layouts all
 * look like, and it is what this repository's own reference project needs — its
 * Dockerfile's first instruction copies `pnpm-lock.yaml`, which does not exist
 * beside `corabase.json` and never will.
 *
 * Refusing it did not prevent the escape; it only stopped anyone declaring it.
 * `app/corabase.json` built from the monorepo root the whole time — via
 * `infra/cloudbuild.yaml`, which says `-f app/backend/Dockerfile .` — while the
 * manifest said the context was `app/` and `cora build` printed a command
 * that dies on its first `COPY`.
 */
function checkRelativePath(
    value: unknown,
    fieldPath: string,
    issues: ManifestValidationIssue[],
    { required, mayEscape = false }: { required: boolean; mayEscape?: boolean }
): string | undefined {
    if (value === undefined) {
        if (required) issues.push({ path: fieldPath,
message: "is required" });
        return undefined;
    }
    if (typeof value !== "string" || value.trim() === "") {
        issues.push({ path: fieldPath,
message: "must be a non-empty string" });
        return undefined;
    }
    if (path.isAbsolute(value)) {
        issues.push({ path: fieldPath,
message: "must be a relative path, not absolute" });
        return undefined;
    }
    const normalized = path.normalize(value);
    if (!mayEscape && (normalized === ".." || normalized.startsWith(`..${path.sep}`))) {
        issues.push({ path: fieldPath,
message: "must stay inside the project directory" });
        return undefined;
    }
    return value;
}

/** Fields each app type understands. Anything else is a typo or a newer CLI. */
const KNOWN_APP_FIELDS: Record<string, readonly string[]> = {
    backend: ["type", "runtime", "tables", "functions", "crons", "schema",
        "registerDatabase", "dockerfile", "context", "port"],
    static: ["type", "root", "build", "output", "path", "spa", "cms", "routes", "frameAncestors", "redirects", "cleanUrls"]
};

/**
 * Fields people reach for to give a static app a hostname, which is spelled as
 * a URL in `path` instead. Named so the warning says that, rather than "your
 * CLI may be older than this manifest" — which is false here and sends the
 * reader to upgrade a CLI that already does what they wanted.
 */
const HOSTNAME_FIELDS = new Set(["host", "hostname", "domain"]);

/**
 * Report a field this CLI does not recognise.
 *
 * A warning rather than an error, and the distinction matters in both
 * directions. `"pathh": "/admin"` is a typo that would otherwise be silently
 * dropped — the app builds for `/`, mounts at `/`, and the only symptom is that
 * it is not where you put it. But an unknown field is also what an *older* CLI
 * sees when it opens a manifest written for a newer one, and refusing to build
 * over a field that is simply from the future would make every manifest addition
 * a breaking change.
 *
 * So: name it, suggest the near-miss, and carry on.
 */
function warnUnknownFields(name: string, raw: Record<string, unknown>, type: string): void {
    const known = KNOWN_APP_FIELDS[type];
    if (!known) return;

    for (const field of Object.keys(raw)) {
        if (known.includes(field)) continue;
        // Refused by name in `validateApp`; "not a field this CLI knows" beside
        // that refusal would contradict it.
        if (type === "backend" && (field === "mode" || field in REMOVED_BACKEND_FIELDS)) continue;
        if (type === "static" && HOSTNAME_FIELDS.has(field)) {
            const value = raw[field];
            const host = typeof value === "string" && value.trim() !== ""
                ? value.trim().replace(/^[a-z]+:\/\//i, "").replace(/\/+$/, "")
                : "admin.example.com";
            const under = typeof raw.path === "string" && raw.path.startsWith("/") && raw.path !== "/" ? raw.path : "";
            console.warn(
                `⚠ corabase.json: apps.${name}.${field} is not a field — it is ignored. To serve this app on its ` +
                `own hostname, write its path as a URL: "path": "https://${host}${under}"`
            );
            continue;
        }
        const suggestion = known.find(candidate => isNearMiss(candidate, field));
        console.warn(
            `⚠ corabase.json: apps.${name}.${field} is not a field this CLI knows.` +
            (suggestion ? ` Did you mean "${suggestion}"?` : " It is ignored — your CLI may be older than this manifest.")
        );
    }
}

/**
 * One edit apart, ignoring case: enough for a typo, tight enough to stay quiet.
 *
 * The same rule as `isNearMiss` in `@corabase/utils`, which the collection
 * validator uses for unknown `admin` keys. It is a copy rather than an import
 * because the CLI does not depend on `@corabase/utils`, and adding the
 * dependency is a lockfile change; collapsing the two is worth doing the next
 * time this package's dependencies are touched.
 */
function isNearMiss(a: string, b: string): boolean {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    if (x === y) return true;
    if (Math.abs(x.length - y.length) > 1) return false;

    const [shorter, longer] = x.length <= y.length ? [x, y] : [y, x];
    let i = 0;
    let j = 0;
    let edits = 0;
    while (i < shorter.length && j < longer.length) {
        if (shorter[i] === longer[j]) { i++; j++; continue; }
        if (++edits > 1) return false;
        if (shorter.length === longer.length) i++;
        j++;
    }
    return edits + (longer.length - j) + (shorter.length - i) <= 1;
}

function validateApp(
    name: string,
    raw: unknown,
    issues: ManifestValidationIssue[]
): CorabaseAppConfig | undefined {
    const base = `apps.${name}`;

    if (!isRecord(raw)) {
        issues.push({ path: base,
message: "must be an object" });
        return undefined;
    }

    const type = raw.type;
    if (typeof type === "string" && REMOVED_APP_TYPES[type]) {
        issues.push({ path: `${base}.type`,
message: `"${type}" is no longer an app type — ${REMOVED_APP_TYPES[type]}` });
        return undefined;
    }
    if (typeof type !== "string" || !(APP_TYPES as readonly string[]).includes(type)) {
        issues.push({
            path: `${base}.type`,
            message: `must be one of: ${APP_TYPES.join(", ")}`
        });
        return undefined;
    }

    warnUnknownFields(name, raw, type);

    switch (type) {
        case "backend": {
            checkRelativePath(raw.tables, `${base}.tables`, issues, { required: false });
            checkRelativePath(raw.functions, `${base}.functions`, issues, { required: false });
            checkRelativePath(raw.crons, `${base}.crons`, issues, { required: false });
            checkRelativePath(raw.schema, `${base}.schema`, issues, { required: false });

            if (raw.mode !== undefined) {
                issues.push({
                    path: `${base}.mode`,
                    message:
                        "is no longer a field — tables come from backend/schema when its index.ts " +
                        "exists, and are introspected from the database when it does not"
                });
            }
            for (const [field, why] of Object.entries(REMOVED_BACKEND_FIELDS)) {
                if (raw[field] === undefined) continue;
                issues.push({ path: `${base}.${field}`, message: `is gone — ${why}; ${LEGACY_LAYOUT_REMEDY}` });
            }

            const custom = raw.runtime === "custom";
            if (raw.runtime !== "managed" && !custom) {
                issues.push({
                    path: `${base}.runtime`,
                    message: 'is required, and must be "managed" or "custom"'
                });
            }

            // The image fields describe an image this repository builds. Under a
            // managed backend there is no such image, so accepting them silently
            // would be accepting a Dockerfile that never gets built.
            for (const field of ["dockerfile", "context", "port"] as const) {
                if (raw[field] !== undefined && !custom) {
                    issues.push({
                        path: `${base}.${field}`,
                        message: 'only applies to a custom runtime — set "runtime": "custom" to build your own image'
                    });
                }
            }
            checkRelativePath(raw.dockerfile, `${base}.dockerfile`, issues, { required: false });
            // `dockerfile` stays project-relative even when the context is
            // above the project: it names a file in THIS repository, and moving
            // the context should not rewrite it. `cora build` re-expresses it
            // against the context when it prints the command.
            checkRelativePath(raw.context, `${base}.context`, issues, { required: false, mayEscape: true });
            if (raw.port !== undefined && (typeof raw.port !== "number" || !Number.isInteger(raw.port))) {
                issues.push({ path: `${base}.port`,
message: "must be an integer" });
            }
            if (raw.registerDatabase !== undefined && typeof raw.registerDatabase !== "boolean") {
                issues.push({ path: `${base}.registerDatabase`,
message: "must be a boolean" });
            }
            // Constructed, not asserted. Everything above pushes an issue for a
            // field it does not like and then leaves the field alone, so
            // double-casting `raw` to `CorabaseAppConfig` handed the caller the *whole
            // parsed object* under a type describing only these fields — an
            // unknown key that `warnUnknownFields` merely warned about travelled
            // on as if it were part of the config, and a field that failed its
            // check above travelled on with the type saying it had passed.
            // Naming them is also what keeps this list and the interface in step:
            // a field added to `CorabaseBackendAppConfig` and not validated here
            // now fails to compile instead of silently arriving unchecked.
            return {
                type: "backend",
                runtime: custom ? "custom" : "managed",
                tables: raw.tables as string | undefined,
                functions: raw.functions as string | undefined,
                crons: raw.crons as string | undefined,
                schema: raw.schema as string | undefined,
                registerDatabase: raw.registerDatabase as boolean | undefined,
                dockerfile: raw.dockerfile as string | undefined,
                context: raw.context as string | undefined,
                port: raw.port as number | undefined
            };
        }
        case "static": {
            checkRelativePath(raw.root, `${base}.root`, issues, { required: true });
            checkRelativePath(raw.output, `${base}.output`, issues, { required: true });
            if (raw.build !== undefined && typeof raw.build !== "string") {
                issues.push({ path: `${base}.build`,
message: "must be a string command" });
            }
            if (raw.spa !== undefined && typeof raw.spa !== "boolean") {
                issues.push({ path: `${base}.spa`,
message: "must be a boolean" });
            }
            const address = checkAppAddress(raw.path, `${base}.path`, issues);
            checkCmsPath(raw.cms, address ?? { path: "/" }, `${base}.cms`, issues);
            const routes = checkRoutes(raw.routes, address ?? { path: "/" }, `${base}.routes`, issues);
            const frameAncestors = checkFrameAncestors(raw.frameAncestors, `${base}.frameAncestors`, issues);
            const redirects = checkRedirects(raw.redirects, address ?? { path: "/" }, `${base}.redirects`, issues);
            if (raw.cleanUrls !== undefined && typeof raw.cleanUrls !== "boolean") {
                issues.push({ path: `${base}.cleanUrls`, message: "must be a boolean" });
            }
            // See the backend branch: constructed for the same reasons. `path`
            // is kept as written — see `staticAppAddress` for why the split
            // pieces are not what the manifest stores. `routes`,
            // `frameAncestors`, `redirects` and `cleanUrls` only when declared,
            // so a manifest without them is written back without them.
            return {
                type: "static",
                root: raw.root as string,
                build: raw.build as string | undefined,
                output: raw.output as string,
                path: address ? raw.path as string : undefined,
                spa: raw.spa as boolean | undefined,
                cms: raw.cms as string | undefined,
                ...(routes !== undefined ? { routes } : {}),
                ...(frameAncestors !== undefined ? { frameAncestors } : {}),
                ...(redirects !== undefined ? { redirects } : {}),
                ...(typeof raw.cleanUrls === "boolean" ? { cleanUrls: raw.cleanUrls } : {})
            };
        }
        default:
            return undefined;
    }
}

/**
 * Validate a parsed manifest, collecting every problem.
 */
export function validateManifest(raw: unknown): {
    manifest?: CorabaseProjectManifest;
    issues: ManifestValidationIssue[];
} {
    const issues: ManifestValidationIssue[] = [];

    if (!isRecord(raw)) {
        return { issues: [{ path: "",
message: `${MANIFEST_FILENAME} must contain a JSON object` }] };
    }

    // `rebase` is this key before the rename to Corabase (2026-11-30).
    const runtimeRange = typeof raw.corabase === "string" ? raw.corabase : raw.rebase;
    if (typeof runtimeRange !== "string" || runtimeRange.trim() === "") {
        // `runtime` used to be this key. It now means who owns the backend
        // process, so a manifest still using it at the top level is naming the
        // wrong thing rather than merely missing a field.
        const message = typeof raw.runtime === "string"
            ? `is required, e.g. "${CURRENT_RUNTIME_RANGE}" — this is the top-level "runtime" key renamed, ` +
              'because "runtime" now means "managed" or "custom" on the backend app'
            : `is required, e.g. "${CURRENT_RUNTIME_RANGE}"`;
        issues.push({ path: "corabase",
message });
    }

    if (!isRecord(raw.apps)) {
        issues.push({ path: "apps",
message: "is required and must be an object" });
        return { issues };
    }

    const apps: Record<string, CorabaseAppConfig> = {};
    let backendCount = 0;

    for (const [name, value] of Object.entries(raw.apps)) {
        if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) {
            issues.push({
                path: `apps.${name}`,
                message: "name must be lowercase alphanumeric with dashes (it appears in URLs)"
            });
            continue;
        }
        if (RESERVED_APP_NAMES.has(name)) {
            issues.push({ path: `apps.${name}`,
message: "name is reserved" });
            continue;
        }

        const app = validateApp(name, value, issues);
        if (!app) continue;
        if (app.type === "backend") backendCount++;
        apps[name] = app;
    }

    // One backend per *project*. A repository declaring two would have two sets
    // of tables claiming the same database and the same API surface.
    if (backendCount > 1) {
        issues.push({
            path: "apps",
            message: "a project may declare at most one backend app"
        });
    }

    // Two apps at one address is not a preference conflict — the first one
    // mounted swallows the other's URLs, and the loser looks like it deployed
    // fine. The address is the hostname and the path together: an app at "/" on
    // admin.example.com and one at "/" everywhere else are two different
    // addresses, and that pair is the point of giving an app a hostname. An app
    // with no hostname is its own value here, not a wildcard that collides with
    // every hostname — at an equal path the one naming the hostname wins there.
    const byAddress = new Map<string, string>();
    for (const [name, app] of Object.entries(apps)) {
        if (app.type !== "static") continue;
        const address = staticAppAddress(name, app);
        const key = `${address.host ?? ""} ${address.path}`;
        const owner = byAddress.get(key);
        if (owner) {
            issues.push({
                path: `apps.${name}.path`,
                message: `two apps cannot serve the same path — "${owner}" is already at "${formatAppAddress(address)}"`
            });
            continue;
        }
        byAddress.set(key, name);
    }

    checkRouteOwnership(apps, issues);

    // One CMS per project. Not a taste ruling: everything downstream — the
    // console's button, `cora apps list`, the app row that records it — talks
    // about "the project's CMS", and two of them would make every one of those
    // pick arbitrarily. A repository that genuinely wants a second admin surface
    // has two apps and can say so by name.
    const withCms = Object.entries(apps).filter(
        ([, app]) => app.type === "static" && typeof app.cms === "string"
    );
    if (withCms.length > 1) {
        for (const [name] of withCms.slice(1)) {
            issues.push({
                path: `apps.${name}.cms`,
                message: `a project has one CMS — "${withCms[0][0]}" already declares one`
            });
        }
    }

    refuseStorageBlock(raw.storage, issues);

    // Carried rather than dropped. This key is the only repository-wide privacy
    // control the CLI honours, and a key that does not survive a parse does not
    // survive a rewrite either: `writeManifest` builds its output from what this
    // returned, so `cora eject` deleted a committed `"telemetry": false` and
    // every developer who had ever opted in silently resumed sending events.
    //
    // Only a boolean is a value here — `true` is ignored elsewhere, loudly, but
    // it is still valid. A string `"false"` is the mistake that would leave
    // sharing on while looking like it was off, so it is named rather than
    // quietly discarded.
    let telemetry: boolean | undefined;
    if (raw.telemetry !== undefined) {
        if (typeof raw.telemetry === "boolean") {
            telemetry = raw.telemetry;
        } else {
            issues.push({
                path: "telemetry",
                message: "must be a boolean — only `false` does anything, and it opts this repository out of usage sharing"
            });
        }
    }

    if (issues.length > 0) return { issues };

    return {
        manifest: {
            $schema: typeof raw.$schema === "string" ? raw.$schema : undefined,
            corabase: runtimeRange as string,
            apps,
            ...(telemetry !== undefined ? { telemetry } : {})
        },
        issues
    };
}

/**
 * Refuse a hand-written `storage` block.
 *
 * Buckets are declared in `backend/resources.ts` now — `bucket("media")` — and the graph
 * is generated from those declarations into `corabase.resources.json`. Two homes
 * for one concept is what this replaced, and the reason it had to go is that
 * the runtime *merged* them: a bucket declared in both had one engine kept and
 * the other silently discarded.
 *
 * Refused rather than ignored. A key that still parses and no longer does
 * anything is the same failure wearing a nicer hat — the author sees valid
 * JSON, the platform sees a bucket, and the runtime has neither.
 */
function refuseStorageBlock(raw: unknown, issues: ManifestValidationIssue[]): undefined {
    if (raw === undefined) return undefined;
    issues.push({
        path: "storage",
        message:
            "is no longer read. Declare each bucket in backend/resources.ts — " +
            'bucket("media", { engine: "s3" }) — then run `cora resources --write`, ' +
            "which generates corabase.resources.json. Refused rather than ignored: this " +
            "block used to be merged with the code's declarations and silently win."
    });
    return undefined;
}

/** A path to the backend's entrypoint, source or build: `src/index.ts`, `backend/dist/index.js`. */
const ENTRYPOINT_REFERENCE = /(?:^|[\s"'=/.])(?:backend\/)?(?:src|dist)\/index(?:\.[cm]?[jt]s)?(?![\w-])/;

/** `Dockerfile`, `Dockerfile.package`, `prod.Dockerfile`, … */
const isDockerfileName = (name: string): boolean => /^Dockerfile(?:[.-].+)?$/i.test(name) || /\.Dockerfile$/i.test(name);

/** `docker-compose.yml`, `compose.prod.yaml`, … */
const isComposeFileName = (name: string): boolean => /^(?:docker-)?compose(?:[.-].+)?\.ya?ml$/i.test(name);

/**
 * What in the repository runs `backend/src/index.ts` — the file that shows it
 * is a self-hosted app's server — or `undefined` when nothing visibly does.
 *
 * - a manifest declaring a backend with `"runtime": "custom"` (read when
 *   `cora apps init --force` infers one again beside it);
 * - any Dockerfile at the root or in `backend/`, whatever it is called
 *   (`Dockerfile.package`): it builds an image of this repository;
 * - a compose file that builds an image (`build:`) or names the entrypoint —
 *   one that only runs Postgres does not count;
 * - a `package.json` script, at the root or in `backend/`, that names the
 *   entrypoint (`node dist/index.js`, `tsx watch src/index.ts`).
 */
export function entrypointRunner(projectRoot: string): string | undefined {
    const manifest = manifestFileIn(projectRoot);
    if (manifest && declaresCustomBackend(manifest)) return path.relative(projectRoot, manifest);

    for (const dir of [".", "backend"]) {
        let names: string[];
        try {
            names = fs.readdirSync(path.join(projectRoot, dir));
        } catch {
            continue;
        }
        for (const name of names.sort()) {
            const relative = path.posix.join(dir, name);
            if (isDockerfileName(name)) return relative;
            if (isComposeFileName(name)) {
                const text = readText(path.join(projectRoot, dir, name));
                if (text !== undefined && (/^\s*build\s*:/m.test(text) || ENTRYPOINT_REFERENCE.test(text))) return relative;
            }
        }
        const scripts = packageScripts(path.join(projectRoot, dir, "package.json"));
        const runner = Object.entries(scripts).find(([, command]) => ENTRYPOINT_REFERENCE.test(command));
        if (runner) return `${path.posix.join(dir, "package.json")} (scripts.${runner[0]})`;
    }
    return undefined;
}

function readText(file: string): string | undefined {
    try {
        return fs.readFileSync(file, "utf8");
    } catch {
        return undefined;
    }
}

function parseJsonObject(file: string): Record<string, unknown> | undefined {
    const text = readText(file);
    if (text === undefined) return undefined;
    try {
        const parsed: unknown = JSON.parse(text);
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? Object.fromEntries(Object.entries(parsed)) : undefined;
    } catch {
        return undefined;
    }
}

function packageScripts(file: string): Record<string, string> {
    const scripts = parseJsonObject(file)?.scripts;
    if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) return {};
    return Object.fromEntries(Object.entries(scripts).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
}

function declaresCustomBackend(file: string): boolean {
    const apps = parseJsonObject(file)?.apps;
    if (typeof apps !== "object" || apps === null || Array.isArray(apps)) return false;
    return Object.values(apps).some((app) =>
        typeof app === "object" && app !== null && "type" in app && app.type === "backend" && "runtime" in app && app.runtime === "custom"
    );
}

/**
 * Infer a manifest from a directory that does not have one.
 *
 * This mirrors what the template scaffolds, which is what makes adopting the
 * manifest a no-op for existing projects: the synthesized result is what they
 * would have written by hand. A field is written only when it says something
 * its default does not, as the scaffold's own `corabase.json` does — `spa`,
 * `functions` and `crons` restate their defaults, so they are left out.
 *
 * The static app's build command is the project's package manager, spelled the
 * way `cora init` spells it, so a pnpm project is never built with npm.
 *
 * The static app is named `web`, where the scaffold says `admin`. The name is an
 * app's identity on a deployed project: Corabase Cloud registered `web` for every
 * project that deployed without a manifest, and its next deploy has to name the
 * same app. Nor can an inference know where an app mounts the CMS (`cms`), which
 * is a client-side route. `cora apps init --force` therefore keeps the name,
 * `path` and `cms` a manifest already declares for the app it infers again.
 *
 * The backend's `runtime` is inferred from whether the repository declares a
 * **Dockerfile** — the thing that actually builds an image — and from nothing
 * else. It used to be inferred from the presence of `backend/src/index.ts`,
 * which every scaffolded project had whether or not it wanted its own server, so
 * projects predating the manifest silently landed on the custom runtime and paid
 * for it.
 */
export function synthesizeManifest(projectRoot: string): CorabaseProjectManifest {
    const exists = (relative: string): boolean => fs.existsSync(path.join(projectRoot, relative));
    const apps: Record<string, CorabaseAppConfig> = {};

    const hasBackend = exists("backend");
    const dockerfile = ["Dockerfile", "backend/Dockerfile"].find(exists);

    if (hasBackend) {
        const backend: CorabaseBackendAppConfig = dockerfile
            ? { type: "backend",
runtime: "custom",
dockerfile,
context: "." }
            : { type: "backend",
runtime: "managed" };
        apps.backend = backend;

        // Say it out loud. On Corabase Cloud's managed runtime the file looks
        // exactly like the server and is never loaded, which used to be
        // discovered only after a deploy answered 404 on every route defined
        // in it. Said only when nothing in the repository runs it: a
        // self-hosted app's entrypoint is its server, whatever Cloud would do.
        if (!dockerfile && exists("backend/src/index.ts") && !entrypointRunner(projectRoot)) {
            console.warn(
                "⚠ backend/src/index.ts looks like a server, but nothing here runs it: no\n" +
                "    corabase.json declares a custom runtime, and no Dockerfile, compose file or\n" +
                "    package.json script starts it. A managed deploy never loads it. If it is your\n" +
                "    server, run `cora eject` (it writes an entrypoint of its own and refuses to\n" +
                "    replace this one without --force), or declare the backend `\"runtime\": \"custom\"`\n" +
                "    in corabase.json. If you self-host it some other way, ignore this."
            );
        }
    }

    if (exists("frontend")) {
        apps.web = {
            type: "static",
            root: "frontend",
            build: getPMCommands(detectPackageManager(projectRoot)).runWorkspace("frontend", "build").join(" "),
            output: "frontend/dist",
            path: "/"
        };
    }

    return { corabase: CURRENT_RUNTIME_RANGE,
apps };
}

/** The project's manifest: the one that exists (`corabase.json` first), else where a new one goes. */
export function manifestPath(projectRoot: string): string {
    return manifestFileIn(projectRoot) ?? path.join(projectRoot, MANIFEST_FILENAME);
}

export function manifestExists(projectRoot: string): boolean {
    return fs.existsSync(manifestPath(projectRoot));
}

/**
 * Read the manifest, falling back to a synthesized one.
 *
 * A malformed manifest throws — unlike a missing one. Silently ignoring a file
 * the developer wrote, and building something else instead, is the worst
 * available behaviour.
 */
export function loadManifest(projectRoot: string): LoadedManifest {
    const filePath = manifestPath(projectRoot);

    if (!fs.existsSync(filePath)) {
        return { manifest: synthesizeManifest(projectRoot),
source: "synthesized" };
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (err) {
        throw new ManifestError(
            `${MANIFEST_FILENAME} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`
        );
    }

    const { manifest, issues } = validateManifest(parsed);
    if (!manifest) {
        throw new ManifestError(`${MANIFEST_FILENAME} is invalid`, issues);
    }

    return { manifest,
source: "file",
filePath };
}

/** The keys `writeManifest` knows how to write. Everything else is carried through. */
// `rebase` is modelled so it is not carried: it is `corabase` from before the rename.
const MODELLED_MANIFEST_KEYS = ["$schema", "corabase", "rebase", "apps", "storage", "telemetry"];

/**
 * What is on disk right now, or `{}` — this is a *rewrite*, so the file that is
 * about to be replaced is the only record of the keys the caller did not model.
 * Unparseable is treated as absent: `loadManifest` refuses malformed JSON long
 * before anything gets here, and a writer is not the place to fail on it.
 */
function readManifestObject(filePath: string): Record<string, unknown> {
    try {
        const parsed: unknown = JSON.parse(fs.readFileSync(filePath, "utf8"));
        return isRecord(parsed) ? parsed : {};
    } catch {
        return {};
    }
}

/**
 * Each app as the caller wrote it, plus the fields the file has on that app
 * that this CLI does not model.
 *
 * Apps are validated by construction (`validateApp` names every field it
 * returns), so a manifest loaded and written back had lost every app field
 * this CLI does not know: a typo it had only warned about (`"pathh"`), or a
 * field from a newer CLI or the cloud running ahead — the case
 * `warnUnknownFields` exists not to break. `cora generate-sdk --register`
 * said "Remembered in corabase.json" and deleted them.
 *
 * Only unmodelled fields, only onto an app of the same name and type: a
 * modelled field the caller left out was removed on purpose, and an app the
 * caller dropped or retyped is not this one any more.
 */
function carryUnmodelledAppFields(
    apps: CorabaseProjectManifest["apps"],
    existingApps: unknown
): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    for (const [name, app] of Object.entries(apps)) {
        const raw = isRecord(existingApps) ? existingApps[name] : undefined;
        const known = KNOWN_APP_FIELDS[app.type];
        if (!isRecord(raw) || raw.type !== app.type || !known) {
            result[name] = app;
            continue;
        }
        const carried: Record<string, unknown> = {};
        for (const [field, value] of Object.entries(raw)) {
            if (!known.includes(field)) carried[field] = value;
        }
        result[name] = { ...app, ...carried };
    }
    return result;
}

/**
 * Write a manifest, with a trailing newline so it plays well with other tools.
 *
 * **Every key on disk survives.** This used to emit exactly `$schema`, `rebase`
 * and `apps`, so a rewrite deleted the rest of the file — and two commands with
 * no visible relationship to either key rewrite it: `cora eject` and
 * `cora apps init --force`. A repository that had committed
 * `"telemetry": false` lost its opt-out, and a multi-bucket project lost its
 * whole `storage` block, in a commit whose stated change was `runtime: custom`.
 *
 * So: the caller's manifest wins for what it models, the file supplies the rest.
 * `storage` and `telemetry` fall back to the file because the callers that
 * synthesize a manifest (`apps init --force`) cannot know them — they are
 * authored, not inferred — and unknown top-level keys are copied verbatim
 * rather than listed, since a hand-listed set loses the next key too.
 */
export function writeManifest(projectRoot: string, manifest: CorabaseProjectManifest): string {
    const filePath = manifestPath(projectRoot);
    const existing = readManifestObject(filePath);

    const carried: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(existing)) {
        if (!MODELLED_MANIFEST_KEYS.includes(key)) carried[key] = value;
    }

    const schema = manifest.$schema
        ?? (typeof existing.$schema === "string" ? existing.$schema : undefined)
        ?? "https://corabase.dev/schemas/corabase.json";
    const telemetry = manifest.telemetry ?? (typeof existing.telemetry === "boolean" ? existing.telemetry : undefined);

    const ordered = {
        $schema: schema,
        corabase: manifest.corabase,
        apps: carryUnmodelledAppFields(manifest.apps, existing.apps),
        ...(telemetry !== undefined ? { telemetry } : {}),
        ...carried
    };
    fs.writeFileSync(filePath, `${JSON.stringify(ordered, null, 4)}\n`, "utf8");
    return filePath;
}

// ─────────────────────────────────────────────────────────────────────────────
// Queries
// ─────────────────────────────────────────────────────────────────────────────

/** Find the single backend app, if this repository declares one. */
export function findBackendApp(
    manifest: CorabaseProjectManifest
): { name: string; app: CorabaseBackendAppConfig } | undefined {
    for (const [name, app] of Object.entries(manifest.apps)) {
        if (app.type === "backend") return { name,
app: app as CorabaseBackendAppConfig };
    }
    return undefined;
}

/**
 * Where this project mounts the Corabase CMS, if it says.
 *
 * The CMS is a component inside a developer's own app, so its address is a
 * client-side route: no build artifact, no running server and no control plane
 * can observe it. {@link CorabaseStaticAppConfig.cms} is the only place that fact
 * is ever written down, and this is the one reader of it — so that "the
 * project's CMS" means the same thing to `cora dev`, `cora apps list`, the
 * bundle it builds and the console that shows it.
 *
 * Returns the *serving* app alongside the path, because a caller with a base URL
 * needs to know which app answers there — and because the path alone cannot say
 * whether the CMS is the whole of an app or one route of it.
 *
 * `path` is always a path. `host` is the serving app's hostname, when its `path`
 * gives it one: the CMS is then at `https://<host><path>` and nowhere else, and
 * a caller holding a local or project base URL must not put the path on that.
 */
export function cmsMountOf(
    manifest: CorabaseProjectManifest
): { appName: string; app: CorabaseStaticAppConfig; path: string; host?: string } | undefined {
    for (const [name, app] of Object.entries(manifest.apps)) {
        if (app.type !== "static" || typeof app.cms !== "string") continue;
        const { host } = staticAppAddress(name, app);
        return { appName: name, app: app as CorabaseStaticAppConfig, path: app.cms, ...(host ? { host } : {}) };
    }
    return undefined;
}

/**
 * The app a deploy targets: the one named, or the obvious one.
 *
 * A repository declares apps; a project owns them. So "which app" is a question
 * a multi-repo setup asks routinely and a single-app repository should never
 * have to answer — hence the fallbacks, in the order that makes each of them
 * unambiguous:
 *
 * - A name, when one is given. Wrong names fail loudly, listing what is there;
 *   guessing past a typo would deploy the wrong app to a live project.
 * - The backend, when this repository declares one. It is the app whose deploy
 *   people mean when they do not say, and it is what every existing invocation
 *   already did.
 * - The only app, when there is exactly one. This is what makes a static-only
 *   repository — an admin panel, a marketing site — deploy with no argument.
 * - Otherwise a refusal that lists the choices. A repository with two static
 *   apps and no backend has no obvious default, and picking one would publish
 *   somebody's admin panel at their marketing domain.
 */
export function selectDeployApp(
    manifest: CorabaseProjectManifest,
    requested?: string
): { name: string; app: CorabaseAppConfig } {
    const entries = Object.entries(manifest.apps).map(([name, app]) => ({ name,
app }));

    if (requested) {
        const match = entries.find(entry => entry.name === requested);
        if (!match) {
            const known = entries.map(e => e.name).join(", ") || "none";
            throw new ManifestError(
                `This repository declares no app named "${requested}". It declares: ${known}.`
            );
        }
        return match;
    }

    const backend = findBackendApp(manifest);
    if (backend) return { name: backend.name,
app: backend.app };

    if (entries.length === 1) return entries[0];

    if (entries.length === 0) {
        throw new ManifestError(
            `${MANIFEST_FILENAME} declares no apps, so there is nothing to deploy.`
        );
    }

    throw new ManifestError(
        "This repository declares several apps and no backend, so there is no obvious one to deploy. " +
        `Name one: ${entries.map(e => e.name).join(", ")}.`
    );
}

/** Apps that produce build output, in the order they should be built. */
export function buildableApps(
    manifest: CorabaseProjectManifest
): { name: string; app: CorabaseAppConfig }[] {
    // Backend first: a static app's build may consume an SDK generated from the
    // backend's tables, so building it second is the order that works.
    const entries = Object.entries(manifest.apps).map(([name, app]) => ({ name,
app }));
    const rank = (app: CorabaseAppConfig): number => (app.type === "backend" ? 0 : 1);
    return entries.sort((a, b) => rank(a.app) - rank(b.app));
}

/**
 * Decide whether a project can run on the managed runtime, and say why not.
 *
 * "Not eligible" is never a dead end — it selects the custom-runtime path, which
 * still deploys. The reasons exist so the answer is actionable rather than a
 * verdict.
 */
export function assessManagedCompatibility(
    manifest: CorabaseProjectManifest
): ManagedCompatibility {
    const backend = findBackendApp(manifest);

    if (!backend) {
        return {
            eligible: false,
            reasons: [
                "No backend app is declared in this repository. Only the repository that " +
                "declares the backend selects the runtime."
            ]
        };
    }

    // Declared, not deduced. A project on the custom runtime is there because
    // somebody wrote it down, which is the whole point of the field.
    if (backend.app.runtime === "custom") {
        return {
            eligible: false,
            reasons: [
                `App "${backend.name}" declares runtime: "custom", so it builds and runs its ` +
                "own image. The managed runtime boots the platform image with your bundle; " +
                "the custom runtime deploys exactly the same way, from your Dockerfile."
            ]
        };
    }

    return { eligible: true,
reasons: [] };
}

/**
 * The tables directory's entry module, if it has one: the first of
 * {@link TABLES_INDEX_FILES} present in `dir` (absolute), or `undefined`.
 */
export function findTablesIndex(dir: string): string | undefined {
    for (const file of TABLES_INDEX_FILES) {
        const candidate = path.join(dir, file);
        if (fs.existsSync(candidate)) return candidate;
    }
    return undefined;
}

/** Where a backend app's parts are, relative to the project root. See {@link resolveBackendPaths}. */
export interface BackendPaths {
    /** The tables directory — `corabase.json` `tables`, default `backend/schema`. */
    tables: string;
    functions: string;
    crons: string;
    /** The generated Drizzle module — `corabase.json` `schema`. */
    schema: string;
    /** `backend/resources.ts`. */
    resources: string;
    /** `backend/storage.ts`. */
    storage: string;
    /** `backend/hooks.ts`. */
    hooks: string;
    /** `backend/generated`. */
    generated: string;
    /** Whether tables are declared in code: `<tables>/index.ts` (or `.mts`/`.js`/`.mjs`) exists. */
    hasTables: boolean;
}

/**
 * Resolve a backend app's paths against the conventions it omits.
 *
 * `hasTables` replaces the old `mode: "cms" | "baas"` field. Where the tables
 * come from was never an independent choice: either they are declared in code
 * and the bundle ships them, or they are not and the runtime introspects the
 * live database at boot. Declaring it separately only created the
 * contradictory state — code-first declared, no tables anywhere.
 *
 * It asks for the directory's `index`, not the directory: the index's exports
 * are what the loader reads, and a `backend/schema/` holding only helpers or a
 * half-written file declares nothing. The `.js`/`.mjs` spellings are the same
 * question asked of a compiled tree.
 *
 * `resources`, `storage` and `hooks` are separate questions, answered by whether
 * each file exists: a project that introspects its tables still declares its
 * buckets and still needs `storageAuthorize`, because storage is not under
 * row-level security.
 */
export function resolveBackendPaths(app: CorabaseBackendAppConfig, projectRoot: string): BackendPaths {
    const tables = app.tables ?? DEFAULT_TABLES_DIR;
    return {
        tables,
        functions: app.functions ?? DEFAULT_FUNCTIONS_DIR,
        crons: app.crons ?? DEFAULT_CRONS_DIR,
        schema: app.schema ?? DEFAULT_SCHEMA_FILE,
        resources: RESOURCES_FILE,
        storage: STORAGE_FILE,
        hooks: HOOKS_FILE,
        generated: GENERATED_DIR,
        hasTables: findTablesIndex(path.join(projectRoot, tables)) !== undefined
    };
}
