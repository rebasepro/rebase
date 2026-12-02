import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
/**
 * One contract, three controllers.
 *
 * `StorageController` has three implementations and the routes treat them as
 * interchangeable. Every route test used to run against `LocalStorageController`
 * alone — the implementation that happened to work — so the other two could
 * break a promise the routes depend on and stay green:
 *
 *  - S3 and GCS built the object's `File` with no `lastModified`, so every read
 *    was a "new version": a fresh `ETag` per request, no 304 ever, a transform
 *    cache that never hit, and — with the rendition cache on — a new object in
 *    the bucket for every image request.
 *  - On local disk, asking for a folder as if it were a file answered 500 with
 *    the internal error code; S3 and GCS answer 404.
 *  - With `includeBucketUrl`, the stored `s3://<bucket>/<key>` value could not
 *    be read back or deleted on S3 and GCS, only on local disk.
 *
 * The same assertions run against each controller: local for real, S3 and GCS
 * against in-process fakes of their SDK clients
 * (`helpers/fake-object-stores.ts`) that keep the SDK semantics these promises
 * rest on — fixed object versions, lexicographic paged listings, folder
 * markers that come back in their own listing. A promise that holds on one
 * controller and not another fails here, named by the controller it broke on.
 */
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { Hono } from "hono";
import { HonoEnv } from "../src/api/types";
import { errorHandler } from "../src/api/errors";
import { LocalStorageController } from "../src/storage/LocalStorageController";
import { S3StorageController } from "../src/storage/S3StorageController";
import { GCSStorageController } from "../src/storage/GCSStorageController";
import { createStorageRoutes } from "../src/storage/routes";
import { ObjectTooLargeError } from "../src/storage/streams";
import { RENDITION_PREFIX } from "../src/storage/rendition-cache";
import type { StorageController } from "../src/storage/types";
import { configureJwt } from "../src/auth/jwt";
import { createTransport } from "../../client/src/transport";
import { createStorage } from "../../client/src/storage";
import { s3World, gcsWorld } from "./helpers/fake-object-stores";
import { PlatformStorageController } from "../src/storage/PlatformStorageController";
import { createPlatformWorld, PLATFORM_BROKER, PLATFORM_KEY, PLATFORM_PROJECT } from "./helpers/fake-platform-store";

// Only the client that sends commands is replaced; the command classes are the
// real ones, so the controllers build exactly the requests they build in
// production.
jest.mock("@aws-sdk/client-s3", () => {
    const actual = jest.requireActual<Record<string, unknown>>("@aws-sdk/client-s3");
    const { FakeS3Client } = jest.requireActual<typeof import("./helpers/fake-object-stores")>("./helpers/fake-object-stores");
    return { ...actual, S3Client: FakeS3Client };
});
jest.mock("@aws-sdk/s3-request-presigner", () => ({
    getSignedUrl: jest.requireActual<typeof import("./helpers/fake-object-stores")>("./helpers/fake-object-stores").fakeS3Presign
}));
jest.mock("@google-cloud/storage", () => ({
    Storage: jest.requireActual<typeof import("./helpers/fake-object-stores")>("./helpers/fake-object-stores").FakeGcsStorage
}));

const S3_BUCKET = "acme-media";
const GCS_BUCKET = "acme-gcs";

type Kind = "local" | "s3" | "gcs" | "platform";

/** The platform broker and its store, in-process (helpers/fake-platform-store.ts). */
const platformWorld = createPlatformWorld();
const platformController = (limits: { maxFileSize?: number; allowedMimeTypes?: string[] } = {}) => {
    platformWorld.reset();
    return new PlatformStorageController(
        { type: "platform", brokerUrl: PLATFORM_BROKER, projectId: PLATFORM_PROJECT, serviceKey: PLATFORM_KEY, source: "(default)", ...limits },
        { fetch: platformWorld.fetch, now: platformWorld.now, sleep: async () => undefined }
    );
};

interface Harness {
    controller: StorageController;
    cleanup: () => Promise<void>;
}

