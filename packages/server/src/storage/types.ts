/**
 * Storage configuration and types for Corabase backend
 */

import { StorageSource, UploadFileProps, UploadFileResult, DownloadConfig, DownloadMetadata, StorageListResult, StorageReference } from "@corabase/types";
import type { PutObjectStreamProps, PutObjectStreamResult, StoredObjectInfo, StoredObjectRange, StoredObjectStream } from "@corabase/types";

/**
 * Local filesystem storage configuration
 */
export interface LocalStorageConfig {
    type: "local";
    /** Base directory for file storage (e.g., './uploads') */
    basePath: string;
    /** Maximum file size in bytes (default: 50MB) */
    maxFileSize?: number;
    /** Allowed MIME types (if not set, all types allowed) */
    allowedMimeTypes?: string[];
    /** Base URL for generating download URLs (default: auto-detected from request) */
    baseUrl?: string;
    /**
     * Set when this local backend stands in for an object store the source
     * declared and nothing bound — `bucket("media", { engine: "s3" })` with no
     * `S3_BUCKET__MEDIA` in a development process. Names the engine it stands
     * in for, so boot can say so and `corabase status` can show it. Never set in
     * production, where an unbound object store stays unbound.
     */
    standsInFor?: string;
    /**
     * Set when nothing chose this backend: no `STORAGE_TYPE` and no declared
     * engine, so local disk is only the default a source falls back to.
     * Production drops a local backend either way. This only decides how that
     * is reported: an implicit default being dropped means the project uses no
     * storage, which is not a misconfiguration.
     */
    implicit?: boolean;
}

/**
 * S3-compatible storage configuration (works with AWS S3 and MinIO)
 */
export interface S3StorageConfig {
    type: "s3";
    /** S3 bucket name */
    bucket: string;
    /** AWS region (e.g., 'us-east-1') */
    region?: string;
    /** Custom endpoint URL (required for MinIO, Cloudflare R2, Hetzner Object Storage) */
    endpoint?: string;
    /** AWS access key ID */
    accessKeyId: string;
    /** AWS secret access key */
    secretAccessKey: string;
    /** Use path-style URLs (required for MinIO) */
    forcePathStyle?: boolean;
    /** Maximum file size in bytes (default: 50MB) */
    maxFileSize?: number;
    /** Allowed MIME types (if not set, all types allowed) */
    allowedMimeTypes?: string[];
}

/**
 * Google Cloud Storage configuration (works with GCS and Firebase Storage)
 */
export interface GCSStorageConfig {
    type: "gcs";
    /** GCS bucket name (e.g. "my-project.appspot.com" for Firebase Storage) */
    bucket: string;
    /** GCP project ID (optional, auto-detected from credentials) */
    projectId?: string;
    /** Path to service account JSON key file */
    keyFilename?: string;
    /** Service account credentials object (alternative to keyFilename) */
    credentials?: { client_email: string; private_key: string; project_id?: string };
    /** Maximum file size in bytes (default: 50MB) */
    maxFileSize?: number;
    /** Allowed MIME types */
    allowedMimeTypes?: string[];
}

/**
 * Platform-managed storage: a prefix the hosting platform owns, reached over
 * presigned URLs its storage broker signs. The process holds no object-store
 * credential. See `PlatformStorageController`.
 *
 * Set by the platform, not by hand: `STORAGE_TYPE=platform` with
 * `STORAGE_BROKER_URL`, `STORAGE_BROKER_PROJECT` and the deployment's own
 * `CORABASE_SERVICE_KEY`.
 */
export interface PlatformStorageConfig {
    type: "platform";
    /** The broker's origin, e.g. `https://control.rebase.website`. */
    brokerUrl: string;
    /** The project the broker signs for. */
    projectId: string;
    /** This deployment's service key, which the broker accepts for `projectId` only. */
    serviceKey: string;
    /** The storage source, as the platform names it (`(default)`, `media`, …). */
    source: string;
    /** Maximum file size in bytes (default: 50MB) */
    maxFileSize?: number;
    /** Allowed MIME types (if not set, all types allowed) */
    allowedMimeTypes?: string[];
}

