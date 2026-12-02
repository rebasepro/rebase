/**
 * TUS Protocol Handler
 *
 * Implements the TUS v1.0.0 resumable upload protocol with the
 * Creation and Termination extensions. Uploads are stored in a
 * temporary directory and moved to final storage on completion.
 *
 * @see https://tus.io/protocols/resumable-upload
 */

import { randomUUID } from "crypto";
import { writeFile, readFile, readdir, unlink, stat, mkdir, open } from "fs/promises";
import { existsSync, openAsBlob } from "fs";
import { join } from "path";
import type { Context } from "hono";
import { DEFAULT_STORAGE_SOURCE_KEY, type UploadFileResult } from "@corabase/types";
import type { StorageController } from "./types";
import { UnknownStorageSourceError, type StorageRegistry } from "./storage-registry";
import { logger } from "../utils/logger.js";
import { ApiError } from "../api/errors";
import { triggerUser } from "./triggers";
import { LocalStorageController, refuseLocalReservedKey } from "./LocalStorageController";
import { canonicalStorageId } from "./keys";
import {
    canonicalKeyOrBadRequest,
    canonicalBucketOrBadRequest,
    writableBucketOrRefuse,
    noDefaultStorageSourceError
} from "./request-keys";
import {
    assertUploadWithinPathLimits,
    assertUploadWithinColumnLimits,
    readUploadColumnContext,
    type ResolveUploadConstraints,
    type ResolveUploadPathConstraints
} from "./column-limits";

/** Metadata for an in-progress resumable upload. */
interface TusUpload {
    id: string;
    /** Total declared size in bytes. */
    size: number;
    /** TUS metadata parsed from the creation request. */
    metadata: Record<string, string>;
    /** Timestamp of creation (epoch ms). */
    createdAt: number;
    /** Absolute path to the temp file on disk. */
    filePath: string;
    /**
     * Target bucket, canonicalized at creation, or undefined when the upload
     * named none. Same discipline as {@link TusUpload.key}: resolved once, and
     * both what the hook was shown and what `finalize` writes to.
     */
    bucket?: string;
    /**
     * Target storage source, resolved at creation.
     *
     * It used to be resolved twice from two different places — the route asked
     * the hook about `?storageId` from the query string while `finalize` wrote
     * to `metadata.storageId` from the header — so one request could obtain
     * approval for one source and deliver the bytes to another.
     */
    storageId?: string;
    /**
     * The canonical key this upload will be written to.
     *
     * Resolved once, at creation, and never re-derived: it is both what the
     * authorize hook was shown and what `finalize` passes to `putObject`. It
     * used to be neither — the hook saw a sanitized `metadata.key` while
     * `finalize` used the raw header value with its own chain of fallbacks, so
     * the two were different strings by construction and no fix to the
     * sanitizer could have brought them together.
     */
    key: string;
    /**
     * The content type the object is stored with, resolved at creation. Same
     * discipline as {@link TusUpload.key}: the column limits judged this
     * value, so `finalize` writes this value and does not re-derive it.
     */
    contentType?: string;
    /** Whether the upload has been fully received and finalized. */
    completed: boolean;
    /**
     * A PATCH is being received for this upload.
     *
     * The offset is checked before the body is read and the chunk written
     * after, so two PATCHes at the same offset — a client re-sending a chunk
     * whose first attempt stalled, which is the retry TUS clients make — both
     * passed the check and both landed. The file was stored with the chunk
     * twice and the upload reported success.
     */
    receiving?: boolean;
    /**
     * Who created the upload.
     *
     * Kept because a resumable upload finishes on a later request than the one
     * that authorized it — often a much later one — and a storage trigger asking
     * "who uploaded this?" must be answered with the principal that was checked,
     * not with whoever happened to send the final chunk.
     */
    user?: { uid: string; email?: string; roles?: string[] } | null;
}

/** Maximum upload size: 5 GB. */
const MAX_UPLOAD_SIZE = 5 * 1024 * 1024 * 1024;

/**
 * The header a resumable upload's last `PATCH` answers with the stored object
 * in — `{ key, bucket, storageUrl }`, the `data` of `POST /upload`, as
 * URI-encoded JSON — so a client gets from the resumable path what it gets
 * from the multipart one. `create` answers it with `on-complete`, which tells
 * a client this server will, before it sends a byte.
 */