async function harness(kind: Kind): Promise<Harness> {
    if (kind === "local") {
        const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "rebase-storage-contract-"));
        return {
            controller: new LocalStorageController({ type: "local", basePath: dir }),
            cleanup: () => fs.promises.rm(dir, { recursive: true, force: true })
        };
    }
    if (kind === "s3") {
        s3World.reset([S3_BUCKET]);
        return {
            controller: new S3StorageController({
                type: "s3",
                bucket: S3_BUCKET,
                accessKeyId: "test",
                secretAccessKey: "test"
            }),
            cleanup: async () => undefined
        };
    }
    if (kind === "platform") return { controller: platformController(), cleanup: async () => undefined };
    gcsWorld.reset([GCS_BUCKET]);
    return {
        controller: new GCSStorageController({ type: "gcs", bucket: GCS_BUCKET }),
        cleanup: async () => undefined
    };
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const textFile = (name: string, body: string, type = "text/plain") =>
    new File([Buffer.from(body)], name, { type });

/** A real PNG, so the transform path does real work. */
async function png(): Promise<Buffer> {
    const sharp = (await import("sharp")).default;
    return sharp({ create: { width: 32, height: 32, channels: 3, background: { r: 200, g: 40, b: 40 } } })
        .png()
        .toBuffer();
}

