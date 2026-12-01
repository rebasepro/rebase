import { describe, expect, it } from "@jest/globals";
import { PgDialect, integer, jsonb, pgTable, serial, varchar } from "drizzle-orm/pg-core";
import { ApiError } from "@corabase/server";
import { deserializeInclude, normalizeInclude } from "@corabase/common";
import { DrizzleConditionBuilder } from "../src/utils/drizzle-conditions";

/**
 * A condition whose value is missing is refused, never compiled as a null test.
 *
 * The compiler read `undefined` as `null`, so `["!=", undefined]` became
 * `IS NOT NULL` — every row with an owner. A value goes missing two ways: a
 * JSON leaf with no `value` key (an include's `logical`, a subscription frame:
 * `{ "column": "owner_id", "operator": "!=" }` is what `JSON.stringify` makes
 * of `value: uid` with `uid` unset), and a server-side caller — a hook, a
 * function's `corabase.data` — handing the driver the variable itself. Either
 * way the filter that ran matched more rows than the one written, and a
 * filtered delete or update ran over all of them.
 */

const posts = pgTable("posts", {
    id: serial("id").primaryKey(),
    ownerId: varchar("owner_id"),
    status: varchar("status"),
    authorId: integer("author_id"),
    meta: jsonb("meta")
});

const dialect = new PgDialect();

function refusal(run: () => unknown): ApiError {
    try {
        run();
    } catch (error) {
        if (error instanceof ApiError) return error;
        throw error;
    }
    throw new Error("expected a refusal, and the condition compiled");
}

// An unset variable, as the bug is written in the field.
const uid: string | undefined = undefined;

describe("a filter value that is missing", () => {
    it("is refused in a `logical` leaf, naming the field", () => {
        const error = refusal(() => DrizzleConditionBuilder.buildLogicalConditions(
            { type: "and", conditions: [{ column: "ownerId", operator: "!=", value: uid }] },
            posts,
            "posts"
        ));
        expect(error.statusCode).toBe(400);
        expect(error.code).toBe("INVALID_FILTER_VALUE");
        expect(error.message).toContain("ownerId");
        expect(error.details).toMatchObject({ field: "ownerId", operator: "!=" });
    });

    it("is refused in a leaf that arrived as JSON with no `value`", () => {
        // What an include's `logical` is on the wire after JSON drops the key.
        const include = deserializeInclude(JSON.stringify({
            comments: { logical: { type: "or", conditions: [{ column: "ownerId", operator: "==", value: uid }] } }
        }));
        const logical = normalizeInclude(include)?.tree.comments.logical;
        if (!logical) throw new Error("the include lost its `logical` on the way through JSON");
        expect(logical.conditions[0]).not.toHaveProperty("value");

        expect(refusal(() => DrizzleConditionBuilder.buildLogicalConditions(logical, posts, "posts")).code)
            .toBe("INVALID_FILTER_VALUE");
    });

    it("is refused in a flat filter", () => {
        expect(refusal(() => DrizzleConditionBuilder.buildFilterConditions(
            { ownerId: ["!=", uid] }, posts, "posts"
        )).code).toBe("INVALID_FILTER_VALUE");
    });

    it("is refused as a hole in a list", () => {
        expect(refusal(() => DrizzleConditionBuilder.buildFilterConditions(
            { status: ["not-in", ["draft", uid]] }, posts, "posts"
        )).code).toBe("INVALID_FILTER_VALUE");
    });

    it("is refused on a JSON path, which compiles through its own branch", () => {
        expect(refusal(() => DrizzleConditionBuilder.buildFilterConditions(
            { "meta->owner": ["!=", uid] }, posts, "posts"
        )).code).toBe("INVALID_FILTER_VALUE");
    });

    it("leaves a skipped field skipped: `{ field: undefined }` is no condition", () => {
        expect(DrizzleConditionBuilder.buildFilterConditions({ ownerId: undefined }, posts, "posts")).toEqual([]);
    });

    it("leaves the null tests alone, which take no value", () => {
        const condition = DrizzleConditionBuilder.buildLogicalConditions(
            {
                type: "or",
                conditions: [
                    { column: "ownerId", operator: "is-null", value: undefined },
                    { column: "status", operator: "is-not-null", value: undefined }
                ]
            },
            posts,
            "posts"
        );
        expect(dialect.sqlToQuery(condition!).sql).toBe('("posts"."owner_id" IS NULL or "posts"."status" IS NOT NULL)');
    });

    it("still reads `null` as a null test", () => {
        const [condition] = DrizzleConditionBuilder.buildFilterConditions({ ownerId: ["!=", null] }, posts, "posts");
        expect(dialect.sqlToQuery(condition).sql).toBe('"posts"."owner_id" IS NOT NULL');
    });
});