export const UPLOAD_RESULT_HEADER = "Corabase-Upload-Result";

/**
 * {@link UPLOAD_RESULT_HEADER} before the rename to Corabase, sent alongside it
 * so a client from before the rename still gets the stored object.
 */
export const LEGACY_UPLOAD_RESULT_HEADER = "Rebase-Upload-Result";

/** The stored-object header under both of its names. */
function uploadResultHeaders(value: string): Record<string, string> {
    return { [UPLOAD_RESULT_HEADER]: value, [LEGACY_UPLOAD_RESULT_HEADER]: value };
}

/** `Upload-Metadata` entries carrying the object's custom metadata, as `metadata_<name>` form fields do on `POST /upload`. */
const CUSTOM_METADATA_PREFIX = "metadata_";

/** The custom metadata an upload carries, as `POST /upload` collects it from its form. */
function customMetadataOf(metadata: Record<string, string>): Record<string, unknown> | undefined {
    const custom: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(metadata)) {
        if (name.startsWith(CUSTOM_METADATA_PREFIX)) custom[name.slice(CUSTOM_METADATA_PREFIX.length)] = value;
    }
    return Object.keys(custom).length > 0 ? custom : undefined;
}

/** Stale upload expiry: 24 hours. */
const UPLOAD_EXPIRY_MS = 24 * 60 * 60 * 1000;

/**
 * What an upload id looks like: the `randomUUID()` `create` hands out.
 *
 * An id names files in the upload directory, so one that is anything else —
 * `../x`, an absolute path — is refused before it reaches a path.
 */
const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** What is kept on disk about an upload, beside its bytes. */
type StoredTusUpload = Omit<TusUpload, "completed" | "receiving" | "filePath">;

/** A stored upload record, or `null` when the JSON is not one this handler wrote. */
function storedUploadOf(value: unknown, id: string): StoredTusUpload | null {
    if (typeof value !== "object" || value === null) return null;
    const record: Record<string, unknown> = { ...value };
    const optionalString = (field: unknown) => field === undefined || typeof field === "string";
    if (
        record.id !== id ||
        typeof record.size !== "number" ||
        typeof record.createdAt !== "number" ||
        typeof record.key !== "string" ||
        typeof record.metadata !== "object" || record.metadata === null ||
        !optionalString(record.bucket) || !optionalString(record.storageId) || !optionalString(record.contentType)
    ) {
        return null;
    }
    const metadata: Record<string, string> = {};
    for (const [name, field] of Object.entries(record.metadata)) {
        if (typeof field === "string") metadata[name] = field;
    }
    const user = record.user;
    let storedUser: TusUpload["user"] = null;
    if (typeof user === "object" && user !== null && "uid" in user && typeof user.uid === "string") {
        storedUser = {
            uid: user.uid,
            ...("email" in user && typeof user.email === "string" ? { email: user.email } : {}),
            ...("roles" in user && Array.isArray(user.roles) ? { roles: user.roles.filter((r): r is string => typeof r === "string") } : {})
        };
    }
    return {
        id,
        size: record.size,
        createdAt: record.createdAt,
        key: record.key,
        metadata,
        ...(typeof record.bucket === "string" ? { bucket: record.bucket } : {}),
        ...(typeof record.storageId === "string" ? { storageId: record.storageId } : {}),
        ...(typeof record.contentType === "string" ? { contentType: record.contentType } : {}),
        user: storedUser
    };
}

/**
 * TUS resumable upload handler.
 *
 * Each instance manages uploads for a single storage root. The
 * `storageController` is used to finalize completed uploads by
 * calling `putObject`.
 *
 * An upload lives in the upload directory, not in this process: its bytes in
 * `<id>`, and what `create` decided about it in `<id>.json` beside them. Its
 * offset is the length of the bytes file. So a restart — a rolling deploy —
 * resumes an upload where it stopped instead of sending the client back to
 * byte 0, and every process that shares the directory (one volume at
 * `STORAGE_PATH`) serves every upload. The map below only remembers records
 * already read.
 */
