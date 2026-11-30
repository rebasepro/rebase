/**
 * Storage REST API routes using Hono
 *
 * Supports multi-backend routing via `StorageRegistry`. Each endpoint
 * accepts an optional `storageId` parameter (query string or form field)
 * to target a named storage backend. When omitted, the default backend
 * is used.
 */

import { Hono, type MiddlewareHandler } from "hono";
import fs from "node:fs";
import fsp from "node:fs/promises";
import type { Stats } from "node:fs";
import {
    StorageController,
    type StorageAuthorize,
    type StorageAuthorizeData,
    type StorageAuthorizeUser,
    type StorageOperation,
    type StoredObjectInfo,
    type StoredObjectStream
} from "./types";
import { bytesView, fileWebStream, readStreamFully } from "./streams";
import { LocalStorageController } from "./LocalStorageController";
import { UnknownStorageSourceError, type StorageRegistry } from "./storage-registry";
import { DEFAULT_STORAGE_SOURCE_KEY, isAnonymousUid, isPublicStorageKey, scopeGrants, type DownloadConfig, type DownloadMetadata, type StorageSourceDefinition, type AuthAdapter } from "@corabase/types";
import {
    assertUploadWithinPathLimits,
    assertUploadWithinColumnLimits,
    readUploadColumnContext,
    type ResolveUploadConstraints,
    type ResolveUploadPathConstraints
} from "./column-limits";
import { objectValidators, isNotModified, applyCacheHeaders, buildEntityTag } from "./cache-headers";
import { parseRange, contentRange, unsatisfiableContentRange } from "./range";
import { requireAuth as jwtRequireAuth, optionalAuth as jwtOptionalAuth, queryTokenAuth, fileTokenAuth, publicObjectAuth, refuse } from "../auth/middleware";
import { adapterRefusal } from "../auth/adapter-middleware";
import { jwtOf, type JwtService } from "../auth/jwt";
import { ApiError, declaredErrorAnswer, errorHandler } from "../api/errors";
import { logger } from "../utils/logger";
import { HonoEnv } from "../api/types";
import { parseTransformOptions, transformImage, transformContentType, isTransformableImage, imageTransformsAvailable, TransformCache, InvalidTransformOptionsError, TransformOverloadedError, UntransformableImageError, type ImageTransformOptions } from "./image-transform";
import { TusHandler } from "./tus-handler";
import { storageRequestWildcard } from "./requested-object";
import { isDownloadTokenGrant, isPublicObjectGrant, PUBLIC_OBJECT_PRINCIPAL } from "./request-principals";
import { storageBucketVariable } from "./source-variables";
import { canonicalStorageId, InvalidListOptionsError } from "./keys";
import {
    canonicalKeyOrBadRequest,
    requestedObjectOrBadRequest,
    objectOfPathOrBadRequest,
    canonicalBucketOrBadRequest,
    servedBucketOrRefuse,
    writableBucketOrRefuse,
    noDefaultStorageSourceError
} from "./request-keys";
import { compileStorageTriggers, triggerUser, type StorageTrigger, type StorageTriggerDispatcher } from "./triggers";
import {
    createDurableRenditionCache,
    type DurableRenditionCache,
    type RenditionCacheConfig
} from "./rendition-cache";

/**
 * The in-memory half of transform caching, per router (LRU, 500 entries, 1
 * hour TTL) together with the transforms currently being computed.
 *
 * The in-flight map is what stops N concurrent requests for one uncached
 * variant from running N full decode+encode pipelines: the cache alone only
 * helps the requests that arrive after the first one has finished, so a
 * thundering herd would cost N decodes. Joining the promise makes it cost one.
 *
 * Per router rather than per module. A process mounts one storage router, so
 * this changes nothing about how much is cached — but it makes the cache's
 * lifetime the router's, which is the only way a second router in the same
 * process (another instance, a restart) can be reasoned about at all. With a
 * module-level cache, a test that thinks it is asking "would another instance
 * recompute this?" is really asking the first instance's memory.
 */
interface TransformMemory {
    cache: TransformCache;
    inFlight: Map<string, Promise<{ data: Buffer; contentType: string }>>;
}

const createTransformMemory = (): TransformMemory => ({
    cache: new TransformCache(),
    inFlight: new Map()
});

/**
 * Compute a transform, or join the one already running for this key.
 *
 * `loadSource` is only called on a real miss, so the concurrent requests that
 * join an in-flight transform do not each read the source object either.
 */
async function transformOnce(
    memory: TransformMemory,
    cacheKey: string,
    options: ImageTransformOptions,
    loadSource: () => Promise<Buffer>,
    durable?: {
        cache: DurableRenditionCache;
        controller: StorageController;
        bucket: string | undefined;
    }
): Promise<{ data: Buffer; contentType: string }> {
    const cached = memory.cache.get(cacheKey);
    if (cached) return cached;

    const running = memory.inFlight.get(cacheKey);
    if (running) return running;

    const pending = (async () => {
        try {
            // The durable read joins the same in-flight promise the compute
            // does, so a burst of requests for one cold variant makes one
            // round trip to the bucket rather than one each.
            if (durable) {
                const stored = await durable.cache.get(durable.controller, cacheKey, durable.bucket, transformContentType(options));
                if (stored) {
                    memory.cache.set(cacheKey, stored.data, stored.contentType);
                    return stored;
                }
            }

            const result = await transformImage(await loadSource(), options);
            memory.cache.set(cacheKey, result.data, result.contentType);
            if (durable) {
                // Awaited: a floating promise here would outlive the request
                // and, in a serverless runtime, be frozen mid-write. The cost
                // is one PUT on a miss, which is the trade the cache is.
                await durable.cache.put(durable.controller, cacheKey, durable.bucket, result);
            }
            return result;
        } catch (err) {
            // A refusal from the transform queue is a load signal, not a bad
            // request: the caller should retry, and an operator should see the
            // status that says so. Mapped inside the shared promise so the
            // requests that joined it get the same answer.
            if (err instanceof TransformOverloadedError) {
                throw ApiError.serviceUnavailable(err.message, "TRANSFORM_OVERLOADED");
            }
            // A file whose bytes are not a transformable image is a 415, not a
            // 500. The declared content type said one thing and the decoder
            // found another — which is the caller's file, not this server's
            // problem, and the status has to say so or every SVG served as PNG
            // reads as an outage.
            if (err instanceof UntransformableImageError) {
                throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", err.message);
            }
            throw err;
        }
    })();
    memory.inFlight.set(cacheKey, pending);
    try {
        return await pending;
    } finally {
        memory.inFlight.delete(cacheKey);
    }
}

/**
 * Content types served inline. Everything else is handed back as
 * `application/octet-stream` with `Content-Disposition: attachment`.
 *
 * The stored content type is the *uploader's claim* — `putObject` writes
 * `file.type` from the multipart part, and TUS takes it from a request header;
 * nothing sniffs the bytes. Echoing that claim back as the response type turns
 * `/api/storage/file/*` into an HTML hosting endpoint on the API origin, and
 * where `cookieAuth` is enabled the refresh cookie is `Path=/` on exactly that
 * origin — so an uploaded page can fetch `/api/auth/refresh` same-origin and
 * read out a fresh access token, `HttpOnly` notwithstanding.
 *
 * `text/html` and `application/xhtml+xml` are absent: they are what the
 * attack actually uses. `image/svg+xml` is a document that can carry script
 * too, so it is served as an image only under {@link SVG_CONTENT_SECURITY_POLICY}.
 */
const INLINE_CONTENT_TYPE_PREFIXES = ["image/", "video/", "audio/"];
const INLINE_CONTENT_TYPES = new Set(["application/pdf", "text/plain"]);

/**
 * The policy every SVG response carries.
 *
 * An SVG embedded with `<img>` never runs script. Opened directly — a link, a
 * new tab, an `<iframe>` — it is a document on the API origin, and its
 * `<script>` would run there, next to the refresh cookie. `sandbox` gives that
 * document an opaque origin with scripts disabled, and `default-src 'none'`
 * stops it loading anything; `style-src 'unsafe-inline'` keeps the inline
 * styles most SVGs are drawn with. It is what GitHub serves user content
 * under. Serving SVG as a download instead made every SVG logo a broken
 * thumbnail in the panel.
 */
export const SVG_CONTENT_SECURITY_POLICY = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

/**
 * Decide what to actually serve for a stored content type.
 *
 * Returns the type to send, whether to force a download, and the
 * `Content-Security-Policy` the response must carry, if any. The check is an
 * allowlist rather than a blocklist of dangerous types: the set of types a
 * browser will execute grows, and the set we want to render inline does not.
 */
