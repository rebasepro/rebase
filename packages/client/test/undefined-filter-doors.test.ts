import { jest } from "@jest/globals";
import { CorabaseClientError, type FindParams, type LogicalCondition } from "@corabase/types";
import { buildAggregateQueryString, buildQueryBody, buildQueryString, writeFilterBody } from "../src/transport";
import { createTableClient } from "../src/table";
import { createMockTransport } from "./support/fake-transport";
import { mockRealtime } from "./support/fake-realtime";

/**
 * Every door a filter goes through refuses an `undefined` value.
 *
 * The top-level `where` always did (`assertNoUndefinedFilterValues`). The
 * `logical` group and an `include`'s per-relation `where` / `logical` did not:
 * `{ column: "owner_id", operator: "!=", value: uid }` with `uid` unset went
 * out as `and(owner_id.neq.undefined)`, which the server reads as "not the
 * literal word undefined" — every row — and an include's `["!=", uid]` became
 * `["!=", null]` in JSON, IS NOT NULL. `deleteWhere` / `updateWhere` take the
 * same `logical`, so a filtered delete hit every row the caller could delete.
 */

// An unset variable, as the bug is written in the field.
const uid: string | undefined = undefined;

const neqUnset: LogicalCondition = { type: "and", conditions: [{ column: "owner_id", operator: "!=", value: uid }] };

function refusal(run: () => unknown): CorabaseClientError {
    try {
        run();
    } catch (error) {
        if (error instanceof CorabaseClientError) return error;
        throw error;
    }
    throw new Error("expected an INVALID_FILTER refusal, and the call went through");
}

describe("an undefined value in a `logical` group is refused, as in `where`", () => {
    it("on a listing, naming the column", () => {
        const error = refusal(() => buildQueryString({ logical: neqUnset }));
        expect(error.code).toBe("INVALID_FILTER");
        expect((error.details as { field?: string }).field).toBe("owner_id");
    });

    it("on the POST body spelling of a listing", () => {
        expect(refusal(() => buildQueryBody({ logical: neqUnset })).code).toBe("INVALID_FILTER");
    });

    it("in a nested group", () => {
        const nested: LogicalCondition = {
            type: "or",
            conditions: [
                { column: "status", operator: "==", value: "draft" },
                { type: "not", conditions: [{ column: "owner_id", operator: "==", value: uid }] }
            ]
        };
        expect(refusal(() => buildQueryString({ logical: nested })).code).toBe("INVALID_FILTER");
    });

    it("as a hole in a list", () => {
        const holed: LogicalCondition = { type: "and", conditions: [{ column: "category", operator: "not-in", value: ["a", uid] }] };
        expect(refusal(() => buildQueryString({ logical: holed })).code).toBe("INVALID_FILTER");
    });

    it("but not on a null test, which takes no value", () => {
        const nullTests: LogicalCondition = {
            type: "or",
            conditions: [
                { column: "deleted_at", operator: "is-null", value: undefined },
                { column: "archived_at", operator: "is-not-null", value: undefined }
            ]
        };
        expect(buildQueryString({ logical: nullTests })).toBe(
            `?or=${encodeURIComponent("(deleted_at.isnull.null,archived_at.notnull.null)")}`
        );
    });

    it("while `null` is still a value", () => {
        const isNull: LogicalCondition = { type: "and", conditions: [{ column: "owner_id", operator: "==", value: null }] };
        expect(buildQueryString({ logical: isNull })).toBe(`?and=${encodeURIComponent("(owner_id.isnull.null)")}`);
    });

    it("on an aggregate", () => {
        expect(refusal(() => buildAggregateQueryString({ select: [{ fn: "count" }], logical: neqUnset })).code).toBe("INVALID_FILTER");
    });

    it("on a filtered write's body", () => {
        expect(refusal(() => writeFilterBody({ logical: neqUnset })).code).toBe("INVALID_FILTER");
    });
});