export class TusHandler {
    /**
     * Upload records this process has read or written, by id. A cache of the
     * `<id>.json` files: it never holds the offset (the bytes file's length
     * does), and an upload another process finished or cancelled is noticed
     * when its bytes file is gone.
     */
    private uploads = new Map<string, TusUpload>();
    private tusDir: string;
    private cleanupTimer?: ReturnType<typeof setInterval>;

    constructor(
        storageBaseDir: string,
        private storageController?: StorageController,
        private storageRegistry?: StorageRegistry,
        /**
         * Per-object authorization, applied to the resumable path too.
         *
         * TUS is a second way to write an object, so a hook enforced only on
         * `POST /upload` would leave the door it was added to close standing
         * open. The target key lives in the `Upload-Metadata` header, which
         * only this class parses — hence the injection rather than a check in
         * the route. Rejects by throwing.
         *
         * Every routing value the write will use is passed in, because the hook
         * can only answer for the destination it is told about.
         */
        private authorizeUpload?: (c: Context, key: string, bucket: string, storageId?: string) => Promise<void>,
        /**
         * Called once the bytes are stored, so storage triggers fire for the
         * resumable path too. A trigger wired only to `POST /upload` would miss
         * exactly the uploads big enough to be worth reacting to.
         *
         * Never throws: the dispatcher swallows handler errors, because the
         * object is already written and failing here would tell the client to
         * repeat a write that succeeded.
         */
        private onFinalized?: (event: {
            key: string;
            bucket?: string;
            storageId?: string;
            size: number;
            contentType?: string;
            user?: { uid: string; email?: string; roles?: string[] } | null;
        }) => Promise<void>,
        /**
         * The storage configuration's own `maxFileSize`.
         *
         * `POST /upload` enforces it; this path did not, so the resumable route
         * was a way around a limit the deployment had set — 5 GB regardless of
         * what the controller was configured to accept, and the controller's
         * own check only ran at finalize, after every byte had been received
         * and written to disk. Told up front, the refusal costs one request
         * instead of an hour of the customer's bandwidth.
         */
        private maxFileSize?: number,
        /**
         * The destination storage column's own `maxBytes` / `accept`.
         *
         * Read from `Upload-Metadata` (`collection` and `property`), which is
         * where a resumable upload carries everything else about its
         * destination. Checked at `create`, from the declared `Upload-Length`
         * and the metadata's content type, so a file the column will not
         * accept is refused before the first chunk rather than after the last.
         */
        private uploadConstraints?: ResolveUploadConstraints,
        /**
         * The limits of the storage columns whose path the upload's key
         * falls in — checked whether or not the upload names a column, as
         * `POST /upload` checks them.
         */
        private uploadPathConstraints?: ResolveUploadPathConstraints
    ) {
        this.tusDir = join(storageBaseDir, ".tus-uploads");
    }

    /** Ensure the temp directory exists. */
    private async ensureDir(): Promise<void> {
        if (!existsSync(this.tusDir)) {
            await mkdir(this.tusDir, { recursive: true });
        }
    }

    /** Start periodic cleanup of stale uploads. */
    startCleanup(): void {
        if (this.cleanupTimer) return;
        this.cleanupTimer = setInterval(() => {
            void this.cleanupStale();
        }, 60_000); // every minute
        // A sweeper is not a reason for the process to stay alive: unref'd, it
        // runs while there is work and never holds the event loop open. It used
        // to, so every `createStorageRoutes()` in a test run left Node running
        // after the last assertion.
        this.cleanupTimer.unref?.();
    }

    /**
     * Remove uploads created more than {@link UPLOAD_EXPIRY_MS} ago.
     *
     * From the directory rather than from this process's memory, so an upload
     * a crashed or replaced process abandoned is collected too. A record is
     * written once, at creation, so its file's mtime is when the upload began;
     * a bytes file with no record (left by an earlier version) is judged by
     * its own.
     */
    private async cleanupStale(): Promise<void> {
        let names: string[];
        try {
            names = await readdir(this.tusDir);
        } catch {
            return;
        }
        const now = Date.now();
        const records = new Set(names.filter(name => name.endsWith(".json")).map(name => name.slice(0, -".json".length)));
        for (const name of names) {
            const id = name.endsWith(".json") ? name.slice(0, -".json".length) : name;
            if (!UPLOAD_ID.test(id) || (!name.endsWith(".json") && records.has(id))) continue;
            try {
                const { mtimeMs } = await stat(join(this.tusDir, name));
                if (now - mtimeMs <= UPLOAD_EXPIRY_MS || this.uploads.get(id)?.completed) continue;
            } catch {
                continue;
            }
            await this.forget(id);
        }
    }

