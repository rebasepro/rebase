import type { DataSourceDefinition, StorageSourceDefinition } from "@corabase/types";
import {
    envSuffixForKey,
    resolveDataSources,
    resolveStorageBackend,
    resolveStorageSources
} from "../src/boot/sources";
import { BundleError } from "../src/boot/bundle";

/**
 * Resolving several databases and several buckets from the environment.
 *
 * The rules that matter: a project declaring nothing still gets its one default
 * database, existing single-database deployments keep working with the exact
 * variables they already set, and a declared source with no configuration is an
 * error rather than a silent fallback to the default — collections routed to a
 * missing source would otherwise write to the wrong database behind a
 * healthy-looking server.
 */

describe("envSuffixForKey", () => {
    it("gives the default source no suffix, so existing deployments are untouched", () => {
        expect(envSuffixForKey("(default)", "(default)")).toBe("");
        expect(envSuffixForKey("", "(default)")).toBe("");
    });

    it("upper-cases and separates a named key", () => {
        expect(envSuffixForKey("analytics", "(default)")).toBe("__ANALYTICS");
        expect(envSuffixForKey("media-cdn", "(default)")).toBe("__MEDIA_CDN");
        expect(envSuffixForKey("read replica", "(default)")).toBe("__READ_REPLICA");
    });

    it("rejects a key with nothing to build a variable name from", () => {
        expect(() => envSuffixForKey("---", "(default)")).toThrow(BundleError);
    });
});