describe.each<Kind>(["local", "s3", "gcs", "platform"])("storage controller contract — %s", (kind) => {
    let h: Harness;
    let app: Hono<HonoEnv>;
    let putSpy: jest.SpiedFunction<StorageController["putObject"]>;

    const request = (url: string, init?: RequestInit) => app.request(url, init);

    beforeEach(async () => {
        configureJwt({ secret: "test-secret-key-for-jwt-testing-1234567890" });
        h = await harness(kind);
        putSpy = jest.spyOn(h.controller, "putObject");
        app = new Hono<HonoEnv>();
        app.onError(errorHandler);
        app.route("/api/storage", createStorageRoutes({
            controller: h.controller,
            requireAuth: false,
            renditionCache: { enabled: true }
        }));
    });

    afterEach(async () => {
        putSpy.mockRestore();
        await h.cleanup();
    });

    // ── Versions ────────────────────────────────────────────────────────

    it("reports one lastModified for an unchanged object, on every read", async () => {
        await h.controller.putObject({ file: textFile("a.txt", "hello"), key: "versions/a.txt" });
        const first = await h.controller.getObject("versions/a.txt");
        await sleep(25);
        const second = await h.controller.getObject("versions/a.txt");

        expect(first).not.toBeNull();
        expect(second!.lastModified).toBe(first!.lastModified);
    });

    it("dates an object by its write, not by the read", async () => {
        await h.controller.putObject({ file: textFile("a.txt", "hello"), key: "versions/a.txt" });
        const writtenBy = Date.now();
        await sleep(25);
        const object = await h.controller.getObject("versions/a.txt");

        expect(object!.lastModified).toBeLessThanOrEqual(writtenBy);
    });

    it("revalidates an unchanged object with a 304", async () => {
        await h.controller.putObject({ file: textFile("a.txt", "hello"), key: "versions/a.txt" });
        const first = await request("/api/storage/file/versions/a.txt");
        const etag = first.headers.get("ETag")!;
        await sleep(25);

        const again = await request("/api/storage/file/versions/a.txt");
        expect(again.headers.get("ETag")).toBe(etag);
        expect(again.headers.get("Last-Modified")).toBe(first.headers.get("Last-Modified"));

        const revalidated = await request("/api/storage/file/versions/a.txt", { headers: { "If-None-Match": etag } });
        expect(revalidated.status).toBe(304);
    });

    it("describes an object's custom metadata as the caller's metadata only", async () => {
        // Local storage answered its whole metadata file — `contentType`,
        // `size`, `uploadedAt` among the caller's keys — where S3 and GCS
        // answer the caller's metadata alone.
        await h.controller.putObject({ file: textFile("a.txt", "hello"), key: "meta/a.txt", metadata: { owner: "alice" } });

        const res = await request("/api/storage/metadata/meta/a.txt");
        expect(res.status).toBe(200);
        const { data } = await res.json() as { data: { customMetadata: Record<string, unknown>; contentType: string } };

        expect(data.customMetadata).toEqual({ owner: "alice" });
        expect(data.contentType).toBe("text/plain");
    });

    it("serves a range as exactly those bytes, and a HEAD with the size and no body", async () => {
        const body = "0123456789abcdefghijklmnopqrstuvwxyz";
        await h.controller.putObject({ file: textFile("clip.bin", body, "video/mp4"), key: "media/clip.bin" });

        const ranged = await request("/api/storage/file/media/clip.bin", { headers: { Range: "bytes=10-14" } });
        expect(ranged.status).toBe(206);
        expect(await ranged.text()).toBe("abcde");
        expect(ranged.headers.get("Content-Range")).toBe(`bytes 10-14/${body.length}`);
        expect(ranged.headers.get("Content-Length")).toBe("5");

        const suffix = await request("/api/storage/file/media/clip.bin", { headers: { Range: "bytes=-6" } });
        expect(await suffix.text()).toBe(body.slice(-6));

        const whole = await request("/api/storage/file/media/clip.bin");
        expect(whole.status).toBe(200);
        expect(whole.headers.get("Content-Length")).toBe(String(body.length));
        expect(await whole.text()).toBe(body);

        const head = await request("/api/storage/file/media/clip.bin", { method: "HEAD" });
        expect(head.status).toBe(200);
        expect(head.headers.get("Content-Length")).toBe(String(body.length));
        expect(head.headers.get("ETag")).toBe(whole.headers.get("ETag"));
        expect(await head.text()).toBe("");

        const beyond = await request("/api/storage/file/media/clip.bin", { headers: { Range: "bytes=999-" } });
        expect(beyond.status).toBe(416);
        expect(beyond.headers.get("Content-Range")).toBe(`bytes */${body.length}`);
    });

    it("computes a transform once, and stores one rendition for it", async () => {
        await h.controller.putObject({
            file: new File([new Uint8Array(await png())], "a.png", { type: "image/png" }),
            key: "versions/a.png"
        });

        for (let i = 0; i < 3; i++) {
            const res = await request("/api/storage/file/versions/a.png?width=8");
            expect(res.status).toBe(200);
            await sleep(15);
        }

        const renditionWrites = putSpy.mock.calls.filter(([props]) => props.key.startsWith(RENDITION_PREFIX));
        expect(renditionWrites).toHaveLength(1);
    });

    // ── Reads that are not objects ─────────────────────────────────────

    const createFolder = (folderPath: string) => request("/api/storage/folder", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: folderPath })
    });

    it("answers 404 for a folder asked for as a file — not 500 and not its metadata", async () => {
        expect((await createFolder("docs")).status).toBe(201);
        await h.controller.putObject({ file: textFile("a.txt", "x"), key: "docs/a.txt" });

        const file = await request("/api/storage/file/docs");
        expect(file.status).toBe(404);
        // The error code is the route's, not the filesystem's.
        expect(JSON.stringify(await file.json())).not.toContain("EISDIR");

        expect((await request("/api/storage/metadata/docs")).status).toBe(404);
    });

    // ── Listings ───────────────────────────────────────────────────────

    it("lists a folder's contents without the folder's own marker", async () => {
        expect((await createFolder("docs")).status).toBe(201);
        await h.controller.putObject({ file: textFile("a.txt", "x"), key: "docs/a.txt" });

        const inside = await h.controller.listObjects("docs");
        // S3 and GCS return the zero-byte `docs/` marker as an object of its
        // own when the listed prefix is `docs/` — an entry with an empty name.
        expect(inside.items.map(i => i.fullPath)).toEqual(["docs/a.txt"]);
        expect(inside.items.map(i => i.name)).toEqual(["a.txt"]);
        expect(inside.prefixes).toEqual([]);

        const root = await h.controller.listObjects("");
        expect(root.items).toEqual([]);
        expect(root.prefixes.map(p => p.fullPath)).toEqual(["docs"]);
    });

    it("describes each listed file — size, version and, where the store lists it, type — so a folder needs no metadata request per file", async () => {
        await h.controller.putObject({ file: textFile("a.txt", "hello"), key: "described/a.txt" });
        await h.controller.putObject({ file: textFile("b.png", "png-bytes", "image/png"), key: "described/b.png" });
        await h.controller.putObject({ file: textFile("c.txt", "x"), key: "described/sub/c.txt" });

        const listing = await h.controller.listObjects("described");
        const facts = await Promise.all(listing.items.map(async item => {
            const stat = await h.controller.statObject!(item.fullPath);
            return {
                fullPath: item.fullPath,
                size: item.size,
                // The listing's version is the object's own: the instant
                // `statObject` (and so the ETag) reports, to the second —
                // S3's HEAD floors it.
                updatedSecond: item.updated === undefined ? undefined : Math.floor(Date.parse(item.updated) / 1000),
                versionSecond: Math.floor(stat!.lastModified / 1000),
                contentType: item.contentType
            };
        }));

        // An S3 listing (ListObjectsV2) carries no content type — nor does the
        // one platform storage reads, which is the same call.
        const typed = (type: string) => kind === "s3" || kind === "platform" ? undefined : type;
        expect(facts).toEqual([
            expect.objectContaining({ fullPath: "described/a.txt", size: 5, contentType: typed("text/plain") }),
            expect.objectContaining({ fullPath: "described/b.png", size: 9, contentType: typed("image/png") })
        ]);
        for (const fact of facts) expect(fact.updatedSecond).toBe(fact.versionSecond);
        // A folder is a prefix: nothing to describe.
        expect(listing.prefixes).toEqual([expect.not.objectContaining({ size: expect.anything() })]);
    });

    it("pages a listing so every entry comes back exactly once", async () => {
        for (const name of ["e", "a", "d", "b", "c"]) {
            await h.controller.putObject({ file: textFile(`${name}.txt`, name), key: `pages/${name}.txt` });
        }
        await h.controller.putObject({ file: textFile("x.txt", "x"), key: "pages/sub/x.txt" });

        const items: string[] = [];
        const prefixes: string[] = [];
        let pageToken: string | undefined;
        let pages = 0;
        do {
            const page = await h.controller.listObjects("pages", { maxResults: 2, pageToken });
            items.push(...page.items.map(i => i.fullPath));
            prefixes.push(...page.prefixes.map(p => p.fullPath));
            pageToken = page.nextPageToken;
            expect(++pages).toBeLessThan(10);
        } while (pageToken);

        expect(items.sort()).toEqual(["pages/a.txt", "pages/b.txt", "pages/c.txt", "pages/d.txt", "pages/e.txt"]);
        expect(prefixes).toEqual(["pages/sub"]);
    });

    // ── The SDK door ───────────────────────────────────────────────────

    /** The client SDK, talking to this router in-process. */
    const sdk = () => createStorage(createTransport({
        baseUrl: "http://localhost",
        fetch: (input, init) => Promise.resolve(app.request(input instanceof Request ? input : String(input), init))
    }));

    it("reads and deletes an object by the storageUrl it was stored under", async () => {
        // What a property with `includeBucketUrl: true` keeps in its column.
        const storage = sdk();
        const stored = await storage.putObject({ file: textFile("a.txt", "by url"), key: "byurl/a.txt" });
        expect(stored.storageUrl).toMatch(/^(local|s3|gs):\/\//);

        const signed = await storage.getSignedUrl(stored.storageUrl);
        expect(signed.fileNotFound).toBeFalsy();
        const res = await app.request(signed.url!);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("by url");

        await storage.deleteObject(stored.storageUrl);
        expect(await h.controller.getObject("byurl/a.txt")).toBeNull();
    });

    it("serves a public object by its storageUrl without a token", async () => {
        const storage = sdk();
        const stored = await storage.putObject({ file: textFile("b.txt", "public by url"), key: "byurl/b.txt", public: true });

        const signed = await storage.getSignedUrl(stored.storageUrl);
        expect(signed.url).not.toContain("token=");
        const res = await app.request(signed.url!);
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("public by url");
    });

    // ── What is served ─────────────────────────────────────────────────

    it("serves an SVG as an image, sandboxed, on every path that serves it", async () => {
        const svg = "<svg xmlns='http://www.w3.org/2000/svg'><script>parent.pwned=1</script><rect width='4' height='4'/></svg>";
        await h.controller.putObject({ file: textFile("logo.svg", svg, "image/svg+xml"), key: "logos/logo.svg" });

        const signed = await sdk().getSignedUrl("logos/logo.svg");
        expect(signed.url).toContain("token=");

        const paths: [string, string][] = [
            ["direct", "/api/storage/file/logos/logo.svg"],
            // An SVG is not transformed — the bytes go out as they are — so a
            // transform request must not be a way around the policy.
            ["transform", "/api/storage/file/logos/logo.svg?width=8"],
            ["download token", signed.url!]
        ];
        for (const [label, url] of paths) {
            const res = await app.request(url);
            expect([label, res.status]).toEqual([label, 200]);
            expect([label, res.headers.get("Content-Type")]).toEqual([label, "image/svg+xml"]);
            expect([label, res.headers.get("Content-Disposition")]).toEqual([label, null]);
            expect([label, res.headers.get("X-Content-Type-Options")]).toEqual([label, "nosniff"]);
            const csp = res.headers.get("Content-Security-Policy") ?? "";
            expect([label, csp.split(";").map(d => d.trim())]).toEqual([
                label,
                expect.arrayContaining(["default-src 'none'", "sandbox"])
            ]);
        }

        // On a revalidation too: a cached copy is reopened under these headers.
        const etag = (await app.request(paths[0][1])).headers.get("ETag")!;
        const notModified = await app.request(paths[0][1], { headers: { "If-None-Match": etag } });
        expect(notModified.status).toBe(304);
        expect(notModified.headers.get("Content-Security-Policy")).toContain("sandbox");
    });

    it("reads back what it stored, and nothing for a missing key", async () => {
        await h.controller.putObject({ file: textFile("a.txt", "hello", "text/plain"), key: "rt/a.txt" });
        const object = await h.controller.getObject("rt/a.txt");

        expect(Buffer.from(await object!.arrayBuffer()).toString()).toBe("hello");
        expect(object!.type).toBe("text/plain");
        expect(await h.controller.getObject("rt/missing.txt")).toBeNull();
        await expect(h.controller.deleteObject("rt/missing.txt")).resolves.toBeUndefined();
    });
});