    /** The upload's bytes and record, gone; from every process, since they are files. */
    private async forget(id: string): Promise<void> {
        this.uploads.delete(id);
        try { await unlink(join(this.tusDir, id)); } catch { /* ok */ }
        try { await unlink(join(this.tusDir, `${id}.json`)); } catch { /* ok */ }
    }

    // -----------------------------------------------------------------------
    // TUS Metadata Parsing
    // -----------------------------------------------------------------------

    /**
     * Parse the `Upload-Metadata` header.
     *
     * Format: `key base64value,key2 base64value2`
     */
    private parseMetadata(header: string): Record<string, string> {
        const metadata: Record<string, string> = {};
        if (!header) return metadata;
        for (const pair of header.split(",")) {
            const trimmed = pair.trim();
            const spaceIdx = trimmed.indexOf(" ");
            if (spaceIdx === -1) {
                metadata[trimmed] = "";
            } else {
                const key = trimmed.substring(0, spaceIdx);
                const value = Buffer.from(trimmed.substring(spaceIdx + 1), "base64").toString("utf-8");
                metadata[key] = value;
            }
        }
        return metadata;
    }

    // -----------------------------------------------------------------------
    // Protocol Endpoints
    // -----------------------------------------------------------------------

    /** The controller an upload to this storage source is written to. */
    private targetFor(storageId: string | undefined): StorageController | undefined {
        return this.storageRegistry ? this.storageRegistry.get(storageId) : this.storageController;
    }

    /**
     * The largest upload this source takes: the source's own limit, under the
     * deployment's and the protocol ceiling. One function for what `OPTIONS`
     * advertises and what `create` enforces, which used to be 5 GB and 50 MB.
     */
    private limitFor(target: StorageController | undefined): number {
        return Math.min(
            MAX_UPLOAD_SIZE,
            this.maxFileSize ?? MAX_UPLOAD_SIZE,
            target?.maxFileSize?.() ?? MAX_UPLOAD_SIZE
        );
    }

    /**
     * `OPTIONS /tus` — TUS capability discovery.
     *
     * `Tus-Max-Size` is the limit `create` holds this source to, for the source
     * named by `?storageId` (the default one otherwise).
     */
    options(c?: Context): Response {
        const storageId = c?.req.query("storageId") || undefined;
        return new Response(null, {
            status: 204,
            headers: {
                "Tus-Resumable": "1.0.0",
                "Tus-Version": "1.0.0",
                "Tus-Extension": "creation,termination",
                "Tus-Max-Size": String(this.limitFor(this.targetFor(storageId)))
            }
        });
    }

