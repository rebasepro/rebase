import { buildCorabaseData, wrapAsEntityData } from "../src/data/entity_data";
import { buildSdkData, createAccessorSlugResolver } from "@corabase/common";
import { DataDriver, FindParams, CorabaseClientError, CorabaseSdkData } from "@corabase/types";
import { TableAccessor, Entity, CorabaseData } from "@corabase/cms-types";
import { sdkClient } from "./helpers/inert-driver";

/**
 * A legacy PostgREST-encoded `where` (`{ price: "gte.100" }`): the accessor
 * decodes it, but `FindParams["where"]` admits only `[op, value]` tuples, so
 * it is handed over as what an untyped caller would send.
 */
const encodedWhere = (where: unknown): FindParams["where"] => where as FindParams["where"];

/**
 * `CorabaseData`'s dynamic index signature is a union of a collection accessor
 * and the `collection()` method that shares the namespace with it, so tsc
 * cannot narrow a bare `data.products` on its own. A project generates a
 * `Database` type and gets the narrowing for free; a test does it here.
 */
function at(data: CorabaseData, slug: string): TableAccessor {
    return data[slug] as TableAccessor;
}

// ── Mock driver ─────────────────────────────────────────────
function createMockDriver(overrides: Partial<DataDriver> = {}): DataDriver {
    return {
        fetchCollection: jest.fn().mockResolvedValue([]),
        fetchOne: jest.fn().mockResolvedValue(undefined),
        save: jest.fn().mockImplementation(async ({ path, values, id, status }) => ({
            id: id ?? "new-id",
            path,
            values
        })),
        delete: jest.fn().mockResolvedValue(undefined),
        count: jest.fn().mockResolvedValue(0),
        checkUniqueField: jest.fn().mockResolvedValue(true),
        ...overrides
    };
}