/**
 * `maxFileSize` and `allowedMimeTypes` are a policy for what users upload. The
 * server's own writes (a database backup) opt out with `uploadLimits: false`;
 * every other write, and every write that names no option, is held to them.
 */
/** Bytes as a request body hands them over: chunks, ending when the sender is done. */
function bodyOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            const next = chunks.shift();
            if (next) controller.enqueue(next);
            else controller.close();
        }
    });
}

describe.each<Kind>(["local", "s3", "gcs", "platform"])("storage controller streamed writes — %s", (kind) => {
    let h: Harness;
    beforeEach(async () => { h = await harness(kind); });
    afterEach(() => h.cleanup());

    const readBack = async (key: string) => {
        const file = await h.controller.getObject(key);
        return file ? Buffer.from(await file.arrayBuffer()) : null;
    };

    it("stores what the stream carried, and says how much", async () => {
        const result = await h.controller.putObjectStream!({
            stream: bodyOf(Buffer.from("hello "), Buffer.from("world")),
            key: "bundles/a.tar.gz",
            contentType: "application/gzip"
        });

        expect(result.size).toBe(11);
        expect((await readBack("bundles/a.tar.gz"))!.toString()).toBe("hello world");
        const stat = await h.controller.statObject!("bundles/a.tar.gz");
        expect(stat).toMatchObject({ size: 11, contentType: "application/gzip" });
    });

    it("stores an object longer than one multipart part", async () => {
        const part = Buffer.alloc(3 * 1024 * 1024, 5);
        const result = await h.controller.putObjectStream!({
            stream: bodyOf(part, part, part, Buffer.from("tail")),
            key: "bundles/big.tar.gz"
        });

        expect(result.size).toBe(9 * 1024 * 1024 + 4);
        const stored = await readBack("bundles/big.tar.gz");
        expect(stored!.byteLength).toBe(result.size);
        expect(stored!.subarray(-4).toString()).toBe("tail");
    });

    it("stores an empty stream as an empty object", async () => {
        const result = await h.controller.putObjectStream!({ stream: bodyOf(), key: "bundles/empty.tar.gz" });
        expect(result.size).toBe(0);
        expect((await readBack("bundles/empty.tar.gz"))!.byteLength).toBe(0);
    });

    it("refuses at maxBytes and leaves no object, without reading the rest of the body", async () => {
        const pulled: number[] = [];
        let cancelled = false;
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                pulled.push(pulled.length);
                controller.enqueue(Buffer.alloc(4, 1));
            },
            cancel() { cancelled = true; }
        }, { highWaterMark: 0 });

        await expect(h.controller.putObjectStream!({ stream, key: "bundles/huge.tar.gz", maxBytes: 10 }))
            .rejects.toBeInstanceOf(ObjectTooLargeError);

        expect(await h.controller.getObject("bundles/huge.tar.gz")).toBeNull();
        expect(cancelled).toBe(true);
        expect(pulled.length).toBeLessThan(5);
    });

    it("leaves no object when the sender dies partway", async () => {
        let reads = 0;
        const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
                if (reads++ === 0) controller.enqueue(Buffer.from("half a bun"));
                else controller.error(new Error("client went away"));
            }
        });

        await expect(h.controller.putObjectStream!({ stream, key: "bundles/cut.tar.gz" })).rejects.toThrow(/client went away/);
        expect(await h.controller.getObject("bundles/cut.tar.gz")).toBeNull();
    });

    it("is not held to the upload limits, which are for what users send", async () => {
        const limited = kind === "local"
            ? new LocalStorageController({ type: "local", basePath: await fs.promises.mkdtemp(path.join(os.tmpdir(), "corabase-stream-limits-")), maxFileSize: 2, allowedMimeTypes: ["image/png"] })
            : h.controller;
        const result = await limited.putObjectStream!({ stream: bodyOf(Buffer.from("twelve bytes")), key: "bundles/own.tar.gz", contentType: "application/gzip" });
        expect(result.size).toBe(12);
    });
});