export function resolveServedContentType(storedContentType: string): {
    contentType: string;
    attachment: boolean;
    contentSecurityPolicy?: string;
} {
    // Parameters (`; charset=utf-8`) are not part of the decision, and a
    // trailing parameter must not be a way to slip past the prefix match.
    const base = storedContentType.split(";")[0].trim().toLowerCase();

    // Exactly SVG, sandboxed. Any other type that mentions it is not a type a
    // browser renders as an image, so it is not one to render.
    if (base === "image/svg+xml") {
        return { contentType: "image/svg+xml", attachment: false, contentSecurityPolicy: SVG_CONTENT_SECURITY_POLICY };
    }

    const inline = base.includes("svg")
        ? false
        : INLINE_CONTENT_TYPES.has(base) || INLINE_CONTENT_TYPE_PREFIXES.some((p) => base.startsWith(p));

    return inline
        ? { contentType: storedContentType, attachment: false }
        : { contentType: "application/octet-stream", attachment: true };
}

export interface StorageRoutesConfig {
    /**
     * A single storage controller, for a backend with one storage source.
     * Used when no `registry` is provided.
     */
    controller?: StorageController;
    /**
     * Full storage registry for multi-backend routing.
     * When provided, endpoints resolve the controller from `storageId`
     * parameter. Takes precedence over `controller`.
     */
    registry?: StorageRegistry;
    /**
     * Declared storage sources, surfaced by `GET /sources` so the client can
     * bootstrap its registry. Carries the frontend `transport` (server vs
     * direct) and human-readable labels. Server-transport sources are also
     * derived from the registry; `direct` sources (e.g. Firebase Storage) only
     * exist here since the backend does not proxy them.
     */
    sources?: StorageSourceDefinition[];
    /** Base path for storage routes (default: '/api/storage') */
    basePath?: string;
    /** Require authentication for write operations (default: true) */
    requireAuth?: boolean;
    /** Allow unauthenticated read access to stored files (default: false).
     *  When false and requireAuth is true, reads also require authentication. */
    publicRead?: boolean;
    /**
     * The storage configuration's `maxFileSize`.
     *
     * Only the resumable route needs it: `POST /upload` is capped by the body
     * limit the server mounts in front of it, and the controllers check on
     * write. TUS has neither — a chunked upload is many small bodies, and the
     * controller's check runs at finalize, after every byte is on disk.
     */
    maxFileSize?: number;
    /**
     * Per-column upload limits, looked up by table slug and column address —
     * the storage column's `maxBytes` and `accept`.
     *
     * The global `maxFileSize` above is a ceiling for the *endpoint*; these are
     * the rules a particular column declared, which the browser's file picker
     * alone used to enforce. See `column-limits.ts`.
     *
     * Omitted, or handed a request with no column context, uploads fall back
     * to the global cap exactly as before.
     */
    uploadConstraints?: ResolveUploadConstraints;
    /**
     * The limits of the storage columns whose `path` an upload's key falls
     * in, by source and key — see `createUploadPathResolver`. Applied to every
     * upload, whether or not it names a column, so a column's limits hold
     * for every file written where its files go.
     */
    uploadPathConstraints?: ResolveUploadPathConstraints;
    /**
     * When provided, storage routes delegate auth to this adapter instead
     * of the built-in JWT module. This mirrors how data routes use
     * `createAdapterAuthMiddleware()` and avoids the "JWT secret not
     * configured" crash when `configureJwt()` was never called.
     */
    authAdapter?: AuthAdapter;
    /**
     * Per-object access control, consulted after authentication on every
     * storage route. See `StorageAuthorize`.
     *
     * Omitted, storage behaves as before: authenticated means allowed.
     */
    authorize?: StorageAuthorize;
    /**
     * Trusted data access handed to {@link authorize} on every call.
     *
     * A function rather than a value because the admin data plane is built after
     * the storage routes are mounted; by the time a request runs it is always
     * resolved.
     */
    authorizeData?: () => StorageAuthorizeData | undefined;
    /**
     * Keep derived image renditions in the storage source instead of only in
     * this process's memory. Off unless enabled — see `rendition-cache.ts` for
     * why a read that writes to somebody's bucket is not a default.
     */
    renditionCache?: RenditionCacheConfig;
    /**
     * Run something when an object lands, or when one goes. See `triggers.ts`.
     */
    triggers?: StorageTrigger[];
    /**
     * How long the download token `/metadata` mints for a private object stays
     * valid, in seconds. {@link DEFAULT_DOWNLOAD_TOKEN_TTL_SECONDS} unless set;
     * at most {@link MAX_DOWNLOAD_TOKEN_TTL_SECONDS}.
     */
    downloadTokenTtlSeconds?: number;
}

/** Five minutes: long enough to render a page of thumbnails, short enough to be worthless in a log. */
export const DEFAULT_DOWNLOAD_TOKEN_TTL_SECONDS = 300;

/**
 * A week. The token travels in a URL — into access logs, Referer headers and
 * browser history — so a lifetime past this is a permanent link to a private
 * file. A file that must be linked forever belongs under the public prefix.
 */
export const MAX_DOWNLOAD_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;

/** The configured lifetime, or a refusal at boot naming what is wrong with it. */
function downloadTokenTtlOrThrow(value: number | undefined): number {
    if (value === undefined) return DEFAULT_DOWNLOAD_TOKEN_TTL_SECONDS;
    if (!Number.isInteger(value) || value < 1 || value > MAX_DOWNLOAD_TOKEN_TTL_SECONDS) {
        throw new Error(
            `The storage download token lifetime must be a whole number of seconds between 1 and ` +
            `${MAX_DOWNLOAD_TOKEN_TTL_SECONDS}, got ${value}.`
        );
    }
    return value;
}

/**
 * Parse a listing's `maxResults`, answering 400 unless it is a whole number of
 * at least 1.
 *
 * `parseInt` took `0`, `-1` and `abc` (as NaN) straight to the controller,
 * where a page size below one answers an empty page and hands back the token
 * it was given — a `while (pageToken)` that never ends — and a negative one
 * reached S3 as `MaxKeys`. Absent or empty is the controller's default.
 */
function maxResultsOrBadRequest(raw: string | undefined): number | undefined {
    if (raw === undefined || raw === "") return undefined;
    const value = /^\d+$/.test(raw) ? parseInt(raw, 10) : NaN;
    if (!(value >= 1)) {
        throw new ApiError(400, "INVALID_LIST_OPTIONS", `maxResults must be a whole number of at least 1, got "${raw}".`, undefined, true);
    }
    return value;
}

/**
 * Parse image transform query parameters, answering 400 when they are out of
 * bounds rather than clamping them to something the caller did not ask for.
 */
function transformOptionsOrBadRequest(query: Record<string, string>): ImageTransformOptions | null {
    try {
        return parseTransformOptions(query);
    } catch (err) {
        throw new ApiError(
            400,
            "INVALID_TRANSFORM_OPTIONS",
            err instanceof InvalidTransformOptionsError ? err.message : "Invalid image transform options"
        );
    }
}

/**
 * Build adapter-aware auth middleware for storage routes.
 *
 * When an `AuthAdapter` is provided, token verification is delegated to the
 * adapter instead of the built-in JWT module. This mirrors how data routes
 * use `createAdapterAuthMiddleware()`, but without RLS driver scoping (storage
 * routes don't interact with the DataDriver).
 *
 * Returns both a "write" middleware (enforces auth when `requireAuth` is true)
 * and a "read" middleware (enforces auth unless `publicRead` is set).
 */