describe("resolveDataSources", () => {
    it("uses DATABASE_URL for a project that declares nothing", () => {
        const resolved = resolveDataSources({ DATABASE_URL: "postgres://localhost/app" }, undefined);

        expect(resolved).toHaveLength(1);
        expect(resolved[0].key).toBe("(default)");
        expect(resolved[0].isDefault).toBe(true);
        expect(resolved[0].driverPackage).toBe("@corabase/server-postgres");
    });

    it("resolves a second database from a suffixed variable", () => {
        const definitions: DataSourceDefinition[] = [
            { key: "(default)", engine: "postgres" },
            { key: "analytics", engine: "postgres" }
        ];

        const resolved = resolveDataSources(
            {
                DATABASE_URL: "postgres://localhost/app",
                DATABASE_URL__ANALYTICS: "postgres://warehouse/analytics"
            },
            definitions
        );

        expect(resolved.map(r => r.key)).toEqual(["(default)", "analytics"]);
        expect(resolved[1].connectionString).toBe("postgres://warehouse/analytics");
        expect(resolved[1].isDefault).toBe(false);
    });

    it("backs every server source with the Postgres driver, and lets the environment override the package", () => {
        const resolved = resolveDataSources(
            { DATABASE_URL: "postgres://localhost/app", DATABASE_URL__EVENTS: "postgres://localhost/events" },
            [{ key: "(default)", engine: "postgres" }, { key: "events", engine: "postgresql" }]
        );
        expect(resolved.map(r => r.driverPackage)).toEqual(["@corabase/server-postgres", "@corabase/server-postgres"]);

        const overridden = resolveDataSources(
            {
                DATABASE_URL: "postgres://localhost/app",
                DATABASE_URL__EVENTS: "postgres://localhost/events",
                CORABASE_DRIVER__EVENTS: "@acme/server-postgres-fork"
            },
            [{ key: "(default)", engine: "postgres" }, { key: "events", engine: "postgres" }]
        );
        expect(overridden[1].driverPackage).toBe("@acme/server-postgres-fork");
    });

    it("refuses a MongoDB source, naming it and saying the engine was removed", () => {
        // The `database` kind still lists "mongodb" — that literal is compared
        // by every published copy of `@corabase/types` and cannot change — so
        // the declaration passes and this is where it has to stop.
        const env = { DATABASE_URL: "postgres://localhost/app", DATABASE_URL__EVENTS: "mongodb://localhost/events" };
        const definitions: DataSourceDefinition[] = [{ key: "(default)", engine: "postgres" }, { key: "events", engine: "mongodb" }];
        expect(() => resolveDataSources(env, definitions)).toThrow(BundleError);
        expect(() => resolveDataSources(env, definitions))
            .toThrow(/Data source "events" declares engine "mongodb", but MongoDB support was removed and Postgres is the only server engine/);
    });

    it("refuses any other server engine, even with a driver package named for it", () => {
        // `CORABASE_DRIVER` overrides the package, not the engine: there is one
        // server engine, and a custom one does not get in through the env.
        expect(() => resolveDataSources(
            {
                DATABASE_URL: "postgres://localhost/app",
                DATABASE_URL__EVENTS: "x://y",
                CORABASE_DRIVER__EVENTS: "@acme/driver"
            },
            [{ key: "(default)", engine: "postgres" }, { key: "events", engine: "custom" }]
        )).toThrow(/Data source "events" declares engine "custom", but Postgres is the only server engine/);
    });

    it("skips direct-transport sources, which the backend never connects to", () => {
        const resolved = resolveDataSources(
            { DATABASE_URL: "postgres://localhost/app" },
            [
                { key: "(default)", engine: "postgres" },
                { key: "firestore", engine: "firestore", transport: "direct" }
            ]
        );

        expect(resolved.map(r => r.key)).toEqual(["(default)"]);
    });

    it("fails loudly when a declared source has no connection string", () => {
        expect(() => resolveDataSources(
            { DATABASE_URL: "postgres://localhost/app" },
            [{ key: "(default)", engine: "postgres" }, { key: "analytics", engine: "postgres" }]
        )).toThrow(/DATABASE_URL__ANALYTICS/);
    });

    it("fails when there is no default database at all", () => {
        expect(() => resolveDataSources({}, undefined)).toThrow(BundleError);
    });

    it("refuses two keys that would read the same variables", () => {
        expect(() => resolveDataSources(
            {
                DATABASE_URL: "postgres://localhost/app",
                DATABASE_URL__MEDIA_CDN: "postgres://localhost/media"
            },
            [
                { key: "(default)", engine: "postgres" },
                { key: "media-cdn", engine: "postgres" },
                { key: "media_cdn", engine: "postgres" }
            ]
        )).toThrow(/same environment variable suffix/);
    });

    it("treats an empty string as unset rather than as a value", () => {
        expect(() => resolveDataSources({ DATABASE_URL: "" }, undefined)).toThrow(BundleError);
    });

    it("reads pool settings per source", () => {
        const resolved = resolveDataSources(
            {
                DATABASE_URL: "postgres://localhost/app",
                DB_POOL_MAX: "42",
                DATABASE_URL__ANALYTICS: "postgres://warehouse/analytics",
                DB_POOL_MAX__ANALYTICS: "5"
            },
            [{ key: "(default)", engine: "postgres" }, { key: "analytics", engine: "postgres" }]
        );

        expect(resolved[0].poolConfig).toEqual({ max: 42 });
        expect(resolved[1].poolConfig).toEqual({ max: 5 });
    });

    // The direct URL is where a source holds its LISTEN. The bare variable is
    // the default database's, so a second source that inherited it listened
    // on the wrong database and its realtime feed went silent.
    it("reads the direct and read URLs per source, never the default's for a named one", () => {
        const definitions: DataSourceDefinition[] = [
            { key: "(default)", engine: "postgres" },
            { key: "analytics", engine: "postgres" },
            { key: "audit", engine: "postgres" }
        ];
        const resolved = resolveDataSources(
            {
                DATABASE_URL: "postgres://pooler/app",
                DATABASE_DIRECT_URL: "postgres://db/app",
                DATABASE_READ_URL: "postgres://replica/app",
                DATABASE_URL__ANALYTICS: "postgres://pooler/analytics",
                DATABASE_DIRECT_URL__ANALYTICS: "postgres://db/analytics",
                DATABASE_READ_URL__ANALYTICS: "postgres://replica/analytics",
                DATABASE_URL__AUDIT: "postgres://pooler/audit"
            },
            definitions
        );

        expect(resolved[0].directConnectionString).toBe("postgres://db/app");
        expect(resolved[0].readConnectionString).toBe("postgres://replica/app");
        expect(resolved[1].directConnectionString).toBe("postgres://db/analytics");
        expect(resolved[1].readConnectionString).toBe("postgres://replica/analytics");
        expect(resolved[2].directConnectionString).toBeUndefined();
        expect(resolved[2].readConnectionString).toBeUndefined();
    });
});