/**
 * Storage configuration — local filesystem, S3-compatible, or Google Cloud Storage.
 *
 * **Built-in providers:**
 * - `local` — Zero-config filesystem storage. Great for dev and single-server deployments (Hetzner, bare metal).
 * - `s3` — Any S3-compatible provider. AWS S3, Cloudflare R2, MinIO, Hetzner Object Storage,
 *           Backblaze B2, DigitalOcean Spaces, and even GCS (via its S3-compatible interoperability API).
 * - `gcs` — Native Google Cloud Storage / Firebase Storage via `@google-cloud/storage`.
 *
 * **Custom providers:**
 * For other cloud storage (Azure Blob, etc.), implement the `StorageController`
 * interface and pass the instance directly to the `storage` config.
 */
export type BackendStorageConfig = LocalStorageConfig | S3StorageConfig | GCSStorageConfig | PlatformStorageConfig;

/** What a storage request is trying to do to an object. */
export type {
    StorageOperation,
    StorageAuthorizeUser,
    StorageAuthorizeContext,
    StorageAuthorizeData,
    StorageAuthorize,
    PutObjectStreamProps,
    PutObjectStreamResult,
    StoredObjectInfo,
    StoredObjectRange,
    StoredObjectStream
} from "@corabase/types";

/**
 * How the server writes an object. See {@link StorageController.putObject}.
 */
export interface PutObjectOptions {
    /**
     * Hold this write to the controller's upload limits: `maxFileSize` and
     * `allowedMimeTypes`. Defaults to `true`.
     *
     * Those limits say what a user may upload. A write the server makes for
     * itself, such as a database backup, passes `false`. A dump is neither of
     * an allowed type nor, past a small database, under 50 MB. The upload
     * routes never pass it.
     */
    uploadLimits?: boolean;
}

/**
 * Storage controller interface for backend implementations
 */
export interface StorageController {
    /**
     * Upload an object.
     *
     * A write is held to the controller's upload limits — `maxFileSize` and
     * `allowedMimeTypes` — unless `options.uploadLimits` is `false`. Only the
     * server's own writes pass that; nothing a request sends reaches it.
     */
    putObject(props: UploadFileProps, options?: PutObjectOptions): Promise<UploadFileResult>;

    /**
     * Get a download URL (signed URL equivalent) for an object.
     *
     * For server-side code only: no route hands this URL to a client. A
     * client reads a private object through `/file/*` with the download
     * token `GET /metadata/*` mints. The built-in S3 and GCS controllers sign
     * it for an hour.
     */
    getSignedUrl(key: string, bucket?: string): Promise<DownloadConfig>;

    /**
     * Describe an object — size, type, custom metadata — without producing a
     * URL for it, or `null` when there is no such object.
     *
     * `GET /metadata/*` wants only this: the client builds its own `/file/*`
     * URL and spends the download token the route mints. Asking
     * `getSignedUrl` for it made every metadata read sign a URL nobody used,
     * and on GCS signing is not free — without a key file the client asks the
     * IAM Credentials API to sign, which needs `iam.serviceAccounts.signBlob`
     * on the runtime account itself. Cloud Run does not grant that, so every
     * private object answered 500 there.
     *
     * A controller that does not implement this keeps the old behaviour: the
     * route falls back to `getSignedUrl` and reads its `metadata`.
     */
    getMetadata?(key: string, bucket?: string): Promise<DownloadMetadata | null>;

    /**
     * Get object as a File
     */
    getObject(key: string, bucket?: string): Promise<File | null>;

    /**
     * Describe an object for serving it — its size, stored type and version —
     * without reading its bytes, or `null` when there is no such object.
     *
     * Optional, together with {@link getObjectStream}. A controller that has
     * both is served streamed: `GET /file/*` answers a `304`, a `416`, a `HEAD`
     * and a cached image rendition from this alone, and otherwise reads only
     * the bytes it sends — the requested range, a chunk at a time. One without
     * them is served through {@link getObject}, which holds the whole object in
     * memory for every request, a `Range` request for one megabyte included.
     */
    statObject?(key: string, bucket?: string): Promise<StoredObjectInfo | null>;

