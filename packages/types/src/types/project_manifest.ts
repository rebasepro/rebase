/**
 * The project manifest (`corabase.json`) and the build artifacts derived from it.
 *
 * Three separate documents live in this file, and keeping them distinct matters:
 *
 * 1. {@link CorabaseProjectManifest} — `corabase.json`. **Authored** by the developer,
 *    committed to the repository. Declares topology only: which runtime major the
 *    project targets, and which apps *this repository* contributes to the project.
 *    Tables, security rules, hooks and functions stay in TypeScript under
 *    `backend/` — nothing that needs a type system belongs here.
 *
 * 2. {@link CorabaseProjectLink} — the per-checkout link (`.corabase/cloud.json`).
 *    **Not committed**, because it is per-developer like a git remote. Says which
 *    deployed project this working copy points at, whether that is a Corabase Cloud
 *    project or the base URL of a self-hosted backend.
 *
 * 3. {@link CorabaseBundleManifest} — `manifest.json` inside a built bundle.
 *    **Generated**, never hand-edited. It is the lockfile analogue: the exact
 *    contract a built artifact claims to satisfy, which the runtime validates
 *    before it boots and a control plane validates before it deploys.
 *
 * A repository declares only the apps it contains. The set of apps belonging to a
 * project is held by the project itself, which is what makes multi-repo projects
 * work: two repositories never need to know about each other, only about the
 * project.
 */

import type { StorageSourceDefinition } from "./storage_source";
import type { ResourceGraph } from "./resources";
import type { TableDescriptor } from "../schema/descriptor";

/**
 * Which kind of thing an app is.
 *
 * - `backend` — the tables/hooks/functions that define the project's API.
 *   Exactly one per *project* (not per repository); the registry enforces it.
 * - `static`  — a pre-built client bundle (SPA, static site), served from the
 *   backend process at its declared `path` or from a CDN. The admin panel is
 *   one of these: it is an app in the user's repository like any other.
 *
 * That is the whole list. Ownership of the server process is a property of the
 * backend app ({@link CorabaseBackendAppConfig.runtime}), not an app type.
 */
export type CorabaseAppType = "backend" | "static";

/**
 * The backend app: the project's API surface.
 *
 * Paths are relative to the directory holding `corabase.json`. The defaults match
 * the layout `cora init` scaffolds, so a stock project may declare simply
 * `{ "type": "backend", "runtime": "managed" }`.
 */
export interface CorabaseBackendAppConfig {
    type: "backend";
    /**
     * Who owns the process this backend runs in.
     *
     * - `managed` — the platform's runtime image boots this project's bundle.
     *   You supply tables, functions, crons and schema; Corabase supplies the
     *   server.
     * - `custom` — this repository builds its own image and entrypoint. The
     *   escape hatch: full control, no managed-runtime guarantees.
     *
     * Independent of *where* it runs. Both run on Corabase Cloud and both
     * self-host — the destination lives in `.corabase/cloud.json`, not here. See
     * `infra/docker/docker-compose.selfhost.yml`, which boots a managed bundle on a
     * developer's own Docker host.
     *
     * This is authored rather than inferred on purpose. It is the single most
     * consequential fact about a deployment, and inferring it is what used to
     * land projects on the custom runtime without anyone choosing it.
     */
    runtime: "managed" | "custom";
    /**
     * Directory whose `index.ts` exports the project's tables and views
     * (`defineTable`, `defineAuthTable`, `defineView`) and, optionally,
     * `defaultRls`. Default `backend/schema`.
     *
     * When it has no `index.ts` the project declares no tables, and the runtime
     * introspects them from the live database at boot.
     *
     * Not `schema`: that key already names the *generated* Drizzle module, and
     * a manifest is read by tools of every age.
     *
     * Replaces `config` (the config package, whose `collections/` held
     * `defineCollection` files) and `usersCollection` (the auth table is the one
     * declared with `defineAuthTable`). Both are refused by the CLI with the
     * codemod in the message — see {@link LEGACY_LAYOUT_REMEDY}.
     */
    tables?: string;
    /** Directory of server functions. Default `backend/functions`. */
    functions?: string;
    /** Directory of cron job definitions. Default `backend/crons` when present. */
    crons?: string;
    /**
     * Path to the generated Drizzle schema module (tables/enums/relations).
     * Default `backend/src/schema.generated.ts`.
     */
    schema?: string;
    /**
     * Type server-side data from the generated `Database`. When `true`, every
     * `cora generate-sdk` — `cora dev`'s included, and the first one on a
     * fresh clone — writes the types and the `Register` declaration to
     * `backend/generated/`. `cora generate-sdk --register` sets it.
     * Default `false`.
     */
    registerDatabase?: boolean;

    /**
     * `runtime: "custom"` only. Dockerfile path relative to the repository root.
     * Default `Dockerfile`.
     */
    dockerfile?: string;
    /**
     * `runtime: "custom"` only. Directory handed to `docker build` as the build
     * context, relative to the directory holding `corabase.json`. Default `.`.
     *
     * The one path in this file allowed to point **above** the project. Every
     * other one names something Corabase reads, and those must be inside the
     * project or a bundle cannot carry them; this names something Corabase never
     * opens. In a workspace repository it normally has to be the workspace root
     * (`".."`), because the lockfile and sibling packages a Dockerfile copies do
     * not live beside `corabase.json`.
     *
     * {@link CorabaseBackendAppConfig.dockerfile} stays relative to `corabase.json`
     * whatever this is — it names a file in this repository, and moving the
     * context should not rewrite it. `cora build` re-expresses it against the
     * context when it prints the command, because `docker build -f` resolves
     * against the working directory rather than the context.
     */
    context?: string;
    /** `runtime: "custom"` only. Port the container listens on. Default 8080. */
    port?: number;
}

/**
 * A static client bundle — SPA or static site — built here and served at `path`.
 */