describe("resolveStorageBackend", () => {
    it("defaults to local when nothing is configured, marked as nobody's choice", () => {
        const config = resolveStorageBackend({}, "(default)", undefined, "/var/uploads");
        expect(config).toEqual({ type: "local", basePath: "/var/uploads", implicit: true });
    });

    it("does not mark local storage the environment asked for", () => {
        // Production drops both. Only this one is somebody's mistake, so only
        // this one is reported as an error.
        const config = resolveStorageBackend({ STORAGE_TYPE: "local" }, "(default)", undefined, "/var/uploads");
        expect(config).toEqual({ type: "local", basePath: "/var/uploads" });
    });

    it("builds an s3 backend from suffixed variables", () => {
        const config = resolveStorageBackend(
            {
                STORAGE_TYPE__MEDIA: "s3",
                S3_BUCKET__MEDIA: "media-bucket",
                S3_REGION__MEDIA: "eu-central-1",
                S3_ACCESS_KEY_ID__MEDIA: "key",
                S3_SECRET_ACCESS_KEY__MEDIA: "secret"
            },
            "media",
            undefined,
            "/var/uploads"
        );

        expect(config).toMatchObject({
            type: "s3",
            bucket: "media-bucket",
            region: "eu-central-1"
        });
    });

    it("does not confuse a suffixed variable with a similarly-named one", () => {
        // `S3_BUCKET_NAME` must not be read as bucket "name" for a key "name" —
        // this is exactly why the separator is a double underscore.
        const config = resolveStorageBackend(
            {
                STORAGE_TYPE: "s3",
                S3_BUCKET: "real-bucket",
                S3_BUCKET_NAME: "decoy",
                S3_ACCESS_KEY_ID: "key",
                S3_SECRET_ACCESS_KEY: "secret"
            },
            "(default)",
            undefined,
            "/var/uploads"
        );

        expect(config).toMatchObject({ bucket: "real-bucket" });
    });

    it("fails when a bucket-backed type has no bucket", () => {
        expect(() => resolveStorageBackend(
            { STORAGE_TYPE: "s3" },
            "(default)",
            undefined,
            "/var/uploads"
        )).toThrow(/S3_BUCKET/);
    });

    it("rejects an unsupported type instead of silently using local disk", () => {
        expect(() => resolveStorageBackend(
            { STORAGE_TYPE: "azure" },
            "(default)",
            undefined,
            "/var/uploads"
        )).toThrow(/unsupported type/);
    });
});

describe("resolveStorageSources", () => {
    it("returns one default backend when nothing is declared", () => {
        const sources = resolveStorageSources({}, undefined, "/var/uploads");
        expect(Object.keys(sources ?? {})).toEqual(["(default)"]);
    });

    it("resolves several buckets at once", () => {
        const definitions: StorageSourceDefinition[] = [
            { key: "(default)", engine: "local", transport: "server" },
            { key: "media", engine: "s3", transport: "server" }
        ];

        const sources = resolveStorageSources(
            {
                STORAGE_TYPE__MEDIA: "s3",
                S3_BUCKET__MEDIA: "media-bucket",
                S3_ACCESS_KEY_ID__MEDIA: "key",
                S3_SECRET_ACCESS_KEY__MEDIA: "secret"
            },
            definitions,
            "/var/uploads"
        );

        expect(Object.keys(sources ?? {}).sort()).toEqual(["(default)", "media"]);
        expect(sources!["media"]).toMatchObject({ type: "s3", bucket: "media-bucket" });
        expect(sources!["(default)"]).toMatchObject({ type: "local" });
    });

    it("skips direct-transport storage, which the backend does not proxy", () => {
        const sources = resolveStorageSources(
            {},
            [
                { key: "(default)", engine: "local", transport: "server" },
                { key: "firebase", engine: "firebase", transport: "direct" }
            ],
            "/var/uploads"
        );

        expect(Object.keys(sources ?? {})).toEqual(["(default)"]);
    });

    it("uses the declared engine when no STORAGE_TYPE is set for that key", () => {
        const sources = resolveStorageSources(
            {
                S3_BUCKET__MEDIA: "media-bucket",
                S3_ACCESS_KEY_ID__MEDIA: "key",
                S3_SECRET_ACCESS_KEY__MEDIA: "secret"
            },
            [
                { key: "(default)", engine: "local", transport: "server" },
                { key: "media", engine: "s3", transport: "server" }
            ],
            "/var/uploads"
        );

        expect(sources!["media"]).toMatchObject({ type: "s3", bucket: "media-bucket" });
    });
});