function buildAdapterAuthMiddleware(
    adapter: AuthAdapter,
    requireAuth: boolean,
    publicRead: boolean
): {
    writeAuthMiddleware: MiddlewareHandler<HonoEnv>;
    readAuthMiddleware: MiddlewareHandler<HonoEnv>;
    optionalAuthMiddleware: MiddlewareHandler<HonoEnv>;
} {
    /**
     * Core middleware: verifies the request via the adapter. When `enforce`
     * is true, returns 401 if no authenticated user is resolved.
     */
    const createMiddleware = (enforce: boolean): MiddlewareHandler<HonoEnv> => {
        return async (c, next) => {
            let authenticatedUser = null;
            try {
                authenticatedUser = await adapter.verifyRequest(c.req.raw);
            } catch (error) {
                // The answer the data API gives the same throw: a database
                // that is down is a 503 here too, not "no user".
                return refuse(c, adapterRefusal(error));
            }

            if (authenticatedUser) {
                c.set("user", {
                    uid: authenticatedUser.uid,
                    email: authenticatedUser.email,
                    roles: authenticatedUser.roles
                });
            }

            // Respect a user already resolved by an upstream middleware
            // (e.g. `fileTokenAuth` for scoped `?token=` download tokens, or
            // `publicObjectAuth` for public paths). The adapter does not
            // understand these file-read tokens, so enforcing purely on
            // `authenticatedUser` would 401 an otherwise-valid file request.
            if (enforce && !authenticatedUser && !c.get("user")) {
                return c.json({ error: { message: "Unauthorized: Authentication required", code: "UNAUTHORIZED" } }, 401);
            }

            return next();
        };
    };

    return {
        writeAuthMiddleware: createMiddleware(requireAuth),
        readAuthMiddleware: createMiddleware(!publicRead && requireAuth),
        optionalAuthMiddleware: createMiddleware(false)
    };
}

/** Who a storage request acts for, as `checkAuthorized` judges it. */
interface StorageCaller {
    user: StorageAuthorizeUser | undefined;
    scopes: string[] | undefined;
}

/** What `checkAuthorized` reads off a request: a Hono context, or the TUS handler's. */
interface StorageRequestContext {
    get(k: "user"): StorageAuthorizeUser | undefined;
    get(k: "scopes"): string[] | undefined;
}

/** The caller a request acts for. The one place a route reads it off the context. */
const callerOf = (c: StorageRequestContext): StorageCaller => ({ user: c.get("user"), scopes: c.get("scopes") });


/** Most keys `POST /metadata` takes in one request. */
export const DOWNLOAD_METADATA_BATCH_MAX = 100;

/** Keys of one `POST /metadata` described at once — each an authorize hook and a store request. */
const METADATA_BATCH_CONCURRENCY = 8;

/** Keys a request is charged for per unit of the rate limit, on `POST /metadata`. */
const METADATA_KEYS_PER_CHARGE = 10;

/** What `POST /metadata` answers for a key it could not describe. */
interface MetadataBatchError {
    error: { code: string; message: string; status: number };
}

/**
 * A `POST /metadata` body — its keys deduplicated — or a 400.
 *
 * At least one key and at most {@link DOWNLOAD_METADATA_BATCH_MAX}, each a
 * non-empty string; a body that says something else is refused whole rather
 * than half-answered.
 */
function metadataBatchOrBadRequest(body: unknown): { keys: string[]; storageId?: string } {
    if (typeof body !== "object" || body === null) {
        throw new ApiError(400, "BAD_REQUEST", "The body must be { keys: string[], storageId?: string }.", undefined, true);
    }
    const keys = "keys" in body ? body.keys : undefined;
    if (!Array.isArray(keys) || keys.length === 0 || !keys.every((key): key is string => typeof key === "string" && key.length > 0)) {
        throw new ApiError(400, "BAD_REQUEST", "The body must be { keys: string[] }: one or more object paths.", undefined, true);
    }
    const unique = [...new Set(keys)];
    if (unique.length > DOWNLOAD_METADATA_BATCH_MAX) {
        throw new ApiError(400, "BAD_REQUEST",
            `At most ${DOWNLOAD_METADATA_BATCH_MAX} keys per request, got ${unique.length}.`,
            { maxKeys: DOWNLOAD_METADATA_BATCH_MAX }, true);
    }
    const storageId = "storageId" in body ? body.storageId : undefined;
    if (storageId !== undefined && typeof storageId !== "string") {
        throw new ApiError(400, "BAD_REQUEST", "storageId must be a string.", undefined, true);
    }
    return { keys: unique, ...(storageId !== undefined ? { storageId } : {}) };
}

/** The key a batch entry names, or null when it names none (the entry answers its own 400). */
function objectKeyOrNull(path: string): string | null {
    try {
        return objectOfPathOrBadRequest(path).key;
    } catch {
        return null;
    }
}

/**
 * One key's error, as the single route would have answered it: an `ApiError`
 * keeps its status, code and message; anything else is a server fault,
 * logged here and answered as a 500 that says nothing of its cause.
 */
function metadataBatchError(err: unknown, key: string): MetadataBatchError {
    const answer = declaredErrorAnswer(err);
    if (answer) return { error: { code: answer.code, message: answer.message, status: answer.status } };
    logger.error("[storage] Describing an object for a batched metadata request failed", {
        key,
        error: err instanceof Error ? err.message : String(err)
    });
    return { error: { code: "INTERNAL_ERROR", message: "The object could not be described.", status: 500 } };
}

/** `work` for each of `items`, at most `limit` at once. `work` must not throw. */
async function forEachLimited<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    const lane = async (): Promise<void> => {
        while (next < items.length) await work(items[next++]);
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
}

/**
 * What a storage request costs against the data rate limit: one, except a
 * `POST /metadata` of N keys, which costs ⌈N/10⌉.
 *
 * One request per key let a page of thumbnails spend a hundred requests of a
 * caller's allowance; one per batch would make a batch of a hundred keys a
 * hundred times cheaper to scrape with than the route it replaces. A tenth
 * keeps a budget against enumeration while a page of thumbnails costs ten.
 * Read before the route runs (the limiter is ahead of it); the body is parsed
 * once, and the route reads Hono's cached copy.
 */
export async function storageRateLimitCost(c: { req: { method: string; path: string; json(): Promise<unknown> } }): Promise<number> {
    if (c.req.method !== "POST" || !c.req.path.endsWith("/storage/metadata")) return 1;
    let body: unknown;
    try {
        body = await c.req.json();
    } catch {
        return 1;
    }
    const keys = typeof body === "object" && body !== null && "keys" in body && Array.isArray(body.keys) ? body.keys : [];
    const counted = Math.min(new Set(keys).size, DOWNLOAD_METADATA_BATCH_MAX);
    return Math.max(1, Math.ceil(counted / METADATA_KEYS_PER_CHARGE));
}

/**
 * Create storage REST API routes
 */
