/**
 * The store is exercised against a fake SQL admin rather than a real database.
 *
 * What is under test is the *arithmetic and the seam* — the weighted window, the
 * refund on denial, the fallback when the table cannot be built. A real Postgres
 * would test the same arithmetic and additionally test Postgres. The atomicity
 * claim is the one thing this cannot prove; that lives in the single statement
 * and is noted where it matters.
 */
import { createSqlRateLimitStore } from "./sql-rate-limit-store";
import { fakeDataDriver } from "../../test/helpers/server-b-fakes";

/**
 * A stand-in for `admin.executeSql` that actually implements the bucket table.
 *
 * A mock returning fixed rows would pass while the SQL counted nothing, which is
 * exactly the failure this store has to avoid, so this keeps real state and
 * applies the same increments the statement does.
 */
function fakeSqlAdmin(options: { failDdl?: boolean; failCounts?: boolean } = {}) {
    const buckets = new Map<string, number>();
    const statements: string[] = [];
    let readable = !options.failDdl;

    const key = (k: string, b: number) => `${k}::${b}`;

    return {
        buckets,
        statements,
        admin: {
            executeSql: async (sql: string, opts?: { params?: unknown[] }) => {
                statements.push(sql.trim().split("\n")[0].trim());
                const params = opts?.params ?? [];

                if (/^CREATE (SCHEMA|TABLE|INDEX)/i.test(sql.trim())) {
                    if (options.failDdl) throw new Error("permission denied");
                    return [];
                }
                // `isReadable` probes with a SELECT against the table.
                if (/SELECT\s+1\s+FROM/i.test(sql) || /to_regclass/i.test(sql)) {
                    if (!readable) throw new Error("relation does not exist");
                    return [];
                }
                if (/^DO \$rebase_revoke\$/i.test(sql.trim())) return [];

                if (/^WITH bumped/i.test(sql.trim())) {
                    if (options.failCounts) throw new Error("connection reset");
                    const [k, bucket, , prevBucket] = params as [string, number, string, number];
                    const cur = (buckets.get(key(k, bucket)) ?? 0) + 1;
                    buckets.set(key(k, bucket), cur);
                    return [{ current: cur, previous: buckets.get(key(k, prevBucket)) ?? 0 }];
                }
                if (/^UPDATE/i.test(sql.trim())) {
                    const [k, bucket] = params as [string, number];
                    const cur = buckets.get(key(k, bucket)) ?? 0;
                    buckets.set(key(k, bucket), Math.max(0, cur - 1));
                    return [];
                }
                if (/^DELETE/i.test(sql.trim())) return [];
                return [];
            }
        },
        setReadable(value: boolean) { readable = value; }
    };
}

function storeWithClock(now: () => number, fake = fakeSqlAdmin(), provision?: boolean) {
    const driver = fakeDataDriver({ admin: fake.admin });
    const store = createSqlRateLimitStore(driver, { now, provision })!;
    return { store, fake };
}

const WINDOW = 60_000;