describe("buildCorabaseData", () => {
    it("creates a proxy that returns TableAccessor for any slug", () => {
        const driver = createMockDriver();
        const data = buildCorabaseData(driver);

        expect(data.products).toBeDefined();
        expect(data.users).toBeDefined();
        expect(typeof at(data, "products").find).toBe("function");
        expect(typeof at(data, "products").findById).toBe("function");
        expect(typeof at(data, "products").create).toBe("function");
        expect(typeof at(data, "products").update).toBe("function");
        expect(typeof at(data, "products").delete).toBe("function");
    });

    it("caches accessor instances", () => {
        const driver = createMockDriver();
        const data = buildCorabaseData(driver);

        const ref1 = data.products;
        const ref2 = data.products;
        expect(ref1).toBe(ref2);
    });

    it("provides a collection() method", () => {
        const driver = createMockDriver();
        const data = buildCorabaseData(driver);

        const accessor = data.table("products");
        expect(accessor).toBe(data.products);
    });

    it("ignores Symbol properties", () => {
        const driver = createMockDriver();
        const data = buildCorabaseData(driver);

        expect(Reflect.get(data, Symbol.toPrimitive)).toBeUndefined();
    });

    it("ignores 'then' property (Promise interop)", () => {
        const driver = createMockDriver();
        const data = buildCorabaseData(driver);

        expect(data.then).toBeUndefined();
    });

    it("converts camelCase properties to snake_case slugs", () => {
        const driver = createMockDriver();
        const data = buildCorabaseData(driver);

        const companyMembers = at(data, "companyMembers");
        const manualCollection = data.table("company_members");

        expect(companyMembers).toBe(manualCollection);

        // Let's also verify that creating uses the correct path
        companyMembers.create({ name: "Test" });
        expect(driver.save).toHaveBeenCalledWith(
            expect.objectContaining({
                path: "company_members"
            })
        );
    });

    // ── find ────────────────────────────────────────────────
    describe("TableAccessor.find", () => {
        it("delegates to driver.fetchCollection", async () => {
            // The driver returns flat rows; the accessor wraps them into Entities
            const mockRows = [
                { id: "1",
name: "Camera" }
            ];
            const driver = createMockDriver({
                fetchCollection: jest.fn().mockResolvedValue(mockRows)
            });
            const data = buildCorabaseData(driver);

            const result = await at(data, "products").find({ limit: 10 });

            expect(driver.fetchCollection).toHaveBeenCalledWith(
                expect.objectContaining({ path: "products",
limit: 10 })
            );
            expect(result.data).toEqual([
                { id: "1",
path: "products",
values: { id: "1",
name: "Camera" } }
            ]);
            expect(result.meta.limit).toBe(10);
        });

        it("converts PostgREST where filters", async () => {
            const driver = createMockDriver({
                fetchCollection: jest.fn().mockResolvedValue([])
            });
            const data = buildCorabaseData(driver);

            // Legacy PostgREST-encoded strings: the accessor converts them, but
            // `FindParams["where"]` only admits `[op, value]` tuples, so the
            // fixture cannot be well typed. Deliberately invalid, then.
            await at(data, "products").find({
                where: encodedWhere({ status: "eq.published", price: "gte.100" })
            });

            expect(driver.fetchCollection).toHaveBeenCalledWith(
                expect.objectContaining({
                    filter: {
                        status: ["==", "published"],
                        price: [">=", "100"]
                    }
                })
            );
        });

        it("parses comma-separated list values", async () => {
            const driver = createMockDriver({
                fetchCollection: jest.fn().mockResolvedValue([])
            });
            const data = buildCorabaseData(driver);

            await at(data, "products").find({
                // Deliberately invalid: as above, a legacy encoded string `where` cannot be typed.
                where: encodedWhere({ role: "in.(admin,editor)" })
            });

            expect(driver.fetchCollection).toHaveBeenCalledWith(
                expect.objectContaining({
                    filter: {
                        role: ["in", ["admin", "editor"]]
                    }
                })
            );
        });

        it("passes the sort to the driver as a list of keys", async () => {
            const driver = createMockDriver({
                fetchCollection: jest.fn().mockResolvedValue([])
            });
            const data = buildCorabaseData(driver);

            await at(data, "products").find({ orderBy: ["created_at", "desc"] });

            // The driver contract used to be a field name plus a separate
            // `order`, which cannot carry a second key at all. Both spellings
            // still arrive — `normalizeDriverOrderBy` collapses them — but what
            // is *sent* is the list form, so one sort means one shape.
            expect(driver.fetchCollection).toHaveBeenCalledWith(
                expect.objectContaining({
                    orderBy: [["created_at", "desc"]]
                })
            );
        });

        it("sets hasMore based on entity count vs limit", async () => {
            const entities = Array.from({ length: 20 }, (_, i) => ({
                id: String(i),
                path: "products",
                values: {}
            }));
            const driver = createMockDriver({
                fetchCollection: jest.fn().mockResolvedValue(entities),
                // When count is available, hasMore is based on
                // total vs offset+fetched. 100 > 0+20 → hasMore=true.
                count: jest.fn().mockResolvedValue(100)
            });
            const data = buildCorabaseData(driver);

            const result = await at(data, "products").find({ limit: 20 });
            expect(result.meta.hasMore).toBe(true);
            expect(result.meta.total).toBe(100);

            const partial = entities.slice(0, 5);
            (driver.fetchCollection as jest.Mock).mockResolvedValue(partial);
            // 5 returned, total still 100 → offset 0 + 5 < 100 → hasMore=true
            // but typically the driver returns fewer when near the end
            (driver.count as jest.Mock).mockResolvedValue(5);
            const result2 = await at(data, "products").find({ limit: 20 });
            expect(result2.meta.hasMore).toBe(false);
            expect(result2.meta.total).toBe(5);
        });
    });

    // ── the count beside a page ─────────────────────────────
    describe("TableAccessor.find and its count", () => {
        const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: String(i + 1) }));

        it("does not count with `count: \"none\"`, and takes `hasMore` from one row past the page", async () => {
            const driver = createMockDriver({ fetchCollection: jest.fn().mockResolvedValue(rows(21)) });
            const result = await at(buildCorabaseData(driver), "products").find({ limit: 20, offset: 40, count: "none" });

            expect(driver.count).not.toHaveBeenCalled();
            expect((driver.fetchCollection as jest.Mock).mock.calls[0][0]).toMatchObject({ limit: 21, offset: 40 });
            expect(result.data).toHaveLength(20);
            // Not counted: the rows up to the end of this page.
            expect(result.meta).toMatchObject({ hasMore: true, total: 60, offset: 40, limit: 20 });
        });

        it("reads the page and its count through one `readTogether`, when the driver has it", async () => {
            const inner = createMockDriver({
                fetchCollection: jest.fn().mockResolvedValue(rows(3)),
                count: jest.fn().mockResolvedValue(3)
            });
            const readTogether = jest.fn((work: (d: DataDriver) => Promise<unknown>) => work(inner));
            const outer = createMockDriver({ readTogether: readTogether as DataDriver["readTogether"] });

            const result = await at(buildCorabaseData(outer), "products").find({ limit: 20 });

            expect(readTogether).toHaveBeenCalledTimes(1);
            expect(inner.fetchCollection).toHaveBeenCalledTimes(1);
            expect(inner.count).toHaveBeenCalledTimes(1);
            expect(outer.fetchCollection).not.toHaveBeenCalled();
            expect(outer.count).not.toHaveBeenCalled();
            expect(result.meta).toMatchObject({ total: 3, hasMore: false });
        });
    });

    // ── findById ────────────────────────────────────────────
    describe("TableAccessor.findById", () => {
        it("delegates to driver.fetchOne", async () => {
            // The driver returns a flat row; the accessor wraps it into a Entity
            const row = { id: "abc",
name: "Camera" };
            const driver = createMockDriver({
                fetchOne: jest.fn().mockResolvedValue(row)
            });
            const data = buildCorabaseData(driver);

            const result = await at(data, "products").findById("abc");
            expect(result).toEqual({ id: "abc",
path: "products",
values: { id: "abc",
name: "Camera" } });
            expect(driver.fetchOne).toHaveBeenCalledWith({ path: "products",
id: "abc" });
        });
    });

    // ── create ──────────────────────────────────────────────
    describe("TableAccessor.create", () => {
        it("delegates to driver.save with status new", async () => {
            const driver = createMockDriver();
            const data = buildCorabaseData(driver);

            await at(data, "products").create({ name: "Camera",
price: 299 });

            expect(driver.save).toHaveBeenCalledWith(
                expect.objectContaining({
                    path: "products",
                    values: { name: "Camera",
price: 299 },
                    status: "new"
                })
            );
        });

        it("passes optional id", async () => {
            const driver = createMockDriver();
            const data = buildCorabaseData(driver);

            await at(data, "products").create({ name: "Camera" }, "custom-id");

            expect(driver.save).toHaveBeenCalledWith(
                expect.objectContaining({
                    id: "custom-id",
                    status: "new"
                })
            );
        });
    });

    // ── update ──────────────────────────────────────────────
    describe("TableAccessor.update", () => {
        it("delegates to driver.save with status existing", async () => {
            const driver = createMockDriver();
            const data = buildCorabaseData(driver);

            await at(data, "products").update("prod-1", { price: 399 });

            expect(driver.save).toHaveBeenCalledWith(
                expect.objectContaining({
                    path: "products",
                    id: "prod-1",
                    values: { price: 399 },
                    status: "existing"
                })
            );
        });
    });

    // ── delete ──────────────────────────────────────────────
    describe("TableAccessor.delete", () => {
        it("delegates to driver.delete", async () => {
            const driver = createMockDriver();
            const data = buildCorabaseData(driver);

            await at(data, "products").delete("prod-1");

            expect(driver.delete).toHaveBeenCalledWith(
                expect.objectContaining({
                    row: expect.objectContaining({ id: "prod-1",
path: "products" })
                })
            );
        });
    });

    // ── count ───────────────────────────────────────────────
    describe("TableAccessor.count", () => {
        it("delegates to driver.count when available", async () => {
            const driver = createMockDriver();
            const data = buildCorabaseData(driver);

            expect(at(data, "products").count).toBeDefined();
            const result = await at(data, "products").count!();
            expect(driver.count).toHaveBeenCalled();
        });

        it("is undefined when driver has no count", () => {
            const driver = createMockDriver({ count: undefined });
            const data = buildCorabaseData(driver);
            expect(at(data, "products").count).toBeUndefined();
        });
    });

    // ── Stored path ─────────────────────────────────────────
    describe("a collection its driver stores under a declared path", () => {
        // `slug: "fs_diagnosis", path: "diagnosis"`: the admin addresses the
        // collection by the slug, the driver stores it at the path. Every
        // driver call was handed the slug, so a Firestore collection declared
        // this way listed, saved and deleted in a collection that did not exist.
        const stored: Record<string, string> = {
            "fs_diagnosis": "diagnosis",
            "fs_diagnosis/abc/locales": "diagnosis/abc/locales"
        };
        const resolveDataPath = (path: string) => stored[path];

        function createListeningDriver() {
            return createMockDriver({
                fetchCollection: jest.fn().mockResolvedValue([{ id: "abc", name: "Flu" }]),
                fetchOne: jest.fn().mockResolvedValue({ id: "abc", name: "Flu" }),
                listenCollection: jest.fn().mockReturnValue(() => undefined),
                listenOne: jest.fn().mockReturnValue(() => undefined),
                saveMany: jest.fn().mockResolvedValue([]),
                updateMany: jest.fn().mockResolvedValue([]),
                deleteMany: jest.fn().mockResolvedValue(undefined)
            });
        }

        it("hands every driver call the stored path", async () => {
            const driver = createListeningDriver();
            const accessor = buildCorabaseData(driver, { resolveDataPath }).table("fs_diagnosis");

            await accessor.find();
            await accessor.findById("abc");
            await accessor.create({ name: "Flu" });
            await accessor.update("abc", { name: "Flu" });
            await accessor.delete("abc");
            await accessor.count!();
            await accessor.createMany!([{ name: "Flu" }]);
            await accessor.updateMany!([{ id: "abc", data: { name: "Flu" } }]);
            await accessor.deleteMany!(["abc"]);
            accessor.listen!(undefined, () => undefined);
            accessor.listenById!("abc", () => undefined);

            const pathsHanded = [
                ...jest.mocked(driver.fetchCollection).mock.calls.map(([props]) => props.path),
                ...jest.mocked(driver.fetchOne).mock.calls.map(([props]) => props.path),
                ...jest.mocked(driver.save).mock.calls.map(([props]) => props.path),
                ...jest.mocked(driver.delete).mock.calls.map(([props]) => props.row.path),
                ...jest.mocked(driver.count!).mock.calls.map(([props]) => props.path),
                ...jest.mocked(driver.saveMany!).mock.calls.map(([props]) => props.path),
                ...jest.mocked(driver.updateMany!).mock.calls.map(([props]) => props.path),
                ...jest.mocked(driver.deleteMany!).mock.calls.map(([props]) => props.path),
                ...jest.mocked(driver.listenCollection!).mock.calls.map(([props]) => props.path),
                ...jest.mocked(driver.listenOne!).mock.calls.map(([props]) => props.path)
            ];
            expect(pathsHanded.length).toBeGreaterThanOrEqual(11);
            expect(new Set(pathsHanded)).toEqual(new Set(["diagnosis"]));
        });

        it("passes every write through `storedValuesOf`, the batch ones too", async () => {
            const driver = createMockDriver({
                save: jest.fn().mockResolvedValue({ id: "abc" }),
                updateMany: jest.fn().mockResolvedValue([]),
                updateWhere: jest.fn().mockResolvedValue([])
            });
            const storedValuesOf = () => <V extends Record<string, unknown>>(values: V): V => ({ ...values, stored: true });
            const accessor = buildCorabaseData(driver, { storedValuesOf }).table("items");

            await accessor.update("abc", { name: "one" });
            await accessor.updateMany!([{ id: "abc", data: { name: "two" } }]);
            await accessor.updateWhere!({ where: { name: ["==", "two"] } }, { name: "three" });

            expect(jest.mocked(driver.save).mock.calls[0][0].values).toEqual({ name: "one", stored: true });
            expect(jest.mocked(driver.updateMany!).mock.calls[0][0].updates).toEqual([{ id: "abc", values: { name: "two", stored: true } }]);
            expect(jest.mocked(driver.updateWhere!).mock.calls[0][0].values).toEqual({ name: "three", stored: true });
        });

        it("translates a subcollection path as a whole", async () => {
            const driver = createListeningDriver();
            await buildCorabaseData(driver, { resolveDataPath }).table("fs_diagnosis/abc/locales").find();

            expect(driver.fetchCollection).toHaveBeenCalledWith(expect.objectContaining({ path: "diagnosis/abc/locales" }));
        });

        it("keeps the address the rows were asked for by", async () => {
            // The admin resolves an entity's collection, routes to it and
            // deletes it by `entity.path`; the stored path would name the
            // Postgres collection called `diagnosis` instead.
            const driver = createListeningDriver();
            const accessor = buildCorabaseData(driver, { resolveDataPath }).table("fs_diagnosis");

            const { data } = await accessor.find();
            expect(data[0].path).toBe("fs_diagnosis");
            expect((await accessor.findById("abc"))?.path).toBe("fs_diagnosis");
        });

        it("asks on every call, so a resolver registered after the accessor was built still applies", async () => {
            const driver = createListeningDriver();
            const options: { resolveDataPath?: (path: string) => string | undefined } = {};
            const accessor = buildCorabaseData(driver, options).table("fs_diagnosis");

            await accessor.find();
            options.resolveDataPath = resolveDataPath;
            await accessor.find();

            expect(jest.mocked(driver.fetchCollection).mock.calls.map(([props]) => props.path))
                .toEqual(["fs_diagnosis", "diagnosis"]);
        });

        it("hands over the slug where there is nothing to translate", async () => {
            const driver = createListeningDriver();
            await buildCorabaseData(driver, { resolveDataPath }).table("exercises").find();

            expect(driver.fetchCollection).toHaveBeenCalledWith(expect.objectContaining({ path: "exercises" }));
        });
    });

    // ── Fluent Query Builder ────────────────────────────────
    describe("TableAccessor Fluent Queries", () => {
        it("supports fluent query building and translates to find calls", async () => {
            const driver = createMockDriver();
            const data = buildCorabaseData(driver);

            await at(data, "products")
                .where("price", ">", 100)
                .orderBy("createdAt", "desc")
                .limit(5)
                .offset(10)
                .search("camera")
                .find();

            expect(driver.fetchCollection).toHaveBeenCalledWith(
                expect.objectContaining({
                    path: "products",
                    filter: {
                        price: [">", 100]
                    },
                    orderBy: [["createdAt", "desc"]],
                    limit: 5,
                    offset: 10,
                    searchString: "camera"
                })
            );
        });
    });
});