    /**
     * Read an object, or one byte range of it, as a stream, or `null` when
     * there is no such object. See {@link statObject}.
     *
     * The stream holds a file or a connection until it is read to the end or
     * cancelled, so a caller that decides not to read it must cancel it.
     */
    getObjectStream?(key: string, options?: { bucket?: string; range?: StoredObjectRange }): Promise<StoredObjectStream | null>;

    /**
     * Write an object from a stream, a chunk at a time, for bytes the server
     * has not got all of yet: a request body on its way through.
     *
     * Past `maxBytes` this rejects with {@link ObjectTooLargeError}, and on that
     * or any other failure no object appears at the key. `maxFileSize` and
     * `allowedMimeTypes` do not apply; `maxBytes` is the caller's own limit.
     *
     * The stream can be read only once, so unlike {@link putObject} a failed
     * attempt cannot be retried here. A caller that must survive one keeps its
     * own copy.
     */
    putObjectStream?(props: PutObjectStreamProps): Promise<PutObjectStreamResult>;

    /**
     * Delete an object
     */
    deleteObject(key: string, bucket?: string): Promise<void>;

    /**
     * List objects in a prefix
     */
    listObjects(prefix: string, options?: {
        bucket?: string;
        maxResults?: number;
        pageToken?: string;
    }): Promise<StorageListResult>;

    /**
     * Get the storage provider identifier.
     *
     * Built-in values are `'local'` and `'s3'`. Custom implementations
     * should return their own identifier (e.g. `'gcs'`, `'azure'`).
     */
    getType(): string;

    /**
     * The buckets this controller serves, if it knows.
     *
     * The `bucket` a request may name is not a free-text field: on S3 and GCS it
     * goes straight to the provider, so an unvalidated one addresses *any*
     * bucket the deployment's credentials can reach, and locally it names a
     * directory the framework would create on demand. Either way, a caller who
     * mistypes it gets "file not found" — the same answer as a missing object —
     * with nothing to say the bucket was the problem.
     *
     * So a controller that knows its buckets says so, and the routes refuse
     * anything else with `UNKNOWN_STORAGE_SOURCE` naming what is served. A
     * controller that does not implement this keeps the old behaviour and is
     * handed whatever the caller wrote — a custom implementation may address
     * buckets this framework has no way to enumerate.
     *
     * `"default"` is always among them: it is the logical name every route uses
     * when the caller names none, and each provider maps it to its own.
     */
    knownBuckets?(): string[];

    /**
     * Where this controller's default bucket physically is, as a string two
     * controllers return alike exactly when they store in the same place: a
     * resolved directory, an endpoint and bucket.
     *
     * Two sources declared over one bucket or directory are one store under
     * two names, and `corabase storage move --delete-source` between them found
     * every object "already there" — it is the same object — and deleted it
     * from both. A controller without this is found out by a probe object.
     */
    storageLocation?(): string;

    /**
     * The largest file this controller accepts, in bytes.
     *
     * Every door that takes a file reads it, so the number a client is told is
     * the number it is held to: the upload route checks it before anything is
     * stored, the resumable route checks it at creation — before the first
     * chunk rather than after the last — and advertises it as `Tus-Max-Size`,
     * and the server's upload body limit is the largest of them. A controller
     * that does not implement this is held to the deployment-wide limit alone.
     */
    maxFileSize?(): number;
}

/**
 * Default maximum file size (50MB)
 */
export const DEFAULT_MAX_FILE_SIZE = 50 * 1024 * 1024;

/**
 * Common image MIME types
 */
export const IMAGE_MIME_TYPES = [
    "image/jpeg",
    "image/png",
    "image/gif",
    "image/webp",
    "image/svg+xml",
    "image/bmp",
    "image/tiff"
];

/**
 * Common document MIME types
 */
export const DOCUMENT_MIME_TYPES = [
    "application/pdf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.ms-excel",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "application/vnd.ms-powerpoint",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "text/plain",
    "text/csv"
];