describe.each<Kind>(["local", "s3", "gcs", "platform"])("storage controller upload limits — %s", (kind) => {
    let controller: StorageController;
    let cleanup: () => Promise<void> = async () => undefined;

    beforeEach(async () => {
        const limits = { maxFileSize: 8, allowedMimeTypes: ["image/png"] };
        if (kind === "local") {
            const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "rebase-storage-limits-"));
            controller = new LocalStorageController({ type: "local", basePath: dir, ...limits });
            cleanup = () => fs.promises.rm(dir, { recursive: true, force: true });
        } else if (kind === "s3") {
            s3World.reset([S3_BUCKET]);
            controller = new S3StorageController({ type: "s3", bucket: S3_BUCKET, accessKeyId: "test", secretAccessKey: "test", ...limits });
        } else if (kind === "platform") {
            controller = platformController(limits);
        } else {
            gcsWorld.reset([GCS_BUCKET]);
            controller = new GCSStorageController({ type: "gcs", bucket: GCS_BUCKET, ...limits });
        }
    });

    afterEach(async () => {
        await cleanup();
        cleanup = async () => undefined;
    });

    it("holds an upload to maxFileSize and allowedMimeTypes", async () => {
        await expect(controller.putObject({ file: textFile("big.png", "0123456789", "image/png"), key: "u/big.png" }))
            .rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
        await expect(controller.putObject({ file: textFile("a.txt", "hi"), key: "u/a.txt" }, { uploadLimits: true }))
            .rejects.toThrow(/not allowed/);
        expect(await controller.getObject("u/big.png")).toBeNull();
        expect(await controller.getObject("u/a.txt")).toBeNull();
    });

    it("stores a server write that opts out of them, whatever its size and type", async () => {
        const body = "x".repeat(64);
        await controller.putObject({ file: textFile("db.dump", body, "application/octet-stream"), key: "b/db.dump" }, { uploadLimits: false });

        const stored = await controller.getObject("b/db.dump");
        expect(Buffer.from(await stored!.arrayBuffer()).toString()).toBe(body);
    });
});