describe("createSqlRateLimitStore", () => {
    it("returns undefined for a driver with no SQL admin, rather than throwing", () => {
        const store = createSqlRateLimitStore(fakeDataDriver({ admin: {} }));
        expect(store).toBeUndefined();
    });

    it("allows up to the limit and denies past it", async () => {
        let clock = 0;
        const { store } = storeWithClock(() => clock);

        const first = await store.hit("ip:1.2.3.4", WINDOW, 3);
        expect(first.allowed).toBe(true);
        expect(first.remaining).toBe(2);

        await store.hit("ip:1.2.3.4", WINDOW, 3);
        const third = await store.hit("ip:1.2.3.4", WINDOW, 3);
        expect(third.allowed).toBe(true);
        expect(third.remaining).toBe(0);

        const fourth = await store.hit("ip:1.2.3.4", WINDOW, 3);
        expect(fourth.allowed).toBe(false);
        expect(fourth.retryAfterMs).toBeGreaterThan(0);
    });

    // The behaviour that makes this store swappable with the memory one. If a
    // denial kept its increment, a blocked caller would stay blocked longer here
    // than there, and an operator would attribute the difference to their traffic.
    it("refunds the hit a denied request was charged", async () => {
        let clock = 0;
        const { store, fake } = storeWithClock(() => clock);

        for (let i = 0; i < 3; i++) await store.hit("k", WINDOW, 3);
        const countAfterAllowed = fake.buckets.get("k::0");

        await store.hit("k", WINDOW, 3);
        expect(fake.buckets.get("k::0")).toBe(countAfterAllowed);
    });

    it("keys buckets separately per caller", async () => {
        let clock = 0;
        const { store } = storeWithClock(() => clock);

        await store.hit("a", WINDOW, 1);
        const other = await store.hit("b", WINDOW, 1);
        expect(other.allowed).toBe(true);
    });

    // The point of the weighted window: an allowance spent at the end of one
    // window must not be immediately spendable again at the start of the next.
    it("carries the previous window's count across the boundary", async () => {
        let clock = WINDOW - 1;               // last millisecond of bucket 0
        const { store } = storeWithClock(() => clock);

        for (let i = 0; i < 3; i++) await store.hit("k", WINDOW, 3);

        clock = WINDOW;                        // first millisecond of bucket 1
        const justOver = await store.hit("k", WINDOW, 3);
        expect(justOver.allowed).toBe(false);
    });

    it("lets the previous window decay to nothing by the end of the current one", async () => {
        let clock = 0;
        const { store } = storeWithClock(() => clock);

        for (let i = 0; i < 3; i++) await store.hit("k", WINDOW, 3);

        clock = 2 * WINDOW - 1;                // bucket 1, almost expired
        const later = await store.hit("k", WINDOW, 3);
        expect(later.allowed).toBe(true);
    });

    // Without its table the store falls back to counting in this process's
    // memory — what its log says it does. It used to allow every request, so
    // `CORABASE_RATE_LIMIT_STORE=sql` with no table switched off every auth
    // limiter (login, email code, MFA, the platform door's one-use mark)
    // while the log said "counts stay per-process". Refusing every request
    // instead would turn the limiter's broken bookkeeping into an outage.
    it("counts in this process's memory when the table cannot be created", async () => {
        let clock = 0;
        const fake = fakeSqlAdmin({ failDdl: true });
        const { store } = storeWithClock(() => clock, fake);

        const first = await store.hit("k", WINDOW, 1);
        expect(first.allowed).toBe(true);
        expect(first.remaining).toBe(0);
        const second = await store.hit("k", WINDOW, 1);
        expect(second.allowed).toBe(false);
        expect(second.retryAfterMs).toBe(WINDOW);
        // A different caller has its own allowance, and the window still slides.
        expect((await store.hit("other", WINDOW, 1)).allowed).toBe(true);
        clock = WINDOW;
        expect((await store.hit("k", WINDOW, 1)).allowed).toBe(true);
    });

    it("counts in this process's memory when the table is missing and the backend provisions nothing", async () => {
        const fake = fakeSqlAdmin();
        fake.setReadable(false);
        const { store } = storeWithClock(() => 0, fake, false);

        expect((await store.hit("k", WINDOW, 1)).allowed).toBe(true);
        expect((await store.hit("k", WINDOW, 1)).allowed).toBe(false);
    });

    it("counts in this process's memory when a request's shared count cannot be read", async () => {
        const fake = fakeSqlAdmin({ failCounts: true });
        const { store } = storeWithClock(() => 0, fake);

        expect((await store.hit("k", WINDOW, 1)).allowed).toBe(true);
        expect((await store.hit("k", WINDOW, 1)).allowed).toBe(false);
    });

    // One broken permission must not become a per-request query storm: the
    // readiness answer is cached, including when it is "no".
    it("does not retry the DDL on every request", async () => {
        let clock = 0;
        const fake = fakeSqlAdmin({ failDdl: true });
        const { store } = storeWithClock(() => clock, fake);

        await store.hit("k", WINDOW, 1);
        const afterFirst = fake.statements.length;
        await store.hit("k", WINDOW, 1);
        await store.hit("k", WINDOW, 1);

        expect(fake.statements.length).toBe(afterFirst);
    });

    it("disposes its sweep timer", async () => {
        let clock = 0;
        const { store } = storeWithClock(() => clock);
        await store.hit("k", WINDOW, 5);
        expect(() => store.dispose?.()).not.toThrow();
    });
});