describe("an undefined value in an `include` filter is refused", () => {
    it("in a relation's `where`", () => {
        const params: FindParams = { include: { comments: { where: { author_id: ["!=", uid] } } } };
        const error = refusal(() => buildQueryString(params));
        expect(error.code).toBe("INVALID_FILTER");
        expect((error.details as { field?: string }).field).toBe("author_id");
    });

    it("in a nested relation's `where`", () => {
        const params: FindParams = {
            include: { comments: { include: { replies: { where: { author_id: ["==", uid] } } } } }
        };
        expect(refusal(() => buildQueryString(params)).code).toBe("INVALID_FILTER");
    });

    it("in a relation's `logical`", () => {
        const params: FindParams = { include: { comments: { logical: neqUnset } } };
        expect(refusal(() => buildQueryString(params)).code).toBe("INVALID_FILTER");
    });

    it("while a relation with a whole filter still serializes", () => {
        const params: FindParams = { include: { comments: { where: { author_id: ["!=", "u1"] } } } };
        expect(buildQueryString(params)).toContain("include=");
    });
});

describe("the table client sends nothing for a filter it refuses", () => {
    it("deleteWhere with an undefined value in `logical` deletes nothing", async () => {
        const { transport, mockRequest } = createMockTransport();
        const client = createTableClient(transport, "posts");

        await expect(client.deleteWhere({ logical: neqUnset })).rejects.toMatchObject({ code: "INVALID_FILTER" });
        expect(mockRequest).not.toHaveBeenCalled();
    });

    it("updateWhere with an undefined value in `logical` updates nothing", async () => {
        const { transport, mockRequest } = createMockTransport();
        const client = createTableClient(transport, "posts");

        await expect(client.updateWhere({ logical: neqUnset }, { status: "archived" })).rejects.toMatchObject({ code: "INVALID_FILTER" });
        expect(mockRequest).not.toHaveBeenCalled();
    });

    it("findById with an undefined value in an include's `where`", async () => {
        const { transport, mockRequest } = createMockTransport();
        const client = createTableClient(transport, "posts");

        await expect(client.findById("p1", { include: { comments: { where: { author_id: ["!=", uid] } } } }))
            .rejects.toMatchObject({ code: "INVALID_FILTER" });
        expect(mockRequest).not.toHaveBeenCalled();
    });
});

describe("a subscription refuses what the listing refuses", () => {
    const flush = () => new Promise(r => setImmediate(r));

    it("listen() with an undefined value in `logical`", async () => {
        const { transport } = createMockTransport();
        const { realtime } = mockRealtime();
        const client = createTableClient(transport, "posts", realtime);
        const onError = jest.fn<(error: Error) => void>();

        client.listen!({ logical: neqUnset }, jest.fn(), onError);
        await flush();

        expect(realtime.listenCollection).not.toHaveBeenCalled();
        expect((onError.mock.calls[0][0] as CorabaseClientError).code).toBe("INVALID_FILTER");
    });

    it("listen() with an undefined value in an include's `where`", async () => {
        const { transport } = createMockTransport();
        const { realtime } = mockRealtime();
        const client = createTableClient(transport, "posts", realtime);
        const onError = jest.fn<(error: Error) => void>();

        client.listen!({ include: { comments: { where: { author_id: ["!=", uid] } } } }, jest.fn(), onError);
        await flush();

        expect(realtime.listenCollection).not.toHaveBeenCalled();
        expect((onError.mock.calls[0][0] as CorabaseClientError).code).toBe("INVALID_FILTER");
    });

    it("listenCount() with an undefined value in `where` or `logical`", async () => {
        const { transport } = createMockTransport();
        const { realtime } = mockRealtime();
        const client = createTableClient(transport, "posts", realtime);
        const onError = jest.fn<(error: Error) => void>();

        client.listenCount!({ where: { owner_id: ["!=", uid] } }, jest.fn(), onError);
        client.listenCount!({ logical: neqUnset }, jest.fn(), onError);
        await flush();

        expect(realtime.listenCollection).not.toHaveBeenCalled();
        expect(onError).toHaveBeenCalledTimes(2);
        expect((onError.mock.calls[0][0] as CorabaseClientError).code).toBe("INVALID_FILTER");
        expect((onError.mock.calls[1][0] as CorabaseClientError).code).toBe("INVALID_FILTER");
    });

    it("listenById() with an undefined value in an include's `where`", async () => {
        const { transport } = createMockTransport();
        const { realtime } = mockRealtime();
        const client = createTableClient(transport, "posts", realtime);
        const onError = jest.fn<(error: Error) => void>();

        client.listenById!("p1", jest.fn(), onError, { include: { comments: { where: { author_id: ["!=", uid] } } } });
        await flush();

        expect(realtime.listenOne).not.toHaveBeenCalled();
        expect((onError.mock.calls[0][0] as CorabaseClientError).code).toBe("INVALID_FILTER");
    });
});