export interface CorabaseStaticAppConfig {
    type: "static";
    /** Package directory containing the client sources. */
    root: string;
    /** Command that produces `output`. Run from the repository root. */
    build?: string;
    /** Directory of built assets, relative to the repository root. */
    output: string;
    /**
     * Public base path this app is served under. Default `/`.
     *
     * Several static apps run in one process, each at its own path — the API at
     * `/api`, a site at `/`, the admin at `/admin` — which is what keeps a
     * self-hosted deployment a single container.
     *
     * **This is a build-time input, not only a serving concern.** An app mounted
     * at `/admin` must be *built* for `/admin` (Vite's `base`), or `index.html`
     * loads and every asset 404s: a blank page with no server error. `cora
     * build` passes it as `CORABASE_APP_BASE` and asserts the emitted HTML honours
     * it. Changing this value requires rebuilding the app.
     *
     * **Or a full URL, to give the app a hostname of its own:**
     * `"https://admin.example.com"`, or `"https://admin.example.com/cms"` for a
     * path under it. The app then answers only on that hostname, and every app
     * without one keeps answering on all the others. The URL form is split by
     * {@link parseAppAddress}: the hostname travels as the bundle's
     * {@link CorabaseBundleStatic.host}, and the path part is what the rules above
     * (and `CORABASE_APP_BASE`) apply to. HTTPS only, with no port, query or
     * fragment — a hostname is served over TLS by the platform, not chosen per
     * request.
     *
     * On Corabase Cloud the deploy registers the hostname on the project. It is
     * live once its DNS records verify, which the deploy prints when they don't
     * yet.
     */
    path?: string;
    /**
     * Serve `index.html` for unmatched paths under `path` (client-side routing).
     * Default `true` — the overwhelmingly common case for a client app, and a
     * static *site* generator emits real files for its routes anyway.
     */
    spa?: boolean;
    /**
     * Where this app mounts the Corabase CMS, as a URL path — the address you
     * would type to reach it, not a path relative to `path`.
     *
     * The CMS is an ordinary React component in the developer's own app
     * (`<CorabaseCMS basePath="/admin">`), so its address is a *client-side
     * route*: nothing on the server, in the bundle, or in the control plane can
     * observe it. A project whose CMS sits at `/admin` inside a frontend that
     * also serves a product at `/` is indistinguishable, from the outside, from
     * one that has no CMS at all — which is exactly how a Corabase Cloud project
     * came to have no discoverable admin URL anywhere in its console.
     *
     * Declaring it is the only way that fact travels. It is carried into the
     * bundle manifest, recorded on the project's app row at deploy, and is what
     * lets the console (and `cora apps list`) offer a link straight to it.
     *
     * Must be `path` itself or something beneath it, since the app serving that
     * URL is the one that has to answer for it. Absent means this app does not
     * mount the CMS — the common case for a marketing site or a product app.
     *
     * @example "/" — the whole app is the CMS, as `cora init` scaffolds it
     * @example "/admin" — the CMS is one route of a larger app
     */
    cms?: string;
    /**
     * Paths on this app's address that a custom function answers instead of
     * the build: a sitemap, a feed, a server-rendered page.
     *
     * A static app cannot claim `/api`, so without this a function's response
     * lives only at `/api/functions/<name>`, and `/sitemap.xml` or
     * `/blog/<slug>` needs a custom runtime or a proxy in front. A route
     * serves the function's response, whatever its content type, at the
     * route's path, on this app's hostname when its `path` names one.
     *
     * The function sees the request as if it had been called at
     * `/api/functions/<name>`, with the same auth, scopes and rate limit, and
     * a wildcard route hands it the rest of the path: `/blog/*` sends
     * `/blog/hello` to the function's `/hello` route. Query string, method,
     * headers and body pass through, `Host` included.
     *
     * The most specific route wins: an exact path before a wildcard, and a
     * longer wildcard before a shorter one. A route wins over a file of the
     * same path in the build. The function's `Content-Security-Policy` is its
     * own when it sends one; otherwise the response gets this app's, so
     * {@link CorabaseStaticAppConfig.frameAncestors} covers routed pages too.
     *
     * Served by the process that serves the project's functions, which is the
     * backend this app is folded into. A static app deployed on its own has
     * no functions to call, so `cora cloud deploy` refuses one with routes.
     */
    routes?: CorabaseStaticRoute[];
    /**
     * Origins allowed to frame this app, besides its own.
     *
     * A static app is served with `frame-ancestors 'self'`, so only a page on
     * its own origin can put it in an iframe. A CMS on `admin.example.com`
     * that previews the site on `www.example.com` needs the site to name it:
     * `["https://admin.example.com"]`. Each entry is one origin: `https://`
     * with a hostname and an optional port, or `http://` for `localhost`,
     * `127.0.0.1` and `[::1]` while developing. No wildcards, no paths, no
     * keywords — `'self'` is always included.
     *
     * Applies to every response this app serves, and to its routes' responses
     * that carry no policy of their own.
     */
    frameAncestors?: string[];
    /**
     * Requests this app answers with a redirect instead of a file: moved
     * pages, a renamed section, a whole hostname sent to another.
     *
     * `from` is a path on this app's address, absolute and inside its `path`,
     * where `:name` matches one segment and `:name*` (last only) matches the
     * rest of the path, none included. `to` is a path on the same address or
     * an absolute `http(s)://` URL, and every parameter it names is replaced by
     * what `from` captured: `{ "from": "/blog/:slug", "to": "/posts/:slug" }`.
     * `host` and `query` narrow a redirect to one hostname or to a query
     * string holding exact values, and `notHost` to every hostname but one.
     * `status` is 301, 302, 307 or 308, default 308.
     *
     * Checked in declaration order, before the build's files, and the first
     * match answers. The request's query string is kept unless `to` has one
     * of its own. A request {@link CorabaseStaticAppConfig.routes} sends to a
     * function is the function's, and is not redirected.
     *
     * An app whose only job is a redirect still declares a directory to
     * serve: `{ "from": "/:path*", "to": "https://www.example.com/:path*" }`
     * on an app at `https://example.com` sends the bare domain to `www`.
     *
     * @see validateStaticRedirect for every rule a redirect is held to.
     */
    redirects?: CorabaseStaticRedirect[];
    /**
     * Serve `x.html` at `/x`, and answer `/x.html` with a 308 to `/x`.
     *
     * For a static site whose pages are files: `/privacidad` serves
     * `privacidad.html`, `/legal/terms` serves `legal/terms.html`. A file or
     * directory of the request's exact name is served first. `index.html`
     * keeps the directory's address: `/docs/index.html` answers 308 to
     * `/docs/`. The query string is kept. Default `false`.
     */
    cleanUrls?: boolean;
}

/** The statuses a static app's redirect may answer with. */
export const STATIC_REDIRECT_STATUSES = [301, 302, 307, 308] as const;

/** One of {@link STATIC_REDIRECT_STATUSES}. */
export type CorabaseStaticRedirectStatus = typeof STATIC_REDIRECT_STATUSES[number];

/** The status a redirect answers with when it names none: permanent, method kept. */
export const DEFAULT_STATIC_REDIRECT_STATUS: CorabaseStaticRedirectStatus = 308;

/** Whether `value` is one of {@link STATIC_REDIRECT_STATUSES}. */
export function isStaticRedirectStatus(value: unknown): value is CorabaseStaticRedirectStatus {
    return STATIC_REDIRECT_STATUSES.some(status => status === value);
}

/**
 * A request a static app answers with a redirect. See
 * {@link CorabaseStaticAppConfig.redirects}.
 */
export interface CorabaseStaticRedirect {
    /**
     * The path it matches, absolute and inside the app's `path`: literal
     * segments, `:name` for one segment, and `:name*` as the last segment for
     * the rest of the path, none included. A trailing slash on the request is
     * ignored. Matched case-sensitively.
     */
    from: string;
    /**
     * Where it sends the request: a path on the same address, or an absolute
     * `http://` or `https://` URL. `:name` and `:name*` are replaced by what
     * `from` captured, in its path and query.
     */
    to: string;
    /** 301, 302, 307 or 308. Default 308. */
    status?: CorabaseStaticRedirectStatus;
    /** Only for requests to this hostname, lowercase, e.g. `example.com`. */
    host?: string;
    /**
     * Only for requests to any hostname but this one, lowercase: what
     * `vercel.json` writes as `missing` with `"type": "host"`. Not with
     * `host`, which already names the only hostname it answers on.
     */
    notHost?: string;
    /**
     * Only for requests whose query string holds each of these parameters
     * with exactly this value. `""` matches `?k` and `?k=`.
     */
    query?: Record<string, string>;
}

/**
 * A path on a static app's address answered by a custom function instead of
 * the app's build. See {@link CorabaseStaticAppConfig.routes}.
 */
export interface CorabaseStaticRoute {
    /**
     * The URL path, absolute — not relative to the app's `path` — and inside
     * it. Either exact, `/sitemap.xml`, or a prefix ending in `/*`, `/blog/*`,
     * which matches `/blog` itself and every path beneath it.
     */
    path: string;
    /** The custom function that answers it, by name: `sitemap` for `/api/functions/sitemap`. */
    function: string;
}

export type CorabaseAppConfig = CorabaseBackendAppConfig | CorabaseStaticAppConfig;

/**
 * Path prefixes the backend owns, which no static app may claim.
 *
 * One process — and, on the platform, one hostname — serves both the API and
 * however many static apps a project has. Mounting is longest-path-first, so an
 * app declaring `/api` would win against the API itself and every request to it
 * would be answered with that app's `index.html`: a 200 carrying HTML where the
 * caller expected JSON, from a project that looks deployed and healthy.
 *
 * Declared here rather than in either enforcer because both must agree. The CLI
 * checks it so a developer finds out while editing `corabase.json`; the control
 * plane checks it again at deploy intake, because the front door's correctness
 * cannot rest on a check that ran in somebody else's CLI — and a repository can
 * be deployed by a CLI older than this rule.
 */
export const RESERVED_BACKEND_PREFIXES = ["/api", "/health", "/healthz", "/livez", "/readyz", "/metrics"] as const;

/**
 * Whether `path` collides with a prefix the backend owns.
 *
 * Compares at segment boundaries, so `/api` and `/api/v2` collide while
 * `/apidocs` does not — the same rule the router matches with, because a check
 * that is stricter than the router rejects paths that would have worked, and one
 * that is looser admits paths that will not.
 */
export function reservedPrefixFor(path: string): string | undefined {
    const normalized = path.endsWith("/") && path !== "/" ? path.slice(0, -1) : path;
    return RESERVED_BACKEND_PREFIXES.find(
        reserved => normalized === reserved || normalized.startsWith(`${reserved}/`)
    );
}

/**
 * Where a static app answers: on one hostname or all of them, at a path.
 *
 * `host` absent is every hostname the project is served on.
 */
export interface AppAddress {
    host?: string;
    path: string;
}

export type AppAddressResult =
    | { ok: true; address: AppAddress }
    | { ok: false; reason: string };

/**
 * Split a static app's declared `path` into the hostname it claims and the path
 * under it.
 *
 * `"/admin"` is `{ path: "/admin" }`, returned as written: the path rules
 * (leading slash, no `..`, reserved prefixes) belong to the caller, which
 * applies them to the path part of either form. `"https://admin.example.com/cms"`
 * is `{ host: "admin.example.com", path: "/cms" }`.
 *
 * Shared because three parties must read the same value the same way: the CLI
 * while `corabase.json` is edited, the control plane at deploy intake (a bundle can
 * come from any CLI, or none), and the runtime choosing which app answers.
 */