export function createStorageRoutes(config: StorageRoutesConfig): Hono<HonoEnv> {
    const router = new Hono<HonoEnv>();
    router.onError(errorHandler);
    const { controller, registry, sources: declaredSources, requireAuth = true, publicRead = false, authAdapter, authorize, authorizeData } = config;
    const downloadTokenTtl = downloadTokenTtlOrThrow(config.downloadTokenTtlSeconds);

    // Built once per router. Holds only the "already warned" flag; the
    // rendition bytes live in the bucket, which is the entire point.
    const durableRenditions = config.renditionCache?.enabled ? createDurableRenditionCache() : undefined;
    const transformMemory = createTransformMemory();

    // Compiled here rather than at each call site: a malformed pattern fails
    // the boot, and a trigger that matches nothing because of a typo is the
    // failure this feature could most easily have had.
    const fireTrigger: StorageTriggerDispatcher | undefined = config.triggers?.length
        ? compileStorageTriggers(config.triggers)
        : undefined;

    /**
     * Run the per-object authorization hook, if one is configured.
     *
     * Denials are 403 rather than 404: the route already established that the
     * caller is authenticated, so hiding existence buys nothing, and a
     * distinguishable status is what makes a misconfigured policy debuggable.
     * A hook that throws denies too — an ownership lookup that fails must not
     * fall open.
     */
    const checkAuthorized = async (
        c: StorageRequestContext,
        operation: StorageOperation,
        key: string,
        bucket: string,
        storageId?: string | null
    ): Promise<void> => checkAuthorizedAs(callerOf(c), operation, key, bucket, storageId);

    /** {@link checkAuthorized}, for a caller named outright rather than read off a request. */
    const checkAuthorizedAs = async (
        caller: StorageCaller,
        operation: StorageOperation,
        key: string,
        bucket: string,
        storageId?: string | null
    ): Promise<void> => {
        // The source the request is served from — the registry resolves the
        // controller through this same function — rather than the id as it was
        // spelled. ` private` and `private` reach one controller, and a check
        // that compared the spelling approved the one while the other served.
        const source = canonicalStorageId(storageId);

        // A narrowed credential — an API key, a token — needs the storage
        // scope for this operation on this source. Here, because only here is
        // the source known: it may arrive in the query, a form field or the
        // upload's metadata, and this is where every route has resolved it.
        const narrowed = caller.scopes;
        if (narrowed) {
            const scope = `storage:${operation === "list" ? "read" : operation}`;
            if (!scopeGrants(narrowed, scope, source)) {
                throw new ApiError(403, "SCOPE_MISSING",
                    `This credential does not hold "${scope}" for storage source "${source}".`,
                    { requiredScope: `${scope}:${source}` });
            }
        }

        if (!authorize) return;

        const user = caller.user ?? null;

        // A scoped download token *is* the authorization: it was minted by
        // `/metadata`, which ran this same hook, and it is valid only for the
        // path it was minted for. Re-running the hook here would ask the
        // synthetic token principal a question about ownership it cannot
        // answer, and would break every <img> the client already renders.
        // Public paths are declared public, so they are equally not the hook's
        // business.
        //
        // Each grant is recognised as the object its middleware set, not by
        // its uid, and only for what it grants — a read, and for the public
        // principal a read of a public key. An identity that merely carries
        // the uid (a custom `AuthAdapter` calling its guests `"public"`) is a
        // user like any other, and the hook decides.
        if (operation === "read" && isDownloadTokenGrant(user)) return;
        if (operation === "read" && isPublicObjectGrant(user) && isPublicStorageKey(key)) return;

        let allowed: boolean;
        try {
            allowed = await authorize({
                key,
                bucket,
                operation,
                user,
                // Absent for the default source however it was asked for (no
                // parameter, empty, `(default)`), as the context type promises
                // and as the SDK sends it.
                storageId: source === DEFAULT_STORAGE_SOURCE_KEY ? undefined : source,
                data: authorizeData?.()
            });
        } catch {
            allowed = false;
        }
        if (!allowed) {
            throw ApiError.forbidden("Not authorized for this object");
        }
    };

    /**
     * Resolve the storage controller for a request, or refuse the request.
     *
     * A `storageId` that names no registered source used to fall back to the
     * default one. That is silently wrong: the `storageAuthorize` hook is asked
     * about the source the caller named while the bytes come from `(default)`,
     * so the object the hook approved is not the object the request touched —
     * and because the two sources hold the same key, the fallback returns
     * plausible bytes instead of an error.
     *
     * The caller gets one of two answers, because they are two different
     * problems with two different fixes:
     *
     * - **501** if the source *is* declared in `corabase.json` but has no
     *   credentials in this environment. It was skipped at boot rather than
     *   crash-looping the backend, but `GET /sources` still advertises it, so a
     *   client asking for it is not confused — the deployment is incomplete.
     *   501 (not 503) for the same reason the whole-storage stub uses it: this
     *   is permanent until someone configures it, and the client's offline
     *   queue retries 503 forever.
     * - **400** otherwise. The id names nothing this deployment has ever heard
     *   of, which is a caller mistake. `expected`, so one client holding a
     *   stale source name does not write a warning per request forever.
     */
    const refuseUnknownSource = (storageId: string, knownKeys: string[]): never => {
        const declared = (declaredSources ?? []).find((s) => s.key === storageId);
        if (declared) {
            const variable = storageBucketVariable(declared.key, declared.engine);
            throw new ApiError(
                501,
                "STORAGE_SOURCE_NOT_CONFIGURED",
                `Storage source "${storageId}" is declared but not configured on this deployment, ` +
                `so it cannot be read from or written to. Set ${variable} (and its credentials) and redeploy.`,
                { storageId, variable }
            );
        }
        throw new ApiError(
            400,
            "UNKNOWN_STORAGE_SOURCE",
            `Unknown storage source "${storageId}". ` +
            `Available: ${knownKeys.length > 0 ? knownKeys.map((k) => `"${k}"`).join(", ") : "(none)"}.`,
            undefined,
            true
        );
    };

    const resolveController = (storageId?: string | null): StorageController => {
        if (registry) {
            if (canonicalStorageId(storageId) === DEFAULT_STORAGE_SOURCE_KEY && !registry.has(DEFAULT_STORAGE_SOURCE_KEY)) {
                throw noDefaultStorageSourceError(registry.list());
            }
            try {
                return registry.getOrDefault(storageId);
            } catch (err) {
                if (err instanceof UnknownStorageSourceError) {
                    return refuseUnknownSource(err.storageId, err.knownKeys);
                }
                throw err;
            }
        }
        if (controller) {
            // Single-controller backends (no registry) have exactly one source,
            // and it is the default one. Honouring a named `storageId` here
            // would be the same silent redirect by another route.
            const requested = canonicalStorageId(storageId);
            if (requested !== DEFAULT_STORAGE_SOURCE_KEY) {
                return refuseUnknownSource(requested, [DEFAULT_STORAGE_SOURCE_KEY]);
            }
            return controller;
        }
        throw new Error("No storage controller or registry available");
    };

    /** The storage sources a bucket refusal names, so it says where a second store lives. */
    const sourceKeys = (): string[] => registry ? registry.list() : [DEFAULT_STORAGE_SOURCE_KEY];

    if (!registry && !controller) {
        throw new Error("No storage controller or registry available");
    }

    /**
     * The default source's controller, when this deployment has one (used for
     * TUS and base-path derivation). A registry may lack it — production drops
     * a `local` default and keeps the named buckets — and the routes still
     * serve those; only a request that names no source is refused.
     */
    const defaultCtrl: StorageController | undefined = registry ? registry.get(DEFAULT_STORAGE_SOURCE_KEY) : controller;

    // ── Auth middleware selection ────────────────────────────────────────
    // When an AuthAdapter is available, delegate token verification to it
    // (mirroring the data-routes pattern). This avoids calling the JWT
    // module which may not have been configured (e.g. custom auth).
    // When no adapter is present, fall back to the built-in JWT middleware.
    const { writeAuthMiddleware, readAuthMiddleware, optionalAuthMiddleware: optionalReadAuthMiddleware } = authAdapter
        ? buildAdapterAuthMiddleware(authAdapter, requireAuth, publicRead)
        : {
            writeAuthMiddleware: requireAuth ? jwtRequireAuth : jwtOptionalAuth,
            readAuthMiddleware: (publicRead || !requireAuth) ? jwtOptionalAuth : jwtRequireAuth,
            optionalAuthMiddleware: jwtOptionalAuth
        };
    /** Whether `readAuthMiddleware` refuses a caller it cannot identify. */
    const readAuthRequired = requireAuth && !publicRead;

    /**
     * POST /upload - Upload a file
     * Body: multipart/form-data with 'file' field
     * Request body can also contain metadata keys 'metadata_*'
     */
    router.post("/upload", writeAuthMiddleware, async (c) => {
        const body = await c.req.parseBody();
        const uploadedFile = body["file"];

        if (!uploadedFile || typeof uploadedFile === "string") {
            throw ApiError.badRequest("No file provided");
        }

        const key = typeof body["key"] === "string" ? body["key"] : "";
        const storageId = typeof body["storageId"] === "string" ? body["storageId"] : c.req.query("storageId");
        const resolved = resolveController(storageId);
        const bucket = writableBucketOrRefuse(
            canonicalBucketOrBadRequest(typeof body["bucket"] === "string" ? body["bucket"] : undefined),
            resolved,
            sourceKeys()
        );

        const finalKey = canonicalKeyOrBadRequest(key || uploadedFile.name || "unnamed");

        // The source's own limit. The body limit in front of this route is the
        // largest any source accepts, so a source that accepts less is held to
        // its number here — before authorization and before a byte is stored,
        // as a 413 rather than the controller's refusal mid-write.
        const sourceLimit = resolved.maxFileSize?.();
        if (sourceLimit !== undefined && uploadedFile.size > sourceLimit) {
            throw new ApiError(
                413,
                "PAYLOAD_TOO_LARGE",
                `This file is ${uploadedFile.size} bytes, and storage source "${canonicalStorageId(storageId)}" ` +
                `accepts at most ${sourceLimit}.`,
                { size: uploadedFile.size, maxFileSize: sourceLimit, storageId: canonicalStorageId(storageId) }
            );
        }

        // Before authorization and before a byte is stored. The column the
        // file is destined for declares its own `maxBytes` and `accept`,
        // and once only the browser's file picker read them — so a `curl`
        // past the picker put whatever it liked in the avatar bucket. Absent
        // context leaves the global cap in charge, which is what every existing
        // client relies on.
        const uploadContext = readUploadColumnContext(body as Record<string, unknown>);
        const fileFacts = { size: uploadedFile.size, type: uploadedFile.type, name: uploadedFile.name };
        if (uploadContext && config.uploadConstraints) {
            assertUploadWithinColumnLimits(
                config.uploadConstraints(uploadContext.table, uploadContext.column),
                fileFacts
            );
        }
        // And the rules of the path the file lands in, named or not: a
        // column's limits hold for every file written where its files go,
        // and naming a looser column does not unlock a stricter one's path.
        if (config.uploadPathConstraints) {
            assertUploadWithinPathLimits(config.uploadPathConstraints(canonicalStorageId(storageId), finalKey), fileFacts);
        }

        // Extract custom metadata from request body
        const metadata: Record<string, unknown> = {};
        for (const [k, value] of Object.entries(body)) {
            if (k.startsWith("metadata_")) {
                metadata[k.replace("metadata_", "")] = value;
            }
        }

        await checkAuthorized(c, "write", finalKey, bucket ?? "default", storageId);

        const result = await resolved.putObject({
            file: uploadedFile,
            key: finalKey,
            metadata: Object.keys(metadata).length > 0 ? metadata : undefined,
            bucket
        });

        await fireTrigger?.({
            event: "finalize",
            key: finalKey,
            bucket,
            storageId: canonicalStorageId(storageId),
            size: uploadedFile.size,
            contentType: uploadedFile.type || undefined,
            user: triggerUser(c.get("user")),
            at: new Date().toISOString()
        });

        return c.json({ data: result }, 201);
    });

    /**
     * GET /file/* - Download/serve a file
     * Path: /file/{bucket}/{path} or /file/{path}
     */
    router.get("/file/*", fileTokenAuth, publicObjectAuth, readAuthMiddleware, async (c) => {
        // Allow cross-origin loading so admin frontends on different
        // ports (dev) or domains (CDN) can render images via <img>.
        c.header("Cross-Origin-Resource-Policy", "cross-origin");

        const rawPath = storageRequestWildcard(c);
        if (!rawPath) {
            throw ApiError.notFound("File not found");
        }

        const storageId = c.req.query("storageId");
        const resolved = resolveController(storageId);

        const { bucket, key: resolvedPath } = requestedObjectOrBadRequest(rawPath);
        await checkAuthorized(c, "read", resolvedPath, bucket, storageId);

        // The stored content type is the uploader's claim; never sniff past
        // what we decide to send. Set unconditionally, including on the
        // transform responses below.
        c.header("X-Content-Type-Options", "nosniff");

        // The cache key names the object, not the URL that reached it: the raw
        // wildcard admits several spellings of one object (`x.png`,
        // `default/x.png`), and it omitted the storage source entirely — two
        // sources holding the same key shared one entry.
        //
        // It names the object but not *which version* of it, which is the other
        // half: a key can be overwritten, and a rendition of the old bytes stayed
        // valid for the cache's full hour. Each call site appends the source's
        // validator below, so replacing the source changes the key rather than
        // shadowing it, and the superseded entry ages out on its own.
        //
        // The source by its canonical name, for the same reason as the key:
        // ` media` and `media`, or `` and `(default)`, resolve to one
        // controller and must share its renditions.
        const transformKeyPrefix = `${canonicalStorageId(storageId)}/${bucket}/${resolvedPath}`;

        // Whether a *shared* cache may keep this. An object under the public
        // prefix needs no credentials, so a CDN holding it is the point; any
        // other object required this caller's credentials, and `public` would
        // be permission to serve it to the next caller instead.
        // Judged on the key, by the key's predicate: `isPublicStoragePath` reads a
        // leading `default/` as a bucket, and here it is a folder in the key — so
        // the private `default/public/x` went out marked `public`.
        const sharedCacheable = publicRead === true || isPublicStorageKey(resolvedPath);
        const cachePolicy = (maxAgeSeconds: number) => ({
            isPublic: sharedCacheable,
            maxAgeSeconds,
            staleWhileRevalidateSeconds: 86400
        });

        // Short, because the object is mutable: `putObject` on an existing key
        // is ordinary, so a long window is a window in which a replaced file is
        // invisible. The validators below make the revalidation cheap — a 304
        // and no body — which is what buys the correctness back.
        const OBJECT_MAX_AGE = 60;
        // Longer for a derived rendition: recomputing one costs a decode, a
        // resize and an encode, against a conditional request that costs a round
        // trip. Still finite, and still revalidated, for the same reason.
        const TRANSFORM_MAX_AGE = 3600;

        // Parse image transform query params (e.g. ?width=300&format=webp)
        const transformOpts = transformOptionsOrBadRequest(c.req.query() as Record<string, string>);

        // For local storage, serve the file directly from disk
        if (resolved.getType() === "local") {
            const localController = resolved as LocalStorageController;

            const absolutePath = localController.getAbsolutePath(resolvedPath, bucket ?? "default");

            // `stat` rather than `access`: it answers the same existence
            // question and also carries the size and mtime the validators are
            // built from, so this is one syscall doing two jobs rather than two
            // doing one each.
            let localStat: Stats;
            try {
                localStat = await fsp.stat(absolutePath);
            } catch {
                throw ApiError.notFound("File not found");
            }
            // A folder is not an object. S3 and GCS answer 404 for one, and so
            // does this: reading on regardless answered 500 with the
            // filesystem's own error code (`EISDIR`) in the body.
            if (!localStat.isFile()) {
                throw ApiError.notFound("File not found");
            }

            // Get content type from metadata or infer from extension
            let contentType = "application/octet-stream";
            const metadataPath = `${absolutePath}.metadata.json`;
            try {
                const metadataRaw = await fsp.readFile(metadataPath, "utf-8");
                const metadata = JSON.parse(metadataRaw);
                contentType = metadata.contentType || contentType;
            } catch {
                // Ignore metadata errors (file may not exist)
            }

            // Apply image transforms if requested and the file is a transformable image.
            // Without `sharp` a rendition request is served the original: the
            // caller asked for a smaller copy of an image it may read anyway.
            if (transformOpts && isTransformableImage(contentType) && await imageTransformsAvailable()) {
                const sourceVersion = buildEntityTag(localStat.size, localStat.mtimeMs);
                const cacheKey = transformMemory.cache.buildKey(`${transformKeyPrefix}@${sourceVersion}`, transformOpts);
                const transformed = await transformOnce(
                    transformMemory,
                    cacheKey,
                    transformOpts,
                    async () => Buffer.from(await fsp.readFile(absolutePath)),
                    durableRenditions
                        ? { cache: durableRenditions, controller: resolved, bucket }
                        : undefined
                );
                const validators = objectValidators(transformed.data.byteLength, localStat.mtimeMs);
                applyCacheHeaders(c, validators, cachePolicy(TRANSFORM_MAX_AGE));
                if (isNotModified(c, validators)) return c.body(null, 304);
                c.header("Content-Type", transformed.contentType);
                return c.body(bytesView(transformed.data));
            }

            const validators = objectValidators(localStat.size, localStat.mtimeMs);
            applyCacheHeaders(c, validators, cachePolicy(OBJECT_MAX_AGE));

            const served = resolveServedContentType(contentType);
            c.header("Content-Type", served.contentType);
            if (served.attachment) c.header("Content-Disposition", "attachment");
            if (served.contentSecurityPolicy) c.header("Content-Security-Policy", served.contentSecurityPolicy);

            // Advertised before the conditional check so a 304 carries it too:
            // a client revalidating a cached media file still needs to know it
            // may seek once it has one.
            c.header("Accept-Ranges", "bytes");

            // Checked after the headers are set and before the file is read:
            // the whole point is not to read or send the body.
            if (isNotModified(c, validators)) return c.body(null, 304);

            // Conditional first, then range — the order RFC 9110 requires.
            const localRange = parseRange(c.req.header("range"), localStat.size);
            if (localRange.kind === "unsatisfiable") {
                c.header("Content-Range", unsatisfiableContentRange(localStat.size));
                return c.body(null, 416);
            }

            // A HEAD is answered from the `stat`: Hono runs this handler for it
            // and discards the body, so a body opened here would be read (or
            // left holding a file descriptor) for nothing.
            const isHead = c.req.method === "HEAD";

            if (localRange.kind === "range") {
                const { start, end, length } = localRange.range;
                c.header("Content-Range", contentRange(localRange.range, localStat.size));
                c.header("Content-Length", String(length));
                // Only the requested slice leaves the disk, a chunk at a time.
                // Reading the whole file to answer a range would give up the
                // reason ranges exist.
                if (isHead) return c.body(null, 206);
                return c.body(fileWebStream(absolutePath, { start, end }), 206);
            }

            // Declared on the full response too, not only on a 206. A player
            // sends HEAD before it seeks, and without a length it cannot work
            // out what to ask for — which makes `Accept-Ranges` above an offer
            // it has no way to take up.
            c.header("Content-Length", String(localStat.size));

            // Streamed from disk as the response is written. Read whole, the
            // file sat in memory twice (the read, then a copy of it) for as
            // long as the slowest client took to drain it.
            if (isHead) return c.body(null, 200);
            return c.body(fileWebStream(absolutePath));
        }

        // For remote storage (S3, GCS, etc.), proxy the file through the backend.
        // We avoid redirecting to signed URLs because:
        //  1. Mixed-content (HTTPS page → HTTP MinIO) is blocked by browsers
        //  2. Internal IPs / VPC endpoints are unreachable from the browser
        const statObject = resolved.statObject?.bind(resolved);
        const getObjectStream = resolved.getObjectStream?.bind(resolved);
        if (statObject && getObjectStream) {
            const isHead = c.req.method === "HEAD";
            const conditional = c.req.header("if-none-match") !== undefined || c.req.header("if-modified-since") !== undefined;
            const ranged = c.req.header("range") !== undefined;

            // A plain GET reads the object once and serves what it reads, as it
            // arrives. Everything else is described first and read only if it
            // has to be: a revalidation and a HEAD need no body, a cached
            // rendition needs none of the source, and a range is computed
            // against the size. Reading first answered each of those with a
            // full download of the object, held in memory three or four times.
            let opened: StoredObjectStream | null = null;
            let info: StoredObjectInfo | null;
            if (transformOpts || conditional || ranged || isHead) {
                info = await statObject(resolvedPath, bucket);
            } else {
                opened = await getObjectStream(resolvedPath, { bucket });
                info = opened;
            }
            if (!info) {
                throw ApiError.notFound("File not found");
            }

            if (transformOpts && isTransformableImage(info.contentType) && await imageTransformsAvailable()) {
                const sourceVersion = buildEntityTag(info.size, info.lastModified);
                const cacheKey = transformMemory.cache.buildKey(`${transformKeyPrefix}@${sourceVersion}`, transformOpts);
                const transformed = await transformOnce(
                    transformMemory,
                    cacheKey,
                    transformOpts,
                    // Called on a real miss only. Should the object be replaced
                    // between the describe and this read, the newer bytes are
                    // cached under the older version's key — which no later
                    // request computes, so they are never served as current.
                    async () => {
                        const source = await getObjectStream(resolvedPath, { bucket });
                        if (!source) throw ApiError.notFound("File not found");
                        return readStreamFully(source.stream, source.size);
                    },
                    durableRenditions
                        ? { cache: durableRenditions, controller: resolved, bucket }
                        : undefined
                );
                const validators = objectValidators(transformed.data.byteLength, info.lastModified);
                applyCacheHeaders(c, validators, cachePolicy(TRANSFORM_MAX_AGE));
                if (isNotModified(c, validators)) return c.body(null, 304);
                c.header("Content-Type", transformed.contentType);
                return c.body(bytesView(transformed.data));
            }

            /** The headers that describe an object version; set again if a read finds a newer one. */
            const describe = (object: StoredObjectInfo) => {
                const served = resolveServedContentType(object.contentType);
                c.header("Content-Type", served.contentType);
                c.header("Content-Disposition", served.attachment ? "attachment" : undefined);
                c.header("Content-Security-Policy", served.contentSecurityPolicy);
                const validators = objectValidators(object.size, object.lastModified);
                applyCacheHeaders(c, validators, cachePolicy(OBJECT_MAX_AGE));
                c.header("Accept-Ranges", "bytes");
                return validators;
            };
            const sameVersion = (a: StoredObjectInfo, b: StoredObjectInfo) =>
                a.size === b.size && a.lastModified === b.lastModified;

            const validators = describe(info);
            if (isNotModified(c, validators)) {
                await opened?.stream.cancel();
                return c.body(null, 304);
            }

            const remoteRange = parseRange(c.req.header("range"), info.size);
            if (remoteRange.kind === "unsatisfiable") {
                await opened?.stream.cancel();
                c.header("Content-Range", unsatisfiableContentRange(info.size));
                return c.body(null, 416);
            }

            if (isHead) {
                if (remoteRange.kind === "range") {
                    c.header("Content-Range", contentRange(remoteRange.range, info.size));
                    c.header("Content-Length", String(remoteRange.range.length));
                    return c.body(null, 206);
                }
                c.header("Content-Length", String(info.size));
                return c.body(null, 200);
            }

            if (remoteRange.kind === "range") {
                const { start, end, length } = remoteRange.range;
                // Only these bytes are asked of the store.
                const part = await getObjectStream(resolvedPath, { bucket, range: { start, end } });
                if (!part) {
                    throw ApiError.notFound("File not found");
                }
                if (part.range && sameVersion(part, info)) {
                    c.header("Content-Range", contentRange(remoteRange.range, info.size));
                    c.header("Content-Length", String(length));
                    return c.body(part.stream, 206);
                }
                // Replaced since it was described, or the store answered the
                // range with the whole object. Served whole, as what was read:
                // a 200 is a legal answer to any range request, while a range
                // computed against another version's size is a corrupt one.
                if (part.range) {
                    await part.stream.cancel();
                    opened = await getObjectStream(resolvedPath, { bucket });
                    if (!opened) throw ApiError.notFound("File not found");
                } else {
                    opened = part;
                }
                describe(opened);
            } else if (!opened) {
                opened = await getObjectStream(resolvedPath, { bucket });
                if (!opened) throw ApiError.notFound("File not found");
                if (!sameVersion(opened, info)) describe(opened);
            }

            c.header("Content-Length", String(opened.size));
            return c.body(opened.stream);
        }

        // A controller without the streamed reads: the whole object, through
        // `getObject`, for every request.
        const fileObject = await resolved.getObject(resolvedPath, bucket);
        if (!fileObject) {
            throw ApiError.notFound("File not found");
        }

        const remoteContentType = fileObject.type || "application/octet-stream";

        // Apply image transforms for remote storage too
        if (transformOpts && isTransformableImage(remoteContentType) && await imageTransformsAvailable()) {
            const sourceVersion = buildEntityTag(fileObject.size, fileObject.lastModified);
            const cacheKey = transformMemory.cache.buildKey(`${transformKeyPrefix}@${sourceVersion}`, transformOpts);
            const transformed = await transformOnce(
                transformMemory,
                cacheKey,
                transformOpts,
                async () => Buffer.from(await fileObject.arrayBuffer()),
                durableRenditions
                    ? { cache: durableRenditions, controller: resolved, bucket }
                    : undefined
            );
            const validators = objectValidators(transformed.data.byteLength, fileObject.lastModified);
            applyCacheHeaders(c, validators, cachePolicy(TRANSFORM_MAX_AGE));
            if (isNotModified(c, validators)) return c.body(null, 304);
            c.header("Content-Type", transformed.contentType);
            return c.body(bytesView(transformed.data));
        }

        const servedRemote = resolveServedContentType(remoteContentType);
        c.header("Content-Type", servedRemote.contentType);
        if (servedRemote.attachment) c.header("Content-Disposition", "attachment");
        if (servedRemote.contentSecurityPolicy) c.header("Content-Security-Policy", servedRemote.contentSecurityPolicy);

        const remoteValidators = objectValidators(fileObject.size, fileObject.lastModified);
        applyCacheHeaders(c, remoteValidators, cachePolicy(OBJECT_MAX_AGE));
        c.header("Accept-Ranges", "bytes");
        if (isNotModified(c, remoteValidators)) return c.body(null, 304);

        const remoteRange = parseRange(c.req.header("range"), fileObject.size);
        if (remoteRange.kind === "unsatisfiable") {
            c.header("Content-Range", unsatisfiableContentRange(fileObject.size));
            return c.body(null, 416);
        }

        const buf = await fileObject.arrayBuffer();

        if (remoteRange.kind === "range") {
            const { start, end, length } = remoteRange.range;
            // The whole object still comes from the remote store — this
            // controller has no ranged read (`getObjectStream`) — so this saves
            // the response body, not the upstream fetch. Worth it anyway: it is
            // what makes a player seek instead of restarting, and it is the half
            // of the cost that is on the user's connection.
            c.header("Content-Range", contentRange(remoteRange.range, fileObject.size));
            c.header("Content-Length", String(length));
            return c.body(new Uint8Array(buf.slice(start, end + 1)), 206);
        }

        c.header("Content-Length", String(fileObject.size));
        return c.body(new Uint8Array(buf));
    });

    /**
     * A download token cannot buy another download token.
     *
     * The metadata routes mint them, and `checkAuthorized` deliberately does
     * not re-run the hook for the synthetic `download-token` principal — it
     * cannot answer an ownership question, and re-asking would break every
     * `<img>` a client has already rendered. Together those two facts made the
     * 300-second token self-renewing: present one here, receive a fresh one,
     * forever. For a key ending in `/` the grant is path-prefixed, so what
     * renewed itself was read access to a whole folder.
     *
     * A download token is evidence of one past authorization for one path, not
     * a session. Minting needs the credential that was authorized.
     */
    const refuseDownloadTokenPrincipal = (principal: { uid?: string } | undefined): void => {
        if (isDownloadTokenGrant(principal)) {
            throw ApiError.forbidden(
                "A download token cannot be used to mint another. Request metadata with the " +
                    "session or key the object was authorized against."
            );
        }
    };

    /**
     * What `GET /metadata/*` answers for one object — authorized for this
     * caller, described, and given a download token when private — or the
     * `ApiError` it answers instead. One function for the single and the
     * batched route, so a key is judged the same way whichever asked.
     */
    const describeForDownload = async (
        caller: StorageCaller,
        /** The backend answering, whose key signs the download token. */
        jwt: JwtService,
        resolved: StorageController,
        storageId: string | null | undefined,
        bucket: string,
        resolvedPath: string
    ): Promise<DownloadMetadata | undefined> => {
        // The load-bearing check. This route mints the short-lived path-scoped
        // download token that `/file/*` then trusts, and it used to mint one
        // for any authenticated caller for any path — which is exactly why
        // "reject full-access JWTs on file routes" did not close the gap.
        await checkAuthorizedAs(caller, "read", resolvedPath, bucket, storageId);

        // A folder is not an object. On S3 and GCS a `folder/` marker is a real
        // zero-byte object, so it would be described — and a download token
        // for a key ending in `/` reads as a prefix grant, opening every object
        // under it while the hook was asked about the marker alone. Local
        // storage has no such object; every store answers the same 404.
        if (resolvedPath.endsWith("/")) {
            throw ApiError.notFound("File not found");
        }

        // Only the metadata goes back — the client builds the `/file/*` URL
        // itself — so a controller that can describe an object without signing
        // a URL for it is asked to. On GCS without a key file, signing is a
        // `signBlob` call the runtime account is usually not allowed to make.
        let downloadConfig: DownloadConfig;
        if (resolved.getMetadata) {
            const metadata = await resolved.getMetadata(resolvedPath, bucket);
            downloadConfig = metadata ? { url: null, metadata } : { url: null, fileNotFound: true };
        } else {
            downloadConfig = await resolved.getSignedUrl(resolvedPath, bucket);
        }

        if (downloadConfig.fileNotFound) {
            throw ApiError.notFound("File not found");
        }

        if (downloadConfig.metadata) {
            // The same predicate on the same key as `publicObjectAuth`, which let
            // an anonymous caller this far only if it holds.
            if (isPublicStorageKey(resolvedPath)) {
                // Public object: served token-less via a permanent URL.
                downloadConfig.metadata.public = true;
            } else {
                // Private object: mint a short-lived download token scoped to
                // this path *and to the source it was authorized against*. The
                // hook above was asked about one object; a key is only unique
                // within its own source, so a token that named the path alone
                // would spend against the same key in every other one.
                // Minted for this user, so the reads it buys are charged to
                // their rate-limit allowance and not to the reader's address.
                const minter = caller.user?.uid;
                downloadConfig.metadata.token = await jwt.generateDownloadToken(
                    `${bucket}/${resolvedPath}`,
                    downloadTokenTtl,
                    storageId ?? undefined,
                    minter && !isPublicObjectGrant(caller.user) && !isAnonymousUid(minter) ? minter : undefined
                );
                downloadConfig.metadata.tokenExpiresIn = downloadTokenTtl;
            }
        }

        return downloadConfig.metadata;
    };

    /**
     * GET /metadata/* - Get file metadata
     */
    router.get("/metadata/*", fileTokenAuth, publicObjectAuth, readAuthMiddleware, async (c) => {
        const rawPath = storageRequestWildcard(c);
        if (!rawPath) {
            return c.json({ data: null, fileNotFound: true }, 404);
        }

        const storageId = c.req.query("storageId");
        const resolved = resolveController(storageId);
        const { bucket, key: resolvedPath } = requestedObjectOrBadRequest(rawPath);

        const caller = callerOf(c);
        refuseDownloadTokenPrincipal(caller.user);

        return c.json({ data: await describeForDownload(caller, jwtOf(c), resolved, storageId, bucket, resolvedPath) });
    });

    /**
     * POST /metadata — `GET /metadata/*` for up to
     * {@link DOWNLOAD_METADATA_BATCH_MAX} objects of one source in one request.
     *
     * Body: `{ storageId?: string, keys: string[] }`, each key the object path
     * `GET /metadata/<key>` takes (decoded). Answers
     * `{ data: { [key]: DownloadMetadata | { error: { code, message, status } } } }`.
     *
     * A page of private thumbnails was one request per file against the
     * caller's rate-limit allowance. Each key is still judged exactly as the
     * single route judges it — the same `checkAuthorized`, the same public
     * rule, its own download token — and a key refused, missing or failing
     * answers its own error without failing or revealing the others. The
     * limiter charges ⌈N/10⌉ requests for N keys (see
     * {@link storageRateLimitCost}).
     */
    router.post("/metadata", (c, next) =>
        // A caller who presents a credential is held to it as the single
        // route holds them — an expired one is a 401, which is what makes a
        // client refresh it. One who presents none may still read public keys.
        readAuthRequired && c.req.header("authorization") !== undefined
            ? readAuthMiddleware(c, next)
            : optionalReadAuthMiddleware(c, next),
    async (c) => {
        const batch = metadataBatchOrBadRequest(await c.req.json());
        const keys = batch.keys;
        const storageId = batch.storageId ?? c.req.query("storageId");
        const resolved = resolveController(storageId);

        const caller = callerOf(c);
        const principal = caller.user;
        refuseDownloadTokenPrincipal(principal);

        // The single route lets an anonymous caller through for a public
        // object only (`publicObjectAuth`) and answers 401 for anything else
        // when reads need a session. Answered for the whole request, as that
        // 401 is: it is what makes a client refresh an expired session and
        // ask again, and an anonymous caller is told nothing per key.
        if (!principal && readAuthRequired && keys.some(key => !isPublicStorageKey(objectKeyOrNull(key) ?? ""))) {
            const refused = await readAuthMiddleware(c, async () => undefined);
            if (refused) return refused;
        }

        const data: Record<string, DownloadMetadata | MetadataBatchError> = {};
        await forEachLimited(keys, METADATA_BATCH_CONCURRENCY, async (raw) => {
            try {
                const { bucket, key } = objectOfPathOrBadRequest(raw);
                // Who the single route would ask about this key: the caller,
                // or — anonymous, on a public key — `publicObjectAuth`'s
                // principal, which the hook is not asked about.
                const asked = principal ?? (isPublicStorageKey(key) ? PUBLIC_OBJECT_PRINCIPAL : undefined);
                const metadata = await describeForDownload({ user: asked, scopes: caller.scopes }, jwtOf(c), resolved, storageId, bucket, key);
                if (metadata) data[raw] = metadata;
                else data[raw] = { error: { code: "NOT_FOUND", message: "File not found", status: 404 } };
            } catch (err) {
                data[raw] = metadataBatchError(err, raw);
            }
        });

        return c.json({ data });
    });

    /**
     * DELETE /file/* - Delete a file
     */
    router.delete("/file/*", writeAuthMiddleware, async (c) => {
        const rawPath = storageRequestWildcard(c);
        if (!rawPath) {
            return c.json({ message: "No file to delete" });
        }

        const storageId = c.req.query("storageId");
        const resolved = resolveController(storageId);
        const { bucket, key: resolvedPath } = requestedObjectOrBadRequest(rawPath);

        await checkAuthorized(c, "delete", resolvedPath, bucket, storageId);

        await resolved.deleteObject(resolvedPath, bucket);

        await fireTrigger?.({
            event: "delete",
            key: resolvedPath,
            bucket,
            storageId: canonicalStorageId(storageId),
            user: triggerUser(c.get("user")),
            at: new Date().toISOString()
        });

        return c.json({ message: "File deleted" });
    });

    /**
     * GET /list - List files in a path
     */
    router.get("/list", writeAuthMiddleware, async (c) => {
        // Fallback to path for backward compatibility. The prefix is
        // canonicalized like any other key: a listing is the one operation
        // where a prefix that means something other than what it says hands
        // back exactly the keys the hook meant to withhold.
        const storagePrefix = canonicalKeyOrBadRequest(c.req.query("prefix") || c.req.query("path") || "");
        // A listing is the read half of the same unvalidated parameter:
        // `?bucket=../../..` enumerated arbitrary directories on the pod,
        // including the TUS temp directory next to the buckets.
        const maxResults = maxResultsOrBadRequest(c.req.query("maxResults"));
        const pageToken = c.req.query("pageToken") || undefined;
        const storageId = c.req.query("storageId");
        const resolved = resolveController(storageId);
        const bucket = servedBucketOrRefuse(canonicalBucketOrBadRequest(c.req.query("bucket")), resolved, sourceKeys());

        // The prefix is the "object" being asked about — a listing is how you
        // discover keys you were never told, so leaving it ungated would hand
        // back exactly what per-object read control is meant to withhold.
        await checkAuthorized(c, "list", storagePrefix, bucket ?? "default", storageId);

        const result = await resolved.listObjects(
            storagePrefix,
            {
                bucket: bucket ?? (resolved.getType() === "local" ? "default" : undefined),
                maxResults,
                pageToken
            }
        ).catch((err: unknown) => {
            // A page token is the controller's own format, so only it can say
            // one is not its own.
            if (err instanceof InvalidListOptionsError) {
                throw new ApiError(400, "INVALID_LIST_OPTIONS", err.message, undefined, true);
            }
            throw err;
        });

        return c.json({ data: result });
    });

    /**
     * POST /folder - Create a new folder
     * Body: { path: string, bucket?: string }
     */
    router.post("/folder", writeAuthMiddleware, async (c) => {
        const body = await c.req.json();
        const folderPath = body.path;
        const storageId = typeof body.storageId === "string" ? body.storageId : c.req.query("storageId");

        if (!folderPath || typeof folderPath !== "string") {
            throw ApiError.badRequest("Folder path is required");
        }

        const resolved = resolveController(storageId);
        const { key: resolvedPath } = objectOfPathOrBadRequest(folderPath);

        // The documented `bucket` body field, read for the first time.
        //
        // The docblock above has always said `Body: { path, bucket? }`, and the
        // handler never looked at it: it took whatever the path parser
        // returned, which is `"default"` for every input that is not literally
        // prefixed `default/`. So `POST /folder { path: "reports", bucket:
        // "media" }` answered 201 and created the folder in the default bucket
        // — the parameter was accepted, ignored, and the call reported success.
        //
        // `canonicalBucketOrBadRequest`'s own comment lists the entry points a
        // bucket has — "this route's multipart body, the `?bucket=` query, and
        // the TUS `Upload-Metadata` header". This body was the fourth, missing
        // from the list and from the code.
        const bucket = writableBucketOrRefuse(
            canonicalBucketOrBadRequest(typeof body.bucket === "string" ? body.bucket : undefined),
            resolved,
            sourceKeys()
        );

        if (!resolvedPath || resolvedPath.trim() === "") {
            throw ApiError.badRequest("Invalid folder path");
        }

        await checkAuthorized(c, "write", resolvedPath, bucket ?? "default", storageId);

        if (resolved.getType() === "local") {
            // For local storage, create the directory
            const localController = resolved as LocalStorageController;
            const absolutePath = localController.getAbsolutePath(resolvedPath, bucket);
            fs.mkdirSync(absolutePath, { recursive: true });
        } else {
            // For S3/GCS-compatible storage, create a zero-byte marker object with trailing slash
            const key = resolvedPath.endsWith("/") ? resolvedPath : resolvedPath + "/";
            const emptyFile = new File([], key, { type: "application/x-directory" });
            // Threaded through, like every other write in this file: the marker
            // has to land in the bucket the hook above was asked about.
            await resolved.putObject({
                file: emptyFile,
                key,
                bucket
            });
        }

        return c.json({ message: "Folder created" }, 201);
    });

    // -----------------------------------------------------------------------
    // TUS Resumable Uploads
    // -----------------------------------------------------------------------

    const tusBaseDir = defaultCtrl?.getType() === "local"
        ? (defaultCtrl as LocalStorageController).getBasePath()
        : (process.env.STORAGE_PATH || "./uploads");
    const tusHandler = new TusHandler(
        tusBaseDir,
        defaultCtrl,
        registry,
        // Key, bucket and storage source all arrive already resolved:
        // `TusHandler` computes each once at creation and stores it, so what is
        // shown here is exactly what `finalize` writes. Re-deriving any of them
        // *here* would recreate the bug this closes — two call sites deriving
        // one value separately is how the check and the write came apart in the
        // first place. `storageId` used to be read from `c.req.query()` while
        // `finalize` used the `Upload-Metadata` header, so a request could name
        // the permissive source in the URL and the private one in the header.
        //
        // Unconditional: with no hook or policies this still asks the scope
        // question, which only here can be asked of the source being written.
        async (c, key, bucket, storageId) => {
            await checkAuthorized(c, "write", key, bucket, storageId);
        },
        fireTrigger
            ? async (event) => {
                await fireTrigger({
                    event: "finalize",
                    key: event.key,
                    bucket: event.bucket,
                    storageId: canonicalStorageId(event.storageId),
                    size: event.size,
                    contentType: event.contentType,
                    user: event.user,
                    at: new Date().toISOString()
                });
            }
            : undefined,
        // What this deployment accepts, so the resumable path refuses a file
        // that is too large at creation rather than after receiving it.
        config.maxFileSize,
        // And what the destination *column* accepts. A limit enforced on
        // `POST /upload` alone would leave the resumable route as the way
        // around it — which is exactly how the global cap came to be missing
        // from this path in the first place.
        config.uploadConstraints,
        // And the rules of the path the upload lands in, for the same reason.
        config.uploadPathConstraints
    );
    tusHandler.startCleanup();

    router.options("/tus", (c) => tusHandler.options(c));
    router.post("/tus", writeAuthMiddleware, async (c) => tusHandler.create(c));
    router.get("/tus/:id", readAuthMiddleware, (c) => tusHandler.head(c, c.req.param("id")));
    router.patch("/tus/:id", writeAuthMiddleware, async (c) => tusHandler.patch(c, c.req.param("id")));
    router.delete("/tus/:id", writeAuthMiddleware, async (c) => tusHandler.delete(c, c.req.param("id")));

    // -----------------------------------------------------------------------
    // Storage Sources Discovery
    // -----------------------------------------------------------------------

    /**
     * GET /sources — list all registered storage backends.
     * The client can bootstrap its StorageSourceRegistry from this endpoint.
     *
     * Public on purpose, whatever `requireAuth` says: it names the sources
     * (key, engine, transport, label), never a file, and the client may read
     * it before anyone has signed in. Every route that touches a file keeps its
     * auth. Documented in `backend/storage.md`.
     */
    router.get("/sources", (c) => {
        const byKey = new Map<string, { key: string; engine: string; transport: "server" | "direct"; label?: string }>();

        // 1. Server-backed sources derived from the registry (source of truth
        //    for the actual engine type), or the single controller.
        if (registry) {
            for (const key of registry.list()) {
                byKey.set(key, {
                    key,
                    engine: registry.get(key)?.getType() ?? "unknown",
                    transport: "server",
                });
            }
        } else {
            byKey.set(DEFAULT_STORAGE_SOURCE_KEY, {
                key: DEFAULT_STORAGE_SOURCE_KEY,
                engine: defaultCtrl?.getType() ?? "unknown",
                transport: "server",
            });
        }

        // 2. Overlay declared definitions: adds `direct` sources the backend
        //    does not proxy, plus labels and explicit transport/engine.
        for (const def of declaredSources ?? []) {
            const existing = byKey.get(def.key);
            byKey.set(def.key, {
                key: def.key,
                engine: def.engine ?? existing?.engine ?? "unknown",
                transport: def.transport ?? existing?.transport ?? "server",
                label: def.label ?? existing?.label,
            });
        }

        return c.json({ data: Array.from(byKey.values()), configured: true });
    });

    return router;
}

/**
 * A storage hook's reader with nothing but reads on it: `table(slug).find`
 * and `findById`. The object it wraps can write; this one cannot, whatever
 * the hook does with it at run time.
 */
export function readOnlyAuthorizeData(data: StorageAuthorizeData): StorageAuthorizeData {
    return Object.freeze({
        table(slug: string) {
            const table = data.table(slug);
            return Object.freeze({
                find: (query?: Record<string, unknown>) => table.find(query),
                findById: (id: string) => table.findById(id)
            });
        }
    });
}