    /** `POST /tus` — Create a new upload. */
    async create(c: Context): Promise<Response> {
        await this.ensureDir();

        const uploadLengthHeader = c.req.header("Upload-Length");
        if (!uploadLengthHeader) {
            throw ApiError.badRequest("Upload-Length header is required");
        }

        const uploadLength = parseInt(uploadLengthHeader, 10);
        if (Number.isNaN(uploadLength) || uploadLength <= 0) {
            throw ApiError.badRequest("Invalid Upload-Length");
        }

        const metadata = this.parseMetadata(c.req.header("Upload-Metadata") || "");

        // The type the object will be stored with, resolved once and carried
        // on the upload like the key is. The metadata can name it twice —
        // `contentType`, and tus-js-client's `filetype` — and the check below
        // used to prefer one while `finalize` stored the other, so a column
        // that accepts only images judged `image/png` and stored `text/html`.
        const contentType = metadata.contentType || metadata.filetype || undefined;

        // The column's own limits, judged from the declared length and the
        // metadata's filename/type — before a single chunk is accepted. The
        // controller's own check runs at finalize, which is an hour of the
        // customer's bandwidth too late.
        const uploadContext = readUploadColumnContext(metadata);
        if (uploadContext && this.uploadConstraints) {
            assertUploadWithinColumnLimits(
                this.uploadConstraints(uploadContext.table, uploadContext.column),
                {
                    size: uploadLength,
                    type: contentType,
                    name: metadata.filename || metadata.key
                }
            );
        }

        const id = randomUUID();

        // Resolve the destination ONCE, here, and carry it on the upload.
        // Everything downstream — the authorize call below, `finalize` — reads
        // this field rather than re-deriving from `metadata`.
        //
        // The `id` fallback (an upload that names no key at all) is resolved
        // here too, so the hook is asked about the key that will actually be
        // written instead of the empty string it used to see.
        //
        // The same check `POST /upload` applies, from the same module, so the
        // resumable route refuses what the multipart one refuses — the
        // reserved rendition prefix included.
        const key = canonicalKeyOrBadRequest(metadata.key || metadata.filename || "") || id;

        // The other two routing values, resolved here and stored on the upload
        // for the same reason the key is: `finalize` must not be able to reach
        // a destination the hook below was not asked about. The header wins
        // over the query string for `storageId` because the header is what
        // `finalize` has always used — now the hook is asked about it too.
        let bucket = canonicalBucketOrBadRequest(metadata.bucket);
        const storageId = metadata.storageId || c.req.query("storageId") || undefined;

        // No source named, and no default one to write to: refused per request,
        // as `POST /upload` refuses it, rather than after every byte is in.
        if (
            this.storageRegistry &&
            canonicalStorageId(storageId) === DEFAULT_STORAGE_SOURCE_KEY &&
            !this.storageRegistry.has(DEFAULT_STORAGE_SOURCE_KEY)
        ) {
            throw noDefaultStorageSourceError(this.storageRegistry.list());
        }

        // Refuse an unknown source now, while the request is cheap. `finalize`
        // resolves the controller again and would refuse there too, but that is
        // after the client has uploaded every byte — and before this check the
        // resolution silently fell back to the default source, so the hook was
        // asked about one bucket and the object landed in another.
        //
        // A backend with no registry has one source, the default one, so any
        // other name is unknown there too — as the REST routes answer it.
        // Honouring it would ask the hook about that source and write the
        // bytes to the one controller there is.
        const knownSources = this.storageRegistry ? this.storageRegistry.list() : [DEFAULT_STORAGE_SOURCE_KEY];
        if (storageId !== undefined && !knownSources.includes(canonicalStorageId(storageId))) {
            throw new ApiError(
                400,
                "UNKNOWN_STORAGE_SOURCE",
                `Unknown storage source "${storageId}". ` +
                `Available: ${knownSources.map((k) => `"${k}"`).join(", ") || "(none)"}.`,
                undefined,
                true
            );
        }

        // The bucket, held to what the destination serves — the check
        // `POST /upload` makes, from the same module. On an object store the
        // name goes to the provider as given, so a bucket checked only for its
        // shape was any bucket the deployment's credentials reach.
        const target = this.targetFor(storageId);
        if (target) {
            bucket = writableBucketOrRefuse(bucket, target, knownSources);
            // Refused before the first chunk, not by the controller at finalize.
            if (target instanceof LocalStorageController) refuseLocalReservedKey(key);
        }

        if (this.uploadPathConstraints) {
            assertUploadWithinPathLimits(
                this.uploadPathConstraints(canonicalStorageId(storageId), key),
                { size: uploadLength, type: contentType, name: metadata.filename || metadata.key }
            );
        }

        // The destination source's own limit — the number `OPTIONS` advertised
        // for it — refused here, before the first chunk, rather than by the
        // controller at finalize, after the last.
        const limit = this.limitFor(target);
        if (uploadLength > limit) {
            throw new ApiError(
                413,
                "PAYLOAD_TOO_LARGE",
                `Upload-Length exceeds maximum of ${limit} bytes`,
                { maxFileSize: limit, size: uploadLength }
            );
        }

        // Gate before any temp file exists, so a denied upload leaves nothing
        // behind to resume.
        if (this.authorizeUpload) {
            await this.authorizeUpload(c, key, bucket || "default", storageId);
        }

        const filePath = join(this.tusDir, id);

        const upload: TusUpload = {
            id,
            size: uploadLength,
            metadata,
            createdAt: Date.now(),
            filePath,
            bucket,
            storageId,
            key,
            contentType,
            completed: false,
            user: triggerUser(c.get("user"))
        };

        // The bytes file first, empty, then the record: a record always has
        // its bytes beside it, so whoever reads one can resume from it.
        await writeFile(filePath, Buffer.alloc(0));
        const record: StoredTusUpload = {
            id,
            size: upload.size,
            metadata: upload.metadata,
            createdAt: upload.createdAt,
            key: upload.key,
            ...(bucket !== undefined ? { bucket } : {}),
            ...(storageId !== undefined ? { storageId } : {}),
            ...(contentType !== undefined ? { contentType } : {}),
            user: upload.user
        };
        await writeFile(join(this.tusDir, `${id}.json`), JSON.stringify(record), { flag: "wx" });
        this.uploads.set(id, upload);

        // A path, not an absolute URL. The origin this process would put in
        // one is the socket's: `@hono/node-server` reads the scheme from
        // `socket.encrypted`, so behind a TLS-terminating proxy — Cloud Run, an
        // ingress, a load balancer, Corabase Cloud — it is `http`, and every PATCH
        // from an HTTPS page went to a mixed-content URL the browser blocks.
        // The protocol allows a relative Location and every TUS client resolves
        // it against the endpoint it called, which is the one origin no proxy
        // can get wrong. It trusts no forwarded header to be so.
        const location = `${new URL(c.req.url).pathname}/${id}`;

        return new Response(null, {
            status: 201,
            headers: {
                Location: location,
                "Tus-Resumable": "1.0.0",
                "Upload-Offset": "0",
                [UPLOAD_RESULT_HEADER]: "on-complete",
                [LEGACY_UPLOAD_RESULT_HEADER]: "on-complete"
            }
        });
    }