/**
 * The admin's `useData()` is `wrapAsEntityData(client.data)`, so this is the
 * accessor the CMS actually holds. `createMany` is declared on
 * `TableAccessor` and was implemented on the driver-backed accessor only —
 * which is why the admin's own import wrote one HTTP request per row, could not
 * be atomic, and never asked for the upsert its preview screen promised.
 */
describe("wrapAsEntityData", () => {

    function sdkDataWithBulk() {
        const calls: Array<{ rows: Record<string, unknown>[]; options?: { upsert?: boolean } }> = [];
        const client = sdkClient({
            createMany: async (rows: Record<string, unknown>[], options?: { upsert?: boolean }) => {
                calls.push({ rows,
                    options });
                return rows;
            }
        });
        return { calls,
            sdkData: { table: () => client } };
    }

    it("exposes createMany and forwards the rows and the upsert flag", async () => {
        const { calls, sdkData } = sdkDataWithBulk();
        const accessor = wrapAsEntityData(sdkData).table("products");

        expect(accessor.createMany).toBeDefined();
        const written = await accessor.createMany!(
            [{ id: "p1",
                name: "Widget" }],
            { upsert: true }
        );

        expect(calls).toEqual([{
            rows: [{ id: "p1",
                name: "Widget" }],
            options: { upsert: true }
        }]);
        // Entity-shaped on the way back out, like every other accessor method.
        expect(written[0].id).toEqual("p1");
        expect(written[0].values).toEqual({ id: "p1",
            name: "Widget" });
    });
});

