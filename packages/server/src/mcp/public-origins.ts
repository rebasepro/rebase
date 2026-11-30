/**
 * Which of the deployment's public origins a request reached.
 *
 * A backend has one public origin (`CORABASE_PUBLIC_URL`), and the MCP surface
 * builds everything a client checks from it: the protected-resource and
 * authorization-server documents, the issuer, the token audience and the
 * `WWW-Authenticate` challenge. A deployment that moves to a new name (as
 * Rebase did to Corabase on 2026-11-30) answers on both while clients catch up,
 * and a connector added under the old URL must keep seeing documents that name
 * the URL it fetched them from, or it refuses them (RFC 8414 §3.3, RFC 9728 §3.3).
 *
 * So the documents are answered for the origin the request named, but only when
 * that origin is one the operator configured (`CORABASE_PUBLIC_URL_ALIASES`). An
 * origin is never taken from the request itself: a Host header is the client's
 * to write, and an issuer built from it is an issuer anyone could choose. Any
 * other Host gets the primary, as before.
 */

/** The configured origins: the primary first, then the aliases, each normalised and de-duplicated. */
export function configuredPublicOrigins(primary: string, aliases: readonly string[] | undefined): string[] {
    const all = [primary, ...(aliases ?? [])].map((url) => url.trim()).filter((url) => url.length > 0);
    const seen = new Set<string>();
    const out: string[] = [];
    for (const url of all) {
        const key = hostOf(url);
        if (key === null || seen.has(key)) continue;
        seen.add(key);
        out.push(url.replace(/\/+$/, ""));
    }
    return out.length > 0 ? out : [primary];
}

/**
 * The configured origin whose host is the one this request was sent to, or the
 * primary when none is. `host` is the request's `Host` header (behind a proxy
 * that keeps it, which nginx does by default), falling back to the request
 * URL's own.
 */
export function publicUrlForRequest(
    primary: string,
    aliases: readonly string[] | undefined,
    request: { url: string; host?: string | undefined }
): string {
    if (!aliases || aliases.length === 0) return primary;
    const asked = (request.host?.trim() || safeHost(request.url) || "").toLowerCase();
    if (!asked) return primary;
    return configuredPublicOrigins(primary, aliases).find((origin) => hostOf(origin) === asked) ?? primary;
}

/**
 * Parse `CORABASE_PUBLIC_URL_ALIASES`: comma-separated origins. An entry that is
 * not an http(s) origin is reported through `warn` and dropped, so a typo costs
 * that alias and not the whole MCP surface.
 */
export function parsePublicUrlAliases(raw: string | undefined, warn: (message: string) => void): string[] {
    if (!raw?.trim()) return [];
    const out: string[] = [];
    for (const entry of raw.split(",").map((value) => value.trim()).filter(Boolean)) {
        let url: URL;
        try {
            url = new URL(entry);
        } catch {
            warn(`CORABASE_PUBLIC_URL_ALIASES: "${entry}" is not a URL — ignored.`);
            continue;
        }
        if ((url.protocol !== "https:" && url.protocol !== "http:") || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
            warn(`CORABASE_PUBLIC_URL_ALIASES: "${entry}" is not an origin like https://app.example.com — ignored.`);
            continue;
        }
        out.push(url.origin);
    }
    return out;
}

function hostOf(url: string): string | null {
    try {
        return new URL(url).host.toLowerCase();
    } catch {
        return null;
    }
}

function safeHost(url: string): string | null {
    return hostOf(url);
}