    /**
     * The upload with this id, if it belongs to the caller.
     *
     * An upload id is the only thing HEAD, PATCH and DELETE ever checked, which
     * made it a bearer token — and it is one that travels in a `Location`
     * header, gets logged by proxies, and is held by the client for as long as
     * the upload takes to resume. Anyone who came by one could read the
     * progress of someone else's upload, finish it with their own bytes under
     * the key the owner was authorized for, or cancel it.
     *
     * A mismatch is 404, not 403: whether an id exists is not something a
     * caller who does not own it should be able to learn.
     *
     * An upload created by an anonymous caller has no owner, and is reachable
     * by anonymous callers — that is the same open door `requireAuth: false`
     * already opens on every other storage route, and narrowing it here would
     * break the resumable path on public sites while changing nothing about
     * the rest.
     */
    private async ownedUpload(c: Context, id: string): Promise<TusUpload> {
        const upload = await this.lookup(id);
        if (!upload) {
            throw ApiError.notFound("Upload not found");
        }

        const caller = c.get("user") as { uid?: string; roles?: string[] } | undefined;
        const owner = upload.user?.uid;
        if (owner === undefined || owner === null) return upload;
        if (caller?.uid === owner) return upload;
        // Administrators keep operational access — cancelling a stuck upload
        // is a real support action — and the platform's own identity is one
        // (`SERVICE_IDENTITY`, roles ["admin"]). Not a uid of "service": any
        // auth adapter can hand that out, and it used to reach every upload.
        if ((caller?.roles ?? []).includes("admin")) return upload;

        throw ApiError.notFound("Upload not found");
    }

    /**
     * The upload with this id: from this process's memory, or from its record
     * in the upload directory — written by another process sharing it, or by
     * this one before a restart. `null` when there is no such upload.
     */
    private async lookup(id: string): Promise<TusUpload | null> {
        if (!UPLOAD_ID.test(id)) return null;
        const known = this.uploads.get(id);
        if (known) return known;

        let stored: StoredTusUpload | null;
        try {
            stored = storedUploadOf(JSON.parse(await readFile(join(this.tusDir, `${id}.json`), "utf-8")), id);
        } catch {
            return null;
        }
        if (!stored) return null;
        const upload: TusUpload = { ...stored, filePath: join(this.tusDir, id), completed: false };
        this.uploads.set(id, upload);
        return upload;
    }

    /**
     * Bytes received so far: the length of the bytes file. `null` when it is
     * gone — finished or cancelled by another process — and then this one
     * forgets the upload too.
     */
    private async offsetOf(upload: TusUpload): Promise<number | null> {
        try {
            return (await stat(upload.filePath)).size;
        } catch {
            this.uploads.delete(upload.id);
            return null;
        }
    }