describe("a key whose uppercase is not letter-for-letter", () => {
    /**
     * The CLI (`corabase dev`) and the control plane name a database's variable
     * with `resourceEnvSuffix` — uppercase, then drop what is not A–Z or 0–9 —
     * so `straße` is written as `DATABASE_URL__STRASSE`. The runtime read it
     * with `storageEnvSuffix`, which drops first and uppercases after, and asked
     * for `DATABASE_URL__STRA_E`: a boot that refused the variable it had been
     * given. The written name is read first; the one the runtime always read
     * still works, so nothing already deployed changes name.
     */
    const definitions: DataSourceDefinition[] = [
        { key: "(default)", engine: "postgres" },
        { key: "straße", engine: "postgres" }
    ];

    it("reads the database variable the CLI and the control plane write", () => {
        const resolved = resolveDataSources(
            { DATABASE_URL: "postgres://localhost/app", DATABASE_URL__STRASSE: "postgres://h/strasse" },
            definitions
        );

        expect(resolved.find(r => r.key === "straße")?.connectionString).toBe("postgres://h/strasse");
    });

    it("still reads the spelling it always read", () => {
        const resolved = resolveDataSources(
            { DATABASE_URL: "postgres://localhost/app", DATABASE_URL__STRA_E: "postgres://h/old" },
            definitions
        );

        expect(resolved.find(r => r.key === "straße")?.connectionString).toBe("postgres://h/old");
    });

    it("names the written spelling when neither is set", () => {
        expect(() => resolveDataSources({ DATABASE_URL: "postgres://localhost/app" }, definitions))
            .toThrow(/set DATABASE_URL__STRASSE/);
    });

    it("reads a bucket under either spelling, and keeps the local directory where it was", () => {
        const s3 = resolveStorageBackend(
            {
                STORAGE_TYPE__STRASSE: "s3",
                S3_BUCKET__STRASSE: "b",
                S3_ACCESS_KEY_ID__STRASSE: "k",
                S3_SECRET_ACCESS_KEY__STRASSE: "s"
            },
            "straße",
            undefined,
            "/var/uploads"
        );
        expect(s3).toMatchObject({ type: "s3", bucket: "b" });

        // The directory names files already on disk: derived once, not re-derived.
        expect(resolveStorageBackend({}, "straße", undefined, "/var/uploads"))
            .toEqual({ type: "local", basePath: "/var/uploads__stra_e", implicit: true });
    });

    it("refuses two keys that share a spelling in either form", () => {
        expect(() => resolveDataSources(
            { DATABASE_URL: "postgres://localhost/app" },
            [...definitions, { key: "strasse", engine: "postgres" }]
        )).toThrow(/"straße" and "strasse" both map/);
    });
});

describe("DATABASE_POOLED", () => {
    it("marks a source pooled from its own variable, and only that source", () => {
        const sources = resolveDataSources({
            DATABASE_URL: "postgres://pooler/app",
            DATABASE_DIRECT_URL: "postgres://db/app",
            DATABASE_POOLED: "true",
            DATABASE_URL__ANALYTICS: "postgres://db/analytics"
        }, [{ key: "analytics", engine: "postgres" }]);
        expect(sources.find(s => s.isDefault)?.pooled).toBe(true);
        expect(sources.find(s => s.key === "analytics")?.pooled).toBeUndefined();
    });

    it("reads the keyed spelling for a keyed source", () => {
        const [, analytics] = resolveDataSources({
            DATABASE_URL: "postgres://db/app",
            DATABASE_URL__ANALYTICS: "postgres://pooler/analytics",
            DATABASE_DIRECT_URL__ANALYTICS: "postgres://db/analytics",
            DATABASE_POOLED__ANALYTICS: "TRUE"
        }, [{ key: "analytics", engine: "postgres" }]);
        expect(analytics.pooled).toBe(true);
    });

    it("is off for anything but true", () => {
        const [source] = resolveDataSources({ DATABASE_URL: "postgres://db/app", DATABASE_POOLED: "1" }, []);
        expect(source.pooled).toBeUndefined();
    });

    it("refuses a pooled source with no direct URL, naming the variable", () => {
        expect(() => resolveDataSources({ DATABASE_URL: "postgres://pooler/app", DATABASE_POOLED: "true" }, []))
            .toThrow(BundleError);
        expect(() => resolveDataSources({ DATABASE_URL: "postgres://pooler/app", DATABASE_POOLED: "true" }, []))
            .toThrow(/DATABASE_DIRECT_URL/);
    });
});