export function parseAppAddress(value: string): AppAddressResult {
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
        // A bare hostname is the likeliest mistake, and "must start with /" would
        // not say what was meant.
        if (!value.startsWith("/") && isValidAppHost(value.toLowerCase().replace(/\/.*$/, ""))) {
            return { ok: false, reason: `looks like a hostname — write it as a URL: "https://${value}"` };
        }
        return { ok: true, address: { path: value } };
    }

    // `new URL` forgives what a manifest should not: it strips tabs and newlines,
    // reads "\" as "/", and drops a default ":443". Each would make the address
    // mean something other than what was written, so these are judged on the
    // text, before the parser can tidy them away.
    // eslint-disable-next-line no-control-regex
    if (/[\s\\\u0000-\u001f\u007f]/.test(value)) {
        return { ok: false, reason: "must not contain spaces, control characters or backslashes" };
    }
    const authority = value.slice(value.indexOf("//") + 2).split(/[/?#]/)[0];
    if (/:[^@]*$/.test(authority) && !authority.startsWith("[")) {
        return { ok: false, reason: "must not name a port — a hostname is served on 443" };
    }

    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return { ok: false, reason: "is not a valid URL" };
    }
    if (url.protocol !== "https:") {
        return { ok: false, reason: `must use https — the platform serves every hostname over TLS: "https://${url.host}${url.pathname === "/" ? "" : url.pathname}"` };
    }
    if (url.username || url.password) return { ok: false, reason: "must not contain credentials" };
    if (url.port) return { ok: false, reason: "must not name a port — a hostname is served on 443" };
    // `new URL` drops an empty "?" or "#", so test the text as well.
    if (url.search || url.hash || /[?#]/.test(value)) {
        return { ok: false, reason: "must not have a query or fragment" };
    }
    if (!isValidAppHost(url.hostname)) {
        return { ok: false, reason: `names "${url.hostname}", which is not a public hostname` };
    }
    // The rules a path is held to are the caller's, so hand back what was
    // written after the host, not what `URL` normalised it to — a `..` resolved
    // away here would slip past the check that exists to refuse it.
    const authorityAndPath = value.slice(value.indexOf("//") + 2);
    const slash = authorityAndPath.indexOf("/");
    return { ok: true, address: { host: url.hostname, path: slash === -1 ? "/" : authorityAndPath.slice(slash) } };
}

/**
 * Whether `host` is a public DNS name an app can be given: lowercase labels of
 * letters, digits and hyphens, at least two of them, not an IP address and not
 * `localhost`. Internationalised names arrive here already in punycode.
 */
export function isValidAppHost(host: string): boolean {
    if (host.length === 0 || host.length > 253 || host !== host.toLowerCase()) return false;
    const labels = host.split(".");
    if (labels.length < 2) return false;
    const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
    if (!labels.every(part => label.test(part))) return false;
    // An all-numeric last label is an IPv4 address, never a TLD.
    return !/^[0-9]+$/.test(labels[labels.length - 1]);
}

/** Whether `path` is `parent`, or a path beneath it, at segment boundaries. */
function isPathUnder(path: string, parent: string): boolean {
    if (parent === "/") return true;
    return path === parent || path.startsWith(`${parent}/`);
}

/**
 * The characters a route's path may hold: unreserved and sub-delimiters, `:`,
 * `@` and `/`. A request path arrives percent-encoded and is matched as it
 * arrives, so a route written with a space, a `%` or a non-ASCII letter could
 * never match anything.
 */
const ROUTE_PATH_CHARACTERS = /^\/[A-Za-z0-9\-._~!$&'()+,;=:@/]*$/;

/** A function's name as it appears in `/api/functions/<name>`: one path segment. */
const FUNCTION_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;

export type StaticRouteResult =
    | { ok: true; route: CorabaseStaticRoute }
    | { ok: false; field?: "path" | "function"; reason: string };

/**
 * Validate one of a static app's routes against the app's own path (the path
 * part of its address).
 *
 * Shared for the reason {@link parseAppAddress} is: the CLI checks a route
 * while `corabase.json` is edited, and the runtime checks it again when it loads
 * a bundle, which any program could have written. The rules:
 *
 * - `path` is absolute, with no `..`, empty segment or trailing slash, and
 *   ends in `/*` or holds no `*` at all.
 * - No segment starts with a dot: `/.well-known` is the backend's, and a
 *   static app serves no dot-file.
 * - It is not under a prefix the backend owns ({@link RESERVED_BACKEND_PREFIXES}),
 *   because the API answers there on every hostname.
 * - It is inside the app's path, since the app is what answers there, and a
 *   wildcard does not cover the whole app, which would leave nothing of the
 *   build to serve.
 * - `function` is one path segment, as a function's file name is.
 */
export function validateStaticRoute(value: unknown, appPath: string): StaticRouteResult {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return { ok: false, reason: 'must be an object like { "path": "/sitemap.xml", "function": "sitemap" }' };
    }
    const { path, function: fn } = value as Record<string, unknown>;

    if (typeof path !== "string" || !path.startsWith("/")) {
        return { ok: false, field: "path", reason: 'must be an absolute path like "/sitemap.xml" or "/blog/*"' };
    }
    const wildcard = path.endsWith("/*");
    const prefix = wildcard ? path.slice(0, -2) || "/" : path;
    if (prefix.includes("*")) {
        return { ok: false, field: "path", reason: 'may end in "/*" to match everything beneath a path, and holds no other "*"' };
    }
    if (!ROUTE_PATH_CHARACTERS.test(prefix)) {
        return {
            ok: false,
            field: "path",
            reason: "may hold letters, digits, \"/\" and - . _ ~ ! $ & ' ( ) + , ; = : @ only — no spaces, \"?\", \"#\" or \"%\""
        };
    }
    if (prefix.includes("//") || (prefix !== "/" && prefix.endsWith("/"))) {
        return { ok: false, field: "path", reason: "must have no empty segment and no trailing slash" };
    }
    if (prefix.split("/").some(segment => segment.startsWith("."))) {
        return { ok: false, field: "path", reason: 'must have no segment starting with "." — an app serves no dot-file; for /.well-known, put the file in the .well-known/ folder of the build and the app at "/" serves it' };
    }
    const reserved = reservedPrefixFor(prefix);
    if (reserved) {
        return { ok: false, field: "path", reason: `cannot be "${reserved}" or nest under it — the backend serves that path on every hostname` };
    }
    if (!isPathUnder(prefix, appPath)) {
        return { ok: false, field: "path", reason: `must be inside this app's path, "${appPath}" — the app is what answers there` };
    }
    if (wildcard && prefix === appPath) {
        return { ok: false, field: "path", reason: `covers all of this app's path, "${appPath}", so nothing in its build would ever be served` };
    }

    if (typeof fn !== "string" || !FUNCTION_NAME.test(fn)) {
        return { ok: false, field: "function", reason: 'must name a custom function, as its file is named: "sitemap" for functions/sitemap.ts' };
    }
    return { ok: true, route: { path, function: fn } };
}

/**
 * Whether `route` answers `requestPath`, and with what path under its
 * function: `""` for the route's own path, `/rest` beneath a wildcard.
 * `undefined` when it does not match.
 *
 * Compared as the path arrives, percent-encoding and all, and at segment
 * boundaries: `/blog/*` matches `/blog` and `/blog/x`, not `/blogroll`.
 */
export function matchStaticRoute(route: CorabaseStaticRoute, requestPath: string): string | undefined {
    if (!route.path.endsWith("/*")) return requestPath === route.path ? "" : undefined;
    const prefix = route.path.slice(0, -2);
    if (prefix === "") return requestPath === "/" ? "" : requestPath;
    if (requestPath === prefix) return "";
    return requestPath.startsWith(`${prefix}/`) ? requestPath.slice(prefix.length) : undefined;
}

/**
 * Order routes so the first match is the most specific: exact paths first,
 * then wildcards by the length of their prefix, longest first. Declaration
 * order breaks ties, which only equal wildcards can have.
 */
export function compareStaticRoutes(a: CorabaseStaticRoute, b: CorabaseStaticRoute): number {
    const aWild = a.path.endsWith("/*");
    const bWild = b.path.endsWith("/*");
    if (aWild !== bWild) return aWild ? 1 : -1;
    return aWild ? b.path.length - a.path.length : 0;
}

/** One segment of a redirect's `from`. */
type RedirectSegment =
    | { kind: "literal"; value: string }
    | { kind: "param"; name: string; rest: boolean };

/** `:name` or `:name*`, a whole segment. */
const REDIRECT_PARAM_SEGMENT = /^:([A-Za-z_][A-Za-z0-9_]*)(\*)?$/;

/** A parameter written in `to`: `:name` or `:name*`, with the slash before it. */
const REDIRECT_PARAM_IN_TO = /(\/)?:([A-Za-z_][A-Za-z0-9_]*)(\*)?/g;

/** What a literal segment may not hold. A `:` starts a parameter, which is a whole segment. */
// eslint-disable-next-line no-control-regex
const REDIRECT_LITERAL_FORBIDDEN = /[?#\\*:\s\u0000-\u001f\u007f]/;

/**
 * A literal segment as a browser sends it: percent-encoded where the URL
 * standard encodes a path, so `café` in `from` matches the request
 * `/caf%C3%A9`, and an escape already written is kept.
 */
function encodePathSegment(segment: string): string {
    return new URL(`http://h/${segment}`).pathname.slice(1);
}

/** Split `from` into segments, or say why it cannot be. */
function parseRedirectFrom(from: string): { ok: true; segments: RedirectSegment[] } | { ok: false; reason: string } {
    if (from === "/") return { ok: true, segments: [] };
    if (from.startsWith("//")) return { ok: false, reason: "must be a path, not a URL without its scheme — match a hostname with \"host\"" };
    const parts = from.slice(1).split("/");
    if (parts.some(part => part === "")) {
        return { ok: false, reason: "must have no empty segment and no trailing slash — a request's trailing slash is ignored anyway" };
    }
    const segments: RedirectSegment[] = [];
    const names = new Set<string>();
    for (const [index, part] of parts.entries()) {
        if (part.startsWith(":")) {
            const param = REDIRECT_PARAM_SEGMENT.exec(part);
            if (!param) {
                return { ok: false, reason: `has "${part}", which is not a parameter: write ":name" for one segment or ":name*" for the rest of the path` };
            }
            const [, name, star] = param;
            if (star && index !== parts.length - 1) {
                return { ok: false, reason: `has ":${name}*" before its last segment — a parameter matching the rest of the path comes last` };
            }
            if (names.has(name)) return { ok: false, reason: `names ":${name}" twice` };
            names.add(name);
            segments.push({ kind: "param", name, rest: Boolean(star) });
            continue;
        }
        if (part.startsWith(".")) {
            return { ok: false, reason: 'must have no segment starting with "." — an app serves no dot-file; for /.well-known, put the file in the .well-known/ folder of the build and the app at "/" serves it' };
        }
        if (REDIRECT_LITERAL_FORBIDDEN.test(part)) {
            return {
                ok: false,
                reason: `has "${part}", which holds a space, "?", "#", "\\", "*" or ":" — a ":" starts a parameter, ` +
                    "which is a whole segment, and a query is matched with \"query\""
            };
        }
        const encoded = encodePathSegment(part);
        // `%2e%2e` is `..` to the URL standard, and resolves away.
        if (encoded === "") {
            return { ok: false, reason: `has "${part}", which is "." or ".." written with escapes — a request never arrives with one` };
        }
        segments.push({ kind: "literal", value: encoded });
    }
    return { ok: true, segments };
}

/** The leading literal segments of `from`, as a path: what every match is under. */
function literalPrefixOf(segments: readonly RedirectSegment[]): string {
    const literals: string[] = [];
    for (const segment of segments) {
        if (segment.kind !== "literal") break;
        literals.push(segment.value);
    }
    return `/${literals.join("/")}`;
}

/** A request a static app's redirects are matched against. */
export interface StaticRedirectRequest {
    /**
     * The request's hostname, lowercase, with no port and no trailing dot —
     * as the runtime normalises the `Host` header.
     */
    host: string;
    /** The request path, percent-encoded as it arrived (a `URL`'s `pathname`). */
    path: string;
    /** The query string with its `?`, or `""` (a `URL`'s `search`). */
    search: string;
}

/** What a matched redirect answers with. */
export interface StaticRedirectMatch {
    status: CorabaseStaticRedirectStatus;
    /** The `Location` header: a path on the same address, or an absolute URL. */
    location: string;
}

/**
 * Compile one redirect into the function that answers a request with it, or
 * `undefined` when it does not match. The redirect must have passed
 * {@link validateStaticRedirect}; one that would not throws.
 */
function compileStaticRedirect(
    redirect: CorabaseStaticRedirect
): (request: StaticRedirectRequest) => StaticRedirectMatch | undefined {
    const parsed = parseRedirectFrom(redirect.from);
    if (!parsed.ok) throw new Error(`Redirect from ${JSON.stringify(redirect.from)} ${parsed.reason}.`);
    const names: string[] = [];
    let body = "";
    for (const segment of parsed.segments) {
        if (segment.kind === "literal") {
            body += `/${segment.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`;
        } else {
            names.push(segment.name);
            body += segment.rest ? "(?:/([^/]+(?:/[^/]+)*))?" : "/([^/]+)";
        }
    }
    const pattern = new RegExp(`^${body}/?$`);
    const status = redirect.status ?? DEFAULT_STATIC_REDIRECT_STATUS;
    const conditions = Object.entries(redirect.query ?? {});
    const absolute = /^https?:\/\//i.test(redirect.to);

    return (request) => {
        if (redirect.host !== undefined && redirect.host !== request.host) return undefined;
        if (redirect.notHost !== undefined && redirect.notHost === request.host) return undefined;
        const match = pattern.exec(request.path);
        if (!match) return undefined;
        if (conditions.length > 0) {
            const query = new URLSearchParams(request.search);
            if (!conditions.every(([key, value]) => query.getAll(key).includes(value))) return undefined;
        }
        const params = new Map(names.map((name, index) => [name, match[index + 1] ?? ""]));
        let location = redirect.to.replace(REDIRECT_PARAM_IN_TO, (_whole, slash: string | undefined, name: string) => {
            const value = params.get(name) ?? "";
            // An empty `:path*` takes its slash with it: `/new/:path*` is `/new`.
            return value === "" ? "" : `${slash ?? ""}${value}`;
        });
        if (!absolute) {
            if (location === "" || location.startsWith("?") || location.startsWith("#")) location = `/${location}`;
            // Never a protocol-relative URL: that would leave this hostname.
            if (/^[/\\]{2}/.test(location)) return undefined;
        }
        const hashAt = location.indexOf("#");
        const beforeHash = hashAt === -1 ? location : location.slice(0, hashAt);
        if (!beforeHash.includes("?") && request.search.length > 1) {
            location = `${beforeHash}${request.search}${hashAt === -1 ? "" : location.slice(hashAt)}`;
        }
        return { status, location };
    };
}

/**
 * Compile a static app's redirects into the one function that answers a
 * request with the first that matches, in declaration order — `undefined`
 * when none does. Each must have passed {@link validateStaticRedirect}.
 *
 * Shared so every server of a static app answers the same request the same
 * way: `cora dev`, `cora start` and `rebase-server` through `serveSPA`,
 * and any other host that serves a built app.
 */
export function compileStaticRedirects(
    redirects: readonly CorabaseStaticRedirect[]
): (request: StaticRedirectRequest) => StaticRedirectMatch | undefined {
    const compiled = redirects.map(compileStaticRedirect);
    return (request) => {
        for (const answer of compiled) {
            const match = answer(request);
            if (match) return match;
        }
        return undefined;
    };
}

export type StaticRedirectResult =
    | { ok: true; redirect: CorabaseStaticRedirect }
    | { ok: false; field?: "from" | "to" | "status" | "host" | "notHost" | "query"; reason: string };

/**
 * Validate one of a static app's redirects against the app's address (its
 * hostname, when its `path` names one, and the path part).
 *
 * Shared for the reason {@link validateStaticRoute} is: the CLI checks a
 * redirect while `corabase.json` is edited, and the runtime checks it again
 * when it loads a bundle. The rules:
 *
 * - `from` is an absolute path with no empty segment, no trailing slash and
 *   no segment starting with a dot. A segment is literal text or a parameter
 *   — `:name`, or `:name*` as the last segment — and a literal holds no
 *   space, `?`, `#`, `\`, `*` or `:`. Its leading literal segments are inside
 *   the app's path and not under a prefix the backend owns, since the app is
 *   what answers there.
 * - `to` is a path (`/…`, never `//…`) or an absolute `http://` or `https://`
 *   URL, with no space or backslash. It names only parameters `from`
 *   declares, and none in an absolute URL's scheme, host or port.
 * - `status` is 301, 302, 307 or 308.
 * - `host` is a public hostname, lowercase, and is the app's own when the
 *   app has one — on any other the redirect could never match.
 * - `notHost` is a public hostname, lowercase, never with `host`, and never
 *   the app's own hostname, on which the redirect could never match.
 * - `query` maps parameter names to the exact string each must hold.
 * - A redirect to a path on the same address that its own `from` matches
 *   again is refused: every request it answers would be sent round forever.
 */
export function validateStaticRedirect(value: unknown, app: AppAddress): StaticRedirectResult {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return { ok: false, reason: 'must be an object like { "from": "/old", "to": "/new" }' };
    }
    const { from, to, status, host, notHost, query, source, destination } = value as Record<string, unknown>;

    // The spelling every `vercel.json` being migrated has.
    if (from === undefined && source !== undefined) {
        return { ok: false, field: "from", reason: 'is missing — Vercel\'s "source" is "from" here' };
    }
    if (to === undefined && destination !== undefined) {
        return { ok: false, field: "to", reason: 'is missing — Vercel\'s "destination" is "to" here' };
    }
    if (typeof from !== "string" || !from.startsWith("/")) {
        return { ok: false, field: "from", reason: 'must be an absolute path like "/old" or "/blog/:slug"' };
    }
    const parsed = parseRedirectFrom(from);
    if (!parsed.ok) return { ok: false, field: "from", reason: parsed.reason };
    const prefix = literalPrefixOf(parsed.segments);
    const reserved = reservedPrefixFor(prefix);
    if (reserved) {
        return { ok: false, field: "from", reason: `cannot be "${reserved}" or under it — the backend answers that path on every hostname` };
    }
    if (!isPathUnder(prefix, app.path) && !isPathUnder(app.path, prefix)) {
        return { ok: false, field: "from", reason: `must be inside this app's path, "${app.path}" — the app is what answers there` };
    }
    if (!isPathUnder(prefix, app.path)) {
        // `/:slug` on an app at `/docs`: only its `/docs` matches would ever
        // reach this app, so say that rather than let it look like it covers more.
        return { ok: false, field: "from", reason: `must start with this app's path, "${app.path}" — write "${app.path}${from === "/" ? "" : from}" if that is what you mean` };
    }

    if (typeof to !== "string" || to === "") {
        return { ok: false, field: "to", reason: 'must be a path like "/new" or a URL like "https://www.example.com/:path*"' };
    }
    // eslint-disable-next-line no-control-regex
    if (/[\s\\\u0000-\u001f\u007f]/.test(to)) {
        return { ok: false, field: "to", reason: "must not contain spaces, control characters or backslashes" };
    }
    const absolute = /^https?:\/\//i.test(to);
    if (!absolute) {
        if (!to.startsWith("/")) {
            return { ok: false, field: "to", reason: 'must be a path starting with "/" or an absolute URL starting with "https://"' };
        }
        if (to.startsWith("//")) {
            return { ok: false, field: "to", reason: `must be a path, not a URL without its scheme — write "https:${to}"` };
        }
    } else {
        const authority = to.slice(to.indexOf("//") + 2).split(/[/?#]/)[0];
        if (/:[A-Za-z_]/.test(authority)) {
            return { ok: false, field: "to", reason: "may name parameters in its path and query only, not in its scheme, host or port" };
        }
        try {
            const url = new URL(to.replace(REDIRECT_PARAM_IN_TO, (_whole, slash: string | undefined) => `${slash ?? ""}x`));
            if (url.username || url.password) return { ok: false, field: "to", reason: "must not contain credentials" };
        } catch {
            return { ok: false, field: "to", reason: "is not a valid URL" };
        }
    }
    const declared = new Set(parsed.segments.flatMap(segment => segment.kind === "param" ? [segment.name] : []));
    for (const [, , name] of to.matchAll(REDIRECT_PARAM_IN_TO)) {
        if (!declared.has(name)) {
            return {
                ok: false,
                field: "to",
                reason: `names ":${name}", which "from" does not declare` +
                    (declared.size > 0 ? ` — it declares ${[...declared].map(n => `":${n}"`).join(", ")}` : "")
            };
        }
    }

    if (status !== undefined && !isStaticRedirectStatus(status)) {
        return { ok: false, field: "status", reason: "must be 301, 302, 307 or 308 — 308 when left out" };
    }

    if (host !== undefined) {
        if (typeof host !== "string" || !isValidAppHost(host)) {
            return { ok: false, field: "host", reason: 'must be a lowercase public hostname like "example.com" — no scheme, port or path' };
        }
        if (app.host !== undefined && host !== app.host) {
            return { ok: false, field: "host", reason: `can never match: this app answers only on "${app.host}"` };
        }
    }

    if (notHost !== undefined) {
        if (typeof notHost !== "string" || !isValidAppHost(notHost)) {
            return { ok: false, field: "notHost", reason: 'must be a lowercase public hostname like "example.com" — no scheme, port or path' };
        }
        if (host !== undefined) {
            return {
                ok: false,
                field: "notHost",
                reason: "cannot be set with \"host\", which already names the only hostname this redirect answers on"
            };
        }
        if (app.host !== undefined && notHost === app.host) {
            return { ok: false, field: "notHost", reason: `can never match: this app answers only on "${app.host}"` };
        }
    }

    let conditions: Record<string, string> | undefined;
    if (query !== undefined) {
        if (typeof query !== "object" || query === null || Array.isArray(query)) {
            return { ok: false, field: "query", reason: 'must be an object of exact values like { "lang": "es" }' };
        }
        conditions = {};
        for (const [key, expected] of Object.entries(query)) {
            if (key === "" || typeof expected !== "string") {
                return { ok: false, field: "query", reason: 'must map each parameter name to the exact string it holds, like { "lang": "es" }' };
            }
            conditions[key] = expected;
        }
    }

    const redirect: CorabaseStaticRedirect = {
        from,
        to,
        ...(isStaticRedirectStatus(status) ? { status } : {}),
        ...(typeof host === "string" ? { host } : {}),
        ...(typeof notHost === "string" ? { notHost } : {}),
        ...(conditions ? { query: conditions } : {})
    };

    if (!absolute) {
        // A request this redirect answers, built from `from` itself, and
        // where it is sent: if that matches again, every request does.
        const answer = compileStaticRedirect(redirect);
        const samplePath = parsed.segments.length === 0
            ? "/"
            : parsed.segments.map(segment => `/${segment.kind === "literal" ? segment.value : "x"}`).join("");
        const sampleSearch = conditions && Object.keys(conditions).length > 0
            ? `?${new URLSearchParams(conditions).toString()}`
            : "";
        const sampleHost = redirect.host ?? app.host ?? (redirect.notHost === "example.com" ? "example.net" : "example.com");
        const first = answer({ host: sampleHost, path: samplePath, search: sampleSearch });
        if (first) {
            const target = new URL(first.location, `https://${sampleHost}`);
            if (answer({ host: sampleHost, path: target.pathname, search: target.search })) {
                return {
                    ok: false,
                    field: "to",
                    reason: `sends "${samplePath}${sampleSearch}" to "${first.location}", which "from" matches again — ` +
                        "every request it answers would be redirected forever. Narrow \"from\", or send it somewhere \"from\" does not match"
                };
            }
        }
    }

    return { ok: true, redirect };
}

/**
 * Where a `cleanUrls` app sends a request for an HTML file by name: `/x.html`
 * to `/x`, and an `index.html` to its directory, `/docs/index.html` to
 * `/docs/`. `undefined` for a path that names no `.html` file.
 *
 * The path is compared as it arrives, percent-encoded; the caller keeps the
 * query string and redirects only when the file exists.
 */
export function cleanUrlFor(requestPath: string): string | undefined {
    if (!requestPath.endsWith(".html")) return undefined;
    const slash = requestPath.lastIndexOf("/");
    const name = requestPath.slice(slash + 1);
    if (name === ".html") return undefined;
    if (name === "index.html") return requestPath.slice(0, slash + 1);
    return requestPath.slice(0, -".html".length);
}

export type FrameAncestorResult =
    | { ok: true; origin: string }
    | { ok: false; reason: string };

/** Hosts plain `http://` is accepted for: a CMS running on the developer's own machine. */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Validate one entry of a static app's `frameAncestors`: a single origin that
 * may frame the app.
 *
 * The value ends up inside a `Content-Security-Policy` header, so it is held
 * to the exact serialisation of an origin — `new URL(value).origin` has to
 * give it back unchanged. That leaves nothing that could close the directive
 * or open another one, and turns every near miss (a trailing slash, a
 * capital, a default port, a path) into a refusal that names the fix.
 *
 * `https://` with a public hostname, or `localhost`; plain `http://` only for
 * a loopback host. Never a wildcard or a keyword: this is a list of the
 * origins an operator chose, and `'self'` is always on it.
 */
export function parseFrameAncestor(value: unknown): FrameAncestorResult {
    const example = 'must be an origin like "https://admin.example.com"';
    if (typeof value !== "string" || value === "") return { ok: false, reason: example };
    if (value.includes("*")) {
        return { ok: false, reason: "must name one origin — wildcards are not accepted, so list each origin that may frame this app" };
    }
    if (value.startsWith("'")) {
        return { ok: false, reason: `${example} — keywords are not accepted, and 'self' is always allowed` };
    }
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return { ok: false, reason: example };
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, reason: example };
    const loopback = LOOPBACK_HOSTS.has(url.hostname);
    if (url.protocol === "http:" && !loopback) {
        return { ok: false, reason: `must use https — plain http is accepted for localhost only: "https://${url.host}"` };
    }
    if (!loopback && !isValidAppHost(url.hostname)) {
        return { ok: false, reason: `names "${url.hostname}", which is not a public hostname` };
    }
    if (url.origin !== value) {
        return { ok: false, reason: `must be the origin alone — scheme, hostname and an optional port, lowercase, with nothing after it: "${url.origin}"` };
    }
    return { ok: true, origin: value };
}

/**
 * One declared storage source, as authored in `corabase.json`.
 *
 * The key comes from the enclosing record, so this is
 * {@link StorageSourceDefinition} minus its `key` — the same document the
 * runtime registry and the frontend router consume, expressed the way a JSON
 * object naturally expresses "a set of named things".
 */
export interface CorabaseStorageSourceConfig {
    /** Engine backing this source: `local`, `s3`, `gcs`, or a custom id. */
    engine: string;
    /**
     * How the frontend reaches it. Default `server` (proxied through
     * `/api/storage`). `direct` means a provider SDK talks to the bucket and the
     * backend is not in the upload path.
     */
    transport?: "server" | "direct";
    /** Human-readable label for the console and the admin UI. */
    label?: string;
}

/**
 * `corabase.json` — the authored project manifest.
 */
export interface CorabaseProjectManifest {
    /** JSON Schema URL, for editor completion. Ignored by the tooling. */
    $schema?: string;
    /**
     * The runtime contract **major** this project targets, as a semver range
     * (e.g. `^1`, `~1.4`, or an exact `1.4.2` to pin).
     *
     * The platform upgrades patches and minors underneath a project without
     * asking; it never crosses a major. See {@link RUNTIME_CONTRACT_VERSION}.
     *
     * Named `corabase` rather than `runtime` so that `runtime` means exactly one
     * thing — {@link CorabaseBackendAppConfig.runtime}, who owns the process. It
     * reads like `engines` in a `package.json`, which is what it is. A manifest
     * written before the rename to Corabase (2026-11-30) says `rebase`, which
     * is still read.
     */
    corabase: string;
    /**
     * @deprecated The same range under its name before the rename to Corabase
     * (2026-11-30). Read when `corabase` is absent; written as `corabase`.
     */
    rebase?: string;
    /**
     * Apps this repository contributes, keyed by app name. The key is the app's
     * identity within the project: it is what `corabase deploy <app>` names, what
     * client credentials are issued against, and what a second repository must
     * not collide with.
     */
    apps: Record<string, CorabaseAppConfig>;
    /**
     * Buckets are NOT declared here any more.
     *
     * They were, and the runtime merged this block with the declarations in
     * config code — a bucket named in both had one engine kept and the other
     * silently discarded. Two homes for one concept, with a merge to decide
     * between them, is the shape this whole model replaced.
     *
     * `bucket("media", { engine: "s3" })` in the project's config declares one
     * now, and `cora resources --write` generates `corabase.resources.json`,
     * which is what a host reads before a build. A `storage` block left in this
     * file is refused by the validator, by name, with the replacement in the
     * message — not ignored, because a key that still parses and does nothing
     * is the failure this removed.
     */
    /**
     * Repository-wide opt-out from anonymous CLI usage sharing.
     *
     * **Only `false` does anything.** It suppresses sharing for everyone who
     * clones this repository, overriding each developer's own answer — an
     * organisation setting policy for work done on its behalf, the same shape
     * as a committed `.npmrc`.
     *
     * `true` is deliberately ignored, and the CLI says so rather than obeying
     * quietly. This file is committed, so a `true` here would be one developer
     * answering a privacy question for every colleague who later clones the
     * repo — consent by proxy, which is the exact thing opt-in exists to
     * prevent. Individuals answer at `cora init`, or with `cora telemetry enable` / `disable`.
     */
    telemetry?: boolean;
}

/**
 * The per-checkout project link.
 *
 * Deliberately separate from `corabase.json`: the manifest is committed and shared,
 * while the link is per-developer. Keeping them in one file would mean either
 * committing someone's project id or gitignoring the topology.
 */
export interface CorabaseProjectLink {
    /**
     * A Corabase Cloud project id, or the base URL of any running Corabase backend
     * (`https://api.example.com`). Both are first-class: every command that
     * accepts a project reference accepts either, so a self-hosted project has
     * the same tooling as a cloud one.
     */
    project: string;
    /** Organization slug. Cloud projects only. */
    org?: string;
    /** Explicit API base URL, when it differs from the project's default. */
    apiUrl?: string;
}

/**
 * Whether a project can run on the managed runtime, and if not, precisely why.
 *
 * The reasons are returned rather than summarised so tooling can print something
 * a developer can act on. "Not eligible" is never a dead end — it selects the
 * custom-runtime path, which still deploys.
 */
export interface ManagedCompatibility {
    eligible: boolean;
    reasons: string[];
}

// ─────────────────────────────────────────────────────────────────────────────
// Bundle
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Version of the bundle *format* itself.
 *
 * Bumped only when the on-disk layout changes in a way an older runtime could
 * not read. A runtime accepts any bundle whose `bundleFormat` is less than or
 * equal to its own — old bundles keep booting on new runtimes, which is the
 * whole point of separating the artifact from the engine.
 *
 * - **1** — `mode: "cms" | "baas" | "static"`, `entry.static` a single directory
 *   string, `entry.admin` for a bundled admin panel.
 * - **2** — `kind: "backend" | "static"`, `entry.static` a list of
 *   {@link CorabaseBundleStatic}, `entry.admin` removed. A format-1 runtime reading
 *   one of these would find no `mode` and an array where it expects a string, so
 *   the bump is what turns that into a refusal to boot instead of a bundle that
 *   starts and serves nothing.
 * - **3** — the schema is `entry.tables` (the compiled `backend/schema`
 *   directory, whose `index` exports the tables), beside `entry.resources`,
 *   `entry.storage` and `entry.hooks`. There is no config package any more:
 *   `entry.config`, `entry.collections` and `entry.usersCollection` are not
 *   written. A format-2 runtime would find none of the keys it boots from and
 *   introspect the database instead of serving the declared tables — so the
 *   bump turns that into a refusal.
 *
 * **Format 2 bundles are refused, not upgraded.** Unlike 1 → 2, which was a
 * renaming, a format-2 bundle carries `config/collections` — `defineCollection`
 * objects — and a runtime that reads only `backend/schema` has nothing to read
 * them with. It refuses them at boot with {@link LEGACY_LAYOUT_REMEDY} in the
 * error: run the codemod on the project's source, then rebuild.
 */
export const BUNDLE_FORMAT_VERSION = 3;

/**
 * What to do about a project on the `config/collections` layout — the words
 * every refusal of that layout ends with.
 *
 * Shared because two parties refuse it and must say the same thing: the CLI,
 * for a `corabase.json` that still names `config` or `usersCollection`, and the
 * runtime, for a format-1 or format-2 bundle built from `config/collections`.
 */
export const LEGACY_LAYOUT_REMEDY =
    "run `cora migrate collections-to-tables` (in the Corabase repository: " +
    "tooling/scripts/migrate-collections-to-tables.mts), which rewrites config/collections as " +
    "backend/schema (and the admin presentation as frontend/src/cms), carries the collection " +
    "callbacks into the tables as hooks, moves resources.ts and storage.ts to backend/, and proves " +
    "the generated SQL unchanged; then rebuild";

/**
 * The runtime contract major.
 *
 * Distinct from the `@corabase/server` package version: the package may release
 * any number of minors and patches while this stays put. It changes only when
 * the bundle/runtime contract breaks compatibility, and a project's
 * `manifest.runtime` range is matched against *this*.
 *
 * ## Corabase's line starts at 1 (0.41.0)
 *
 * The number was restarted for Corabase: the contract 0.41.0 implements is 1.
 * What it covers:
 *
 * - **Tables, not collections.** The runtime reads the project's schema from
 *   `backend/schema` (bundle format 3, `entry.tables`): `defineTable` /
 *   `defineAuthTable` / `defineView` exports and `defaultRls`. Global table
 *   hooks come from `backend/hooks.ts`, `storageAuthorize` from
 *   `backend/storage.ts`, declared resources (`database()` / `bucket()`) from
 *   `backend/resources.ts`. A format-1 or format-2 bundle — one built from
 *   `config/collections` — is refused by the format gate, with
 *   {@link LEGACY_LAYOUT_REMEDY} in the message; there is no in-runtime adapter
 *   from collections to tables.
 * - **The database side is `cora`.** The runtime's own names in the database —
 *   the schema it owns, the RLS helpers, the request roles, the auth schema
 *   stamp — are `cora`, not `rebase`.
 *
 * **0.40.0 called this same contract 3**, and its bundles say so. A manifest
 * declaring 3 is therefore read as 1 ({@link normalizeRuntimeContract}) and
 * boots, with a one-time note in the logs.
 *
 * **Contract 2 is refused** — the bundles 0.31 through 0.39 build. A bundle
 * carries its driver (`@corabase/server-postgres` is installed from the
 * bundle's dependencies, never supplied by the image), while the framework
 * packages it reads its names from (`@corabase/types` among them) are the
 * image's. So a contract-2 bundle on this runtime runs a pre-0.40 driver told by
 * the image's packages that the schema is `cora`: against a database still on
 * `rebase` it provisions an empty `corabase.users` beside the real one (every user
 * gone from sign-in), and against one already moved it meets a stamp it does not
 * know. Only a 0.40 driver moves a database. The refusal says to rebuild with
 * `cora build`, and on the managed tier such a project stays on an image of its
 * own contract until it is rebuilt.
 *
 * This has to be a major, and the reason is the managed tier: it moves projects
 * onto new images WITHOUT rebuilding them. Without the number, one image rollout
 * would crash-loop every tenant whose bundle predates a break, in a wave, with
 * the cause in a container log nobody is watching. With it, an older bundle on a
 * newer runtime is refused by `readBundleManifest` (and, before anything is
 * written into the bundle, by the image's entrypoint) with the remedy in the
 * message, and the platform keeps it on an image of its own major until it is
 * rebuilt. That is the whole purpose of this number.
 *
 * **Release order matters and is not optional.** The control plane is the side
 * that rejects, so it ships FIRST: teach `SUPPORTED_RUNTIME_CONTRACT` in the
 * saas repo the new number (and {@link normalizeRuntimeContract}'s alias),
 * deploy that, and only then release a runtime implementing it. Shipping the
 * runtime first turns every deploy into a rejected intake blaming the tenant's
 * bundle.
 */
export const RUNTIME_CONTRACT_VERSION = 1;

/**
 * The number 0.40.0 wrote for {@link RUNTIME_CONTRACT_VERSION} before
 * Corabase's line restarted at 1. A manifest declaring it is read as 1.
 */
export const RUNTIME_CONTRACT_ALIAS_040 = 3;

/**
 * The contract the bundles 0.31 through 0.39 declare: tables, but a pre-0.40
 * driver whose database side is still `rebase`. Refused; the remedy is a
 * rebuild with `cora build`.
 */
export const PRE_CORA_RUNTIME_CONTRACT = 2;

/**
 * The contract a bundle's `runtime.contract` means, in this runtime's
 * numbering: {@link RUNTIME_CONTRACT_VERSION} for 1, and for 3 (0.40.0's name
 * for the same contract); `undefined` for anything this runtime does not
 * implement, which the caller refuses.
 *
 * One rule shared by every party that checks a bundle — `readBundleManifest`,
 * the image's entrypoint and the control plane — so none of them can accept a
 * number another refuses. Pure, with no imports: the entrypoint loads it before
 * anything else in the image.
 */
export function normalizeRuntimeContract(contract: unknown): typeof RUNTIME_CONTRACT_VERSION | undefined {
    return contract === RUNTIME_CONTRACT_VERSION || contract === RUNTIME_CONTRACT_ALIAS_040
        ? RUNTIME_CONTRACT_VERSION
        : undefined;
}

/** Where the runtime finds each part of the bundle. Paths are bundle-relative. */
export interface CorabaseBundleEntrypoints {
    /**
     * Compiled `backend/schema` directory: its `index.js` exports the tables,
     * views and optional `defaultRls`. Absent when the project declares no
     * tables, which makes the runtime introspect the database instead.
     *
     * Not `schema`, which is the compiled *Drizzle* module below.
     */
    tables?: string;
    /** Compiled `backend/resources` module — the `database()` / `bucket()` / `topic()` declarations. */
    resources?: string;
    /** Compiled `backend/storage` module, exporting `storageAuthorize`. */
    storage?: string;
    /** Compiled `backend/hooks` module, exporting `hooks` (global table hooks). */
    hooks?: string;
    /** Compiled functions directory. */
    functions?: string;
    /** Compiled crons directory. */
    crons?: string;
    /** Compiled Drizzle schema module. */
    schema?: string;
    /**
     * A copy of the frontend's `src/cms/ui-config.json` — the presentation the
     * collection editor saved in development and the frontend ships as
     * `<CorabaseCMS uiConfig>` — so the server knows it too: it is the workspace
     * baseline of what the server serves about presentation (the MCP views,
     * `GET /api/admin/ui-config`'s `shipped`).
     *
     * Optional and additive within format 3: absent when the project has no
     * such file, and on bundles built before it existed, which boot as before
     * (the server then knows only the preferences it stores).
     */
    uiConfig?: string;
    /**
     * The project's `backend/sql` — the functions, triggers and CHECKs a table
     * declaration cannot say — copied as is (drafts, `_`-prefixed, left out).
     * The runtime applies it at boot, after auth and before the policies, as
     * `cora db push` does: each new or changed file once, in name order,
     * recorded by hash in `corabase.sql_files`.
     *
     * Optional and additive within format 3: absent when the project has no
     * such files, and on bundles built before it existed.
     */
    sql?: string;
    /**
     * Built static apps to serve from this process, in declaration order.
     *
     * A list rather than a single directory because one process serves several
     * apps at different paths — a site at `/` and the admin at `/admin`. The
     * runtime mounts them longest-path-first so the `/`-rooted app's catch-all
     * does not claim its siblings' URLs.
     */
    static?: CorabaseBundleStatic[];
}

/** One built static app inside a bundle. */
export interface CorabaseBundleStatic {
    /** Public base path, e.g. `/` or `/admin`. Always a path, never a URL. */
    path: string;
    /**
     * The one hostname this app answers on, lowercase, e.g. `admin.example.com`.
     *
     * Absent means every hostname the project is served on, which is what every
     * app was before this field existed. Present, the app answers only for
     * requests whose `Host` is exactly this — the path part of its address is
     * still `path`. At an equal `path`, an app naming the request's hostname
     * wins over one that does not.
     *
     * A runtime that predates this field ignores it and would mount two apps at
     * the same `path`, so a bundle carrying it must only ever reach a runtime
     * that reads it. The control plane enforces that at intake.
     */
    host?: string;
    /** Bundle-relative directory holding the built assets. */
    dir: string;
    /** Serve `index.html` for unmatched paths under `path`. */
    spa: boolean;
    /**
     * The app's name in `corabase.json`.
     *
     * `dir` is `static/<name>` and has been since folding was written, so this
     * is recoverable by string surgery — which is precisely why it is stated
     * instead. A control plane reconciling app rows against this list has to
     * match them by name, and a consumer that has to re-derive an identifier
     * from a path is one refactor away from matching nothing and registering a
     * duplicate app on every deploy.
     *
     * Optional because bundles built before this field exists do not carry it;
     * a reader that needs a name falls back to the last segment of `dir`.
     */
    name?: string;
    /**
     * Where this app mounts the Corabase CMS, as a URL path.
     *
     * Copied from the app's declaration — see {@link CorabaseStaticAppConfig.cms}
     * for why a client-side route has to be declared to be knowable at all.
     */
    cms?: string;
    /**
     * Paths a custom function answers instead of the build, copied from the
     * app's declaration — see {@link CorabaseStaticAppConfig.routes}.
     *
     * A runtime that predates this field ignores it and answers each path from
     * the build, which for an SPA is `index.html` with a 200. Nothing breaks
     * that worked before, but the route is not served until the runtime reads
     * it.
     */
    routes?: CorabaseStaticRoute[];
    /**
     * Origins besides its own that may frame this app, copied from the app's
     * declaration — see {@link CorabaseStaticAppConfig.frameAncestors}. A runtime
     * that predates this field serves `frame-ancestors 'self'`.
     */
    frameAncestors?: string[];
    /**
     * Requests answered with a redirect before the build's files, copied from
     * the app's declaration — see {@link CorabaseStaticAppConfig.redirects}.
     * Each has passed {@link validateStaticRedirect}, and the runtime checks
     * it again. A runtime that predates this field serves the build at those
     * paths instead.
     */
    redirects?: CorabaseStaticRedirect[];
    /**
     * Serve `x.html` at `/x` — see {@link CorabaseStaticAppConfig.cleanUrls}.
     * Present only when `true`. A runtime that predates this field answers
     * `/x` as it would without it.
     */
    cleanUrls?: boolean;
}

/**
 * A native module found in the dependency closure.
 *
 * Recorded rather than merely counted so a rejection can name the offending
 * package instead of saying "something here is native".
 */
export interface NativeDependency {
    name: string;
    /** Why it was flagged — a `.node` binary, a gyp build, or an install script. */
    reason: string;
}

/**
 * `manifest.json` — generated, and the document the runtime and control plane
 * both validate against.
 */
/**
 * One custom function, as recorded in a built bundle.
 *
 * @see CorabaseBundleManifest.functions
 */
export interface CorabaseBundleFunction {
    /**
     * The filename without its extension — which is also the URL segment it
     * mounts at (`/api/functions/<name>`), the API-key permission that grants
     * it, and the name `CORABASE_FUNCTIONS_ONLY` selects by. One identity, used
     * everywhere.
     */
    name: string;
    /** Path inside the bundle, so a host can point at the file. */
    file: string;
    /**
     * `false` when the function's own source imports a Node built-in or a
     * package that needs one.
     *
     * Descriptive, never a gate: nothing refuses to build or deploy on this. It
     * says where this function *could* run, not where it should.
     */
    portable: boolean;
    /**
     * Why it is not portable — one short phrase per reason, deduplicated.
     * Absent when it is.
     */
    requires?: string[];
}

export interface CorabaseBundleManifest {
    /** @see BUNDLE_FORMAT_VERSION */
    bundleFormat: number;
    runtime: {
        /** The `runtime` range copied from `corabase.json`. */
        range: string;
        /** Exact `@corabase/server` version this bundle was built against. */
        builtAgainst: string;
        /** Runtime contract major this bundle requires. */
        contract: number;
    };
    /**
     * Hash of the compiled table descriptors (`computeSchemaVersion`).
     *
     * This is the contract stamp. A generated SDK records the value it was built
     * from, a client sends it back, and a mismatch is what lets the platform say
     * "this app was built against an older schema" instead of failing mysteriously
     * at the first request. It covers tables only — a hook's code does not
     * change a client's contract, so editing it must not invalidate every SDK.
     */
    schemaVersion: string;
    /** Which app in `corabase.json` this bundle was built from. */
    app: string;
    /**
     * What the runtime does with this bundle.
     *
     * - `backend` — boot the full server: database, auth and the data API, plus
     *   any static apps in `entry.static`.
     * - `static` — no backend at all: serve `entry.static` and nothing else. No
     *   database, no auth, no data sources. This is how a static app runs on the
     *   same image as the backend.
     *
     * Replaces an earlier `mode: "cms" | "baas" | "static"`. The cms/baas
     * distinction was never a third kind of thing — it is simply whether
     * `entry.tables` is present, so it is derived rather than declared.
     */
    kind: "backend" | "static";
    entry: CorabaseBundleEntrypoints;
    /** Table slugs contained in the bundle, for quick inspection. */
    tables?: string[];
    /**
     * Every custom function in the bundle, named and classified.
     *
     * Two things are recorded per function, and both are answers a host would
     * otherwise have to get by importing user code:
     *
     * - **What it is called.** That name is the function's identity everywhere —
     *   the URL segment it mounts at, the `functions/<name>` API-key
     *   permission, the value `CORABASE_FUNCTIONS_ONLY` selects by. A host that
     *   wants to give one slow function its own replica count currently has to
     *   boot the bundle to discover what is in it.
     * - **Whether it needs Node.** Purely descriptive: a function that opens a
     *   file or runs raw SQL is a fine function, and every deployment today is
     *   a Node process. It is recorded because the question "which of these
     *   could run somewhere else" has to be answerable from the artifact, and
     *   because answering it per-file after the fact — across a codebase
     *   already written — is the expensive version of the same question.
     *
     * Absent on a bundle built before this field existed, which is why every
     * consumer must treat it as optional rather than as an empty list.
     */
    functions?: CorabaseBundleFunction[];
    /**
     * The files in `entry.sql`, in the order they are applied, with the
     * SHA-256 of each — what `corabase.sql_files` records once a boot has
     * applied it. For inspection: a host can tell which files a deploy will
     * run without opening the bundle. Absent when the bundle carries none.
     */
    sqlFiles?: { name: string; hash: string }[];
    hooks: {
        /**
         * Whether the dependency closure contains native code.
         *
         * The managed runtime refuses these: a prebuilt binary cannot be run on
         * an image the platform did not build it for, and the honest failure is
         * at deploy time rather than at 3am in a crash loop.
         */
        native: boolean;
        nativeModules?: NativeDependency[];
    };
    /**
     * What the bundle's config says about storage access control.
     *
     * Storage is not under RLS and its keys share one flat namespace, so a
     * deployment with file storage enabled and no access model serves every
     * user's files to every signed-in user. The runtime refuses to boot in that
     * state — which, on a hosted platform that enables storage from the *console*
     * rather than from the bundle, surfaces as a crash loop the developer cannot
     * read.
     *
     * Recording it here lets a host reject the deploy with the reason instead.
     * Absent on bundles built before this field existed.
     */
    storage?: {
        /** Whether `backend/storage` exports a `storageAuthorize` hook. */
        authorize: boolean;
        /**
         * Buckets, on bundles built before {@link CorabaseBundleManifest.resources}.
         *
         * No longer written. A host reads `resources`, which carries every kind
         * in one list; this stays declared so a control plane can keep reading
         * the bundles a project shipped before it was rebuilt.
         */
        sources?: StorageSourceDefinition[];
    };
    /**
     * Everything the project declares it needs — databases, buckets, topics,
     * and whatever kind is registered next.
     *
     * Recorded so a host can tell, from the artifact alone and before starting
     * anything, what a deploy will need provisioned. That question used to be
     * answerable for buckets and for nothing else, because buckets were the
     * only kind written into an artifact — which is how a project's databases
     * became invisible to the platform that runs them.
     *
     * Absent on bundles built before this field existed.
     */
    resources?: ResourceGraph;
    deps: {
        /** Runtime dependencies of user code, as declared. */
        declared: Record<string, string>;
        /**
         * The dependency tree ships *inside* the bundle, already installed.
         *
         * Absent or false means the tree is declared but not present, and
         * whoever boots the bundle has to install it. On the managed runtime that
         * install runs in an init container on **every** pod start — the bundle
         * lives on a volume that is wiped each time — and it is the single
         * largest cost in a managed pod's life: 35–55 seconds of a 40–60 second
         * cold start. Since a pod restarts on every eviction, node failure, OOM
         * and runtime rollout, that number is not a startup detail. It is what an
         * outage costs.
         *
         * Vendoring moves the install to build time, where it happens once. It is
         * skipped when the closure contains native code, because a prebuilt
         * binary is only valid for the platform it was built for — see
         * {@link vendorTarget} for what "the platform" means here.
         */
        vendored?: boolean;
        /**
         * What {@link vendored} was resolved for, recorded so a mismatch can be
         * refused rather than discovered at import time.
         *
         * Cross-platform vendoring is safe for pure JavaScript and unsafe for
         * anything compiled, and the boundary between them is not always visible
         * in a dependency list: `esbuild` is pure-JS with a *platform-specific
         * optional dependency* holding the actual binary, so an install run on a
         * developer's Mac silently produces a tree that cannot run on the Linux
         * image. The install therefore resolves optional dependencies for the
         * target explicitly rather than for the machine it runs on, and records
         * the answer here.
         */
        vendorTarget?: {
            /** npm `--os`, e.g. `linux`. */
            os: string;
            /** npm `--cpu`, e.g. `x64`. */
            cpu: string;
            /** Node major the tree was resolved for. */
            node: string;
        };
    };
    build: {
        /** `@corabase/cli` version that produced this bundle. */
        cli: string;
        /** Node major the bundle was compiled on. */
        node: string;
        /** ISO-8601. */
        createdAt: string;
    };
    /**
     * Set only on the platform's stock bundle: what a new Corabase Cloud project
     * runs before anybody deploys code to it — an introspected backend (no
     * `entry.tables`) and the admin panel. `version` is the `@corabase`
     * release it was built from.
     *
     * Written by `tooling/scripts/build-stock-bundle.mts` and by nothing a
     * project builds, so a host can tell "this project serves no code of its
     * own yet" from "this project's code declares no tables". The runtime does
     * not read it: a stock bundle boots like any other.
     */
    stock?: {
        version: string;
    };
}

/** The contract a running backend serves at `GET /api/meta/contract`. */
export interface CorabaseProjectContract {
    /** Matches {@link CorabaseBundleManifest.schemaVersion}. */
    schemaVersion: string;
    runtime: {
        /** `@corabase/server` version currently running. */
        version: string;
        contract: number;
    };
    /**
     * Every table, as `GET /api/schema/tables` serves an administrator: the
     * input to remote SDK generation (`cora generate-sdk --from`). Hooks are
     * presence flags; private columns are absent.
     */
    tables: TableDescriptor[];
}

/** Header carrying the schema version an SDK was generated from. */
export const SCHEMA_VERSION_HEADER = "x-corabase-schema";

/**
 * The schema header before the rename to Corabase. A server reads either; a
 * client sends both and a server answers with both, so a client and a server
 * on either side of the rename still compare stamps.
 */
export const LEGACY_SCHEMA_VERSION_HEADER = "x-rebase-schema";

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseAppType` in 0.39. */
export type { CorabaseAppType as RebaseAppType };
/** @deprecated Renamed to `CorabaseBackendAppConfig` in 0.39. */
export type { CorabaseBackendAppConfig as RebaseBackendAppConfig };
/** @deprecated Renamed to `CorabaseStaticAppConfig` in 0.39. */
export type { CorabaseStaticAppConfig as RebaseStaticAppConfig };
/** @deprecated Renamed to `CorabaseStaticRedirectStatus` in 0.39. */
export type { CorabaseStaticRedirectStatus as RebaseStaticRedirectStatus };
/** @deprecated Renamed to `CorabaseStaticRedirect` in 0.39. */
export type { CorabaseStaticRedirect as RebaseStaticRedirect };
/** @deprecated Renamed to `CorabaseStaticRoute` in 0.39. */
export type { CorabaseStaticRoute as RebaseStaticRoute };
/** @deprecated Renamed to `CorabaseAppConfig` in 0.39. */
export type { CorabaseAppConfig as RebaseAppConfig };
/** @deprecated Renamed to `CorabaseStorageSourceConfig` in 0.39. */
export type { CorabaseStorageSourceConfig as RebaseStorageSourceConfig };
/** @deprecated Renamed to `CorabaseProjectManifest` in 0.39. */
export type { CorabaseProjectManifest as RebaseProjectManifest };
/** @deprecated Renamed to `CorabaseProjectLink` in 0.39. */
export type { CorabaseProjectLink as RebaseProjectLink };
/** @deprecated Renamed to `CorabaseBundleEntrypoints` in 0.39. */
export type { CorabaseBundleEntrypoints as RebaseBundleEntrypoints };
/** @deprecated Renamed to `CorabaseBundleStatic` in 0.39. */
export type { CorabaseBundleStatic as RebaseBundleStatic };
/** @deprecated Renamed to `CorabaseBundleFunction` in 0.39. */
export type { CorabaseBundleFunction as RebaseBundleFunction };
/** @deprecated Renamed to `CorabaseBundleManifest` in 0.39. */
export type { CorabaseBundleManifest as RebaseBundleManifest };
/** @deprecated Renamed to `CorabaseProjectContract` in 0.39. */
export type { CorabaseProjectContract as RebaseProjectContract };