    /** `HEAD /tus/:id` — Query upload progress. */
    async head(c: Context, id: string): Promise<Response> {
        const upload = await this.ownedUpload(c, id);
        const offset = await this.offsetOf(upload);
        if (offset === null) throw ApiError.notFound("Upload not found");

        return new Response(null, {
            status: 200,
            headers: {
                "Tus-Resumable": "1.0.0",
                "Upload-Offset": String(offset),
                "Upload-Length": String(upload.size),
                "Cache-Control": "no-store"
            }
        });
    }

    /** `PATCH /tus/:id` — Write one chunk of an upload, at its offset. */
    async patch(c: Context, id: string): Promise<Response> {
        const upload = await this.ownedUpload(c, id);
        if (upload.completed) {
            throw ApiError.badRequest("Upload already completed");
        }

        // One chunk at a time. A second PATCH while one is being received is
        // refused rather than queued: it is almost always the client's retry of
        // the very chunk in flight, and whichever of the two finishes first
        // decides the offset the other would have to be written at. 423 is what
        // tusd answers here, and what tus-js-client backs off and retries on.
        if (upload.receiving) {
            throw new ApiError(
                423,
                "UPLOAD_LOCKED",
                "Another chunk of this upload is being received. Ask for its offset (HEAD) and resume from there."
            );
        }
        upload.receiving = true;

        try {
            // Validate offset
            const offsetHeader = c.req.header("Upload-Offset");
            if (!offsetHeader) {
                throw ApiError.badRequest("Upload-Offset header is required");
            }
            const offset = parseInt(offsetHeader, 10);
            const received = await this.offsetOf(upload);
            if (received === null) {
                throw ApiError.notFound("Upload not found");
            }
            if (offset !== received) {
                throw ApiError.conflict("Offset mismatch");
            }

            // Validate content type
            const contentType = c.req.header("Content-Type");
            if (contentType !== "application/offset+octet-stream") {
                throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/offset+octet-stream");
            }

            // Read chunk
            const body = await c.req.arrayBuffer();
            const chunk = Buffer.from(body);

            // The upload may have been cancelled while the body arrived.
            if (this.uploads.get(id) !== upload) {
                throw ApiError.notFound("Upload not found");
            }

            // Prevent overrun
            if (offset + chunk.length > upload.size) {
                throw new ApiError(413, "PAYLOAD_TOO_LARGE", "Chunk exceeds declared Upload-Length");
            }

            // At the offset the client declared and the check above held it
            // to — not appended wherever the file happens to end. The two are
            // the same while the lock holds; written positionally, a temp file
            // that disagrees with the bookkeeping is overwritten rather than
            // extended.
            let fh;
            try {
                fh = await open(upload.filePath, "r+");
            } catch {
                // Finished or cancelled by another process meanwhile.
                this.uploads.delete(upload.id);
                throw ApiError.notFound("Upload not found");
            }
            try {
                await fh.write(chunk, 0, chunk.length, offset);
                await fh.truncate(offset + chunk.length);
            } finally {
                await fh.close();
            }
            const nextOffset = offset + chunk.length;

            // Finalize if complete
            const stored = nextOffset >= upload.size ? await this.finalize(upload) : undefined;

            return new Response(null, {
                status: 204,
                headers: {
                    "Tus-Resumable": "1.0.0",
                    "Upload-Offset": String(nextOffset),
                    ...(stored ? uploadResultHeaders(encodeURIComponent(JSON.stringify(stored))) : {})
                }
            });
        } finally {
            upload.receiving = false;
        }
    }

    /** `DELETE /tus/:id` — Cancel and remove an upload. */
    async delete(c: Context, id: string): Promise<Response> {
        const upload = await this.ownedUpload(c, id);

        await this.forget(upload.id);

        return new Response(null, {
            status: 204,
            headers: { "Tus-Resumable": "1.0.0" }
        });
    }

    // -----------------------------------------------------------------------
    // Finalization
    // -----------------------------------------------------------------------