/**
 * A bulk call given something other than an array is a `CorabaseClientError`
 * with the server's code for the same mistake, as on the HTTP client — not a
 * bare `TypeError` that `switch (e.code)` cannot see.
 */
describe("buildSdkData bulk arguments", () => {
    it.each(["createMany", "updateMany", "deleteMany"] as const)("%s refuses a non-array with INVALID_BULK_BODY", async (method) => {
        const posts = buildSdkData(createMockDriver({
            saveMany: jest.fn(),
            deleteMany: jest.fn()
        } as Partial<DataDriver>)).table("posts");
        const call = posts[method] as (arg: unknown) => Promise<unknown>;
        await expect(call.call(posts, "nope")).rejects.toBeInstanceOf(CorabaseClientError);
        await expect(call.call(posts, "nope")).rejects.toMatchObject({ code: "INVALID_BULK_BODY" });
    });
});

describe("the admin's accessor over a driver and over the SDK", () => {
    it("buildCorabaseData reads `my-notes` for `data.myNotes`", async () => {
        const paths: string[] = [];
        const driver: DataDriver = {
            fetchCollection: jest.fn().mockImplementation(async ({ path }: { path: string }) => {
                paths.push(path);
                return [];
            }),
            fetchOne: jest.fn(),
            save: jest.fn(),
            delete: jest.fn(),
            checkUniqueField: jest.fn()
        };
        const resolveAccessor = createAccessorSlugResolver(() => [{ slug: "my-notes" }]);
        await buildCorabaseData(driver, { resolveAccessor }).myNotes.find();
        expect(paths).toEqual(["my-notes"]);
    });

    it("reads and purges the trash over the SDK", async () => {
        const calls: { method: string; props: unknown }[] = [];
        const driver: DataDriver = {
            fetchCollection: jest.fn().mockImplementation(async (props: unknown) => {
                calls.push({ method: "fetchCollection", props });
                return [{ id: "p1", title: "gone", deletedAt: "2026-10-01T00:00:00.000Z" }];
            }),
            fetchOne: jest.fn(),
            save: jest.fn(),
            delete: jest.fn().mockImplementation(async (props: unknown) => { calls.push({ method: "delete", props }); }),
            checkUniqueField: jest.fn()
        };
        const trash = wrapAsEntityData(buildSdkData(driver)).table("posts").trash;

        expect((await trash?.find())?.data[0]).toMatchObject({ id: "p1", path: "posts" });
        await trash?.purge("p1");

        expect(calls.find((c) => c.method === "fetchCollection")?.props).toMatchObject({ withDeleted: "only" });
        expect(calls.find((c) => c.method === "delete")?.props).toMatchObject({ hard: true });
    });
});