    /**
     * Move a fully-received upload into the storage controller.
     *
     * Everything here used to be best-effort: no controller warned and
     * returned, a failing `putObject` was caught and logged, and either way the
     * `PATCH` that carried the last chunk answered `204` with
     * `Upload-Offset: <size>` — which in TUS is the server saying "I have your
     * file". The object did not exist. For the one operation a user can spend
     * minutes on, the failure mode was silent data loss with a success code.
     *
     * `completed` is now set only once the bytes are stored, and that matters
     * twice over: a "completed" upload is refused a retry (`patch` answers
     * "Upload already completed") and is skipped by the stale sweeper, so
     * marking it up front both locked the client out of retrying and leaked the
     * temp file forever. Left false, a client that retries sends an empty chunk
     * at `offset === size`, which lands straight back here.
     */
    private async finalize(upload: TusUpload): Promise<UploadFileResult> {
        // Resolve the target controller from the storage source decided — and
        // authorized — in `create`. Reading `upload.metadata.storageId` here
        // instead is how the hook's answer and the write came apart.
        const storageId = upload.storageId;
        let targetController = this.storageController;
        if (this.storageRegistry) {
            try {
                targetController = storageId
                    ? this.storageRegistry.getOrDefault(storageId)
                    : this.storageRegistry.getDefault();
            } catch (err) {
                // `create` already refused an unknown source, so reaching this
                // means the registry changed under a resumable upload. Fall
                // into the "nothing to write to" branch below rather than
                // letting it surface as a 500 — and never into another bucket.
                if (!(err instanceof UnknownStorageSourceError)) throw err;
                targetController = undefined;
            }
        }

        if (!targetController) {
            logger.error(
                "[TUS] Upload received but no StorageController is configured — nothing can be written",
                { uploadId: upload.id, storageId }
            );
            throw new ApiError(
                503,
                "STORAGE_NOT_CONFIGURED",
                storageId
                    ? `Storage source "${storageId}" is not configured on this server, so the upload cannot be stored.`
                    : "No storage is configured on this server, so the upload cannot be stored."
            );
        }

        try {
            // `openAsBlob` hands back a Blob backed by the file on disk rather
            // than a copy of it in the heap, and the built-in controllers write
            // from it a chunk (or a multipart part) at a time. `readFile` was
            // the whole upload in memory at once — up to the protocol's 5 GB
            // ceiling, on a process whose container limit is a fraction of
            // that. It lives on `fs`, not `fs/promises`: looked up there it was
            // never found, and every finalize took the `readFile` fallback.
            const blob = await openAsBlob(upload.filePath);
            // `upload.key` and nothing else. The fallback chain that used to
            // live here (`|| metadata.filename || id`) is what let the write
            // land somewhere the hook was never asked about; the destination is
            // decided in `create`, where it is authorized.
            const fileName = upload.key;
            const mimeType = upload.contentType || "application/octet-stream";

            const file = new File([blob], fileName, { type: mimeType });

            const stored = await targetController.putObject({
                file,
                key: fileName,
                // The object's custom metadata, from `metadata_<name>` entries,
                // as `POST /upload` takes it from `metadata_<name>` fields.
                metadata: customMetadataOf(upload.metadata),
                bucket: upload.bucket
            });

            // Stored: only now is the upload complete, and only now are the
            // bytes file and the record redundant.
            upload.completed = true;
            await this.forget(upload.id);

            logger.info(`[TUS] Upload ${upload.id} finalized → ${fileName}`, storageId ? { storageId } : {});

            // After the bookkeeping, not before: a trigger that inspects the
            // object must find it there, and a trigger that is slow must not
            // hold the temp file open.
            await this.onFinalized?.({
                key: fileName,
                bucket: upload.bucket,
                storageId,
                size: upload.size,
                contentType: mimeType,
                user: upload.user
            });
            return stored;
        } catch (err) {
            logger.error(`[TUS] Failed to finalize upload ${upload.id}`, { error: err });
            // The bytes stay on disk and the upload stays incomplete, so a
            // retry can re-run this. Answering 204 here told the client its
            // file was safe when the store had refused it — a full bucket,
            // expired credentials and a deleted bucket all looked like success.
            if (err instanceof ApiError) throw err;
            throw new ApiError(
                502,
                "STORAGE_WRITE_FAILED",
                `Upload ${upload.id} was received but could not be stored: ` +
                (err instanceof Error ? err.message : String(err))
            );
        }
    }
}
