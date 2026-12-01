import * as fs from "fs";
import * as path from "path";
import { LegacyCollectionConfig } from "@corabase/common/migrate";
import { assertKnownWriteFields, assertWriteValuesValid, type WriteViolation } from "../src/api/rest/write-validation";
import { tableFrom } from "./helpers/tables";

/** The `details` an `ApiError` carries, in the shape these rules put there. */
type ConstraintDetails = {
    collection?: string;
    violations?: WriteViolation[];
    messages?: string[];
};

/** Run `fn` and hand back the ApiError it must have thrown. */
function thrown(fn: () => void): Error & { code?: string; statusCode?: number; details?: unknown } {
    try {
        fn();
    } catch (error) {
        return error as Error & { code?: string; statusCode?: number; details?: unknown };
    }
    throw new Error("expected a validation error, and none was thrown");
}

const details = (error: { details?: unknown }): ConstraintDetails => error.details as ConstraintDetails;

/**
 * `strictWrites: false` says "this config does not list every column". It was
 * also the single early return above every other rule in `assertKnownWriteFields`,
 * so it silently switched off the `excludeFromApi` refusal — a security rule
 * that a convenience flag has no business disabling.
 */
describe("excludeFromApi is independent of strictWrites", () => {
    const users = (strictWrites?: boolean): LegacyCollectionConfig => ({
        slug: "users",
        name: "Users",
        table: "users",
        ...(strictWrites === undefined ? {} : { strictWrites }),
        properties: {
            id: { type: "string", isId: "uuid" },
            email: { type: "string" },
            passwordHash: { type: "string", columnName: "password_hash", excludeFromApi: true }
        }
    });

    it("refuses an excluded property when strictWrites is on", () => {
        const error = thrown(() => assertKnownWriteFields({ passwordHash: "x" }, tableFrom(users())));
        expect(error.code).toBe("VALIDATION_EXCLUDED_FIELDS");
    });

    it("still refuses it when strictWrites is off", () => {
        // The bug: `strictWrites: false` returned before this rule ran, so an
        // hour-long access token became a password the attacker chose.
        const error = thrown(() => assertKnownWriteFields({ passwordHash: "x" }, tableFrom(users(false))));
        expect(error.code).toBe("VALIDATION_EXCLUDED_FIELDS");
        expect(error.statusCode).toBe(400);
    });

    it("refuses the physical column spelling too", () => {
        const error = thrown(() => assertKnownWriteFields({ password_hash: "x" }, tableFrom(users(false))));
        expect(error.code).toBe("VALIDATION_EXCLUDED_FIELDS");
    });

    it("keeps letting undeclared keys through when strictWrites is off", () => {
        // The flag's actual job, unchanged.
        expect(() => assertKnownWriteFields({ nickname: "ada" }, tableFrom(users(false)))).not.toThrow();
        expect(() => assertKnownWriteFields({ nickname: "ada" }, tableFrom(users()))).toThrow(/has no column/);
    });
});

/**
 * A string `matches` is stored in the serialized `"/…/flags"` form — that is
 * what `serializeRegExp` produces and what the Studio's collection editor
 * writes. The form hydrates it; the server used to hand it to `new RegExp`
 * literally, so the slashes became characters and the flag became a letter.
 */
describe("matches parity with the form", () => {
    const codes = (matches: string | RegExp): LegacyCollectionConfig => ({
        slug: "codes",
        name: "Codes",
        table: "codes",
        properties: { country: { type: "string", validation: { matches } } }
    });

    it("reads a serialized pattern with flags the way the form does", () => {
        expect(() => assertWriteValuesValid({ country: "US" }, tableFrom(codes("/^[A-Z]{2}$/i")))).not.toThrow();
        expect(() => assertWriteValuesValid({ country: "us" }, tableFrom(codes("/^[A-Z]{2}$/i")))).not.toThrow();
        expect(() => assertWriteValuesValid({ country: "USA" }, tableFrom(codes("/^[A-Z]{2}$/i")))).toThrow(/pattern/);
    });

    it("still reads a bare pattern as a pattern", () => {
        expect(() => assertWriteValuesValid({ country: "US" }, tableFrom(codes("^[A-Z]{2}$")))).not.toThrow();
        expect(() => assertWriteValuesValid({ country: "usa" }, tableFrom(codes("^[A-Z]{2}$")))).toThrow(/pattern/);
    });

    it("strips g and y out of a serialized pattern, so repeated rows agree", () => {
        const collection = codes("/[a-z]+/g");
        expect(() => assertWriteValuesValid({ country: "abc" }, tableFrom(collection))).not.toThrow();
        expect(() => assertWriteValuesValid({ country: "abc" }, tableFrom(collection))).not.toThrow();
        expect(() => assertWriteValuesValid({ country: "abc" }, tableFrom(collection))).not.toThrow();
    });
});

describe("enum membership", () => {
    const posts: LegacyCollectionConfig = {
        slug: "posts",
        name: "Posts",
        table: "posts",
        properties: {
            status: { type: "string", enum: { draft: "Draft", published: "Published" } },
            priority: { type: "number", enum: { 1: "Low", 2: "High" } },
            tags: {
                type: "array",
                of: { type: "string", enum: [{ id: "news", label: "News" }, { id: "tech", label: "Tech" }] }
            }
        }
    };

    it("accepts a declared label", () => {
        expect(() => assertWriteValuesValid({ status: "draft" }, tableFrom(posts))).not.toThrow();
    });

    it("refuses an undeclared string label, naming the field and the options", () => {
        // Postgres raises 22P02 for a real enum column, which aborts the
        // transaction and renders as `Invalid data format in "posts".` with no
        // field named. On a plain `text` column nothing rejected it at all.
        const error = thrown(() => assertWriteValuesValid({ status: "archived" }, tableFrom(posts)));
        expect(error.code).toBe("VALIDATION_CONSTRAINT");
        expect(error.message).toContain("'draft'");
        expect(error.message).toContain("'published'");
        expect(details(error).violations).toEqual([
            expect.objectContaining({ field: "status", code: "enum" })
        ]);
    });

    it("refuses an undeclared number", () => {
        const error = thrown(() => assertWriteValuesValid({ priority: 99 }, tableFrom(posts)));
        expect(details(error).violations?.[0]).toMatchObject({ field: "priority", code: "enum" });
    });

    it("accepts a number enum id sent as a JSON number", () => {
        expect(() => assertWriteValuesValid({ priority: 2 }, tableFrom(posts))).not.toThrow();
    });

    it("refuses an undeclared element of an array of enums, naming the index", () => {
        const error = thrown(() => assertWriteValuesValid({ tags: ["news", "gossip"] }, tableFrom(posts)));
        expect(details(error).violations?.[0]).toMatchObject({ field: "tags[1]", code: "enum" });
    });

    it("accepts the array form of EnumValues", () => {
        expect(() => assertWriteValuesValid({ tags: ["news", "tech"] }, tableFrom(posts))).not.toThrow();
    });
});

describe("email and url", () => {
    const contacts: LegacyCollectionConfig = {
        slug: "contacts",
        name: "Contacts",
        table: "contacts",
        properties: {
            email: { type: "string", email: true },
            website: { type: "string", url: true }
        }
    };

    it("refuses a value that is not an email, though the OpenAPI said format: email", () => {
        const error = thrown(() => assertWriteValuesValid({ email: "ada at example.com" }, tableFrom(contacts)));
        expect(details(error).violations?.[0]).toMatchObject({ field: "email", code: "email" });
    });

    it("accepts an ordinary address", () => {
        expect(() => assertWriteValuesValid({ email: "ada@example.com" }, tableFrom(contacts))).not.toThrow();
    });

    it("refuses a relative reference for a url property", () => {
        const error = thrown(() => assertWriteValuesValid({ website: "example.com/about" }, tableFrom(contacts)));
        expect(details(error).violations?.[0]).toMatchObject({ field: "website", code: "url" });
    });

    it("accepts an absolute URL", () => {
        expect(() => assertWriteValuesValid({ website: "https://example.com/about" }, tableFrom(contacts))).not.toThrow();
    });

    it("says nothing about an empty string, which is an unset field", () => {
        expect(() => assertWriteValuesValid({ email: "", website: "" }, tableFrom(contacts))).not.toThrow();
    });
});

describe("required on create", () => {
    const authors: LegacyCollectionConfig = {
        slug: "authors",
        name: "Authors",
        table: "authors",
        properties: { id: { type: "number", isId: "increment" } }
    };

    const posts: LegacyCollectionConfig = {
        slug: "posts",
        name: "Posts",
        table: "posts",
        properties: {
            id: { type: "number", isId: "increment" },
            title: { type: "string", validation: { required: true } },
            slug: { type: "string", validation: { required: true }, defaultValue: "untitled" },
            createdAt: { type: "date", autoValue: "on_create", validation: { required: true } },
            secret: { type: "string", excludeFromApi: true, validation: { required: true } },
            author: { type: "relation", relationName: "author", validation: { required: true } }
        },
        relations: [
            { kind: "belongsTo", relationName: "author", target: () => authors, localKey: "author_id" }
        ]
    };

    it("names the missing field, in the wire spelling, before any hook runs", () => {
        // The old answer was a 23502 naming the *column* — and only after
        // `beforeSave` had already charged the card.
        const error = thrown(() => assertWriteValuesValid({ authorId: 1 }, tableFrom(posts), { status: "new" }));
        expect(error.code).toBe("VALIDATION_CONSTRAINT");
        expect(details(error).violations).toEqual([
            expect.objectContaining({ field: "title", code: "required" })
        ]);
    });

    it("skips a property the create path or the server fills in", () => {
        // `id` (generated), `slug` (defaultValue), `createdAt` (autoValue) and
        // `secret` (excludeFromApi) all have a value by the time the INSERT runs.
        expect(() => assertWriteValuesValid({ title: "Hello", authorId: 1 }, tableFrom(posts), { status: "new" })).not.toThrow();
    });

    it("leaves a databaseDefault column to the database on create, and only on create", () => {
        // `code uuid NOT NULL DEFAULT gen_random_uuid()`: required, and filled
        // by the database when the INSERT does not name it.
        const withCode = {
            ...posts,
            properties: {
                ...posts.properties,
                code: { type: "string", validation: { required: true }, databaseDefault: true }
            }
        } as LegacyCollectionConfig;
        expect(() => assertWriteValuesValid({ title: "Hello", authorId: 1 }, tableFrom(withCode), { status: "new" })).not.toThrow();
        expect(() => assertWriteValuesValid({ title: "Hello", authorId: 1, code: null }, tableFrom(withCode), { status: "new" })).not.toThrow();

        // Without the flag, the same column is the caller's to send.
        const withoutFlag = {
            ...posts,
            properties: { ...posts.properties, code: { type: "string", validation: { required: true } } }
        } as LegacyCollectionConfig;
        const error = thrown(() => assertWriteValuesValid({ title: "Hello", authorId: 1 }, tableFrom(withoutFlag), { status: "new" }));
        expect(details(error).violations?.[0]).toMatchObject({ field: "code", code: "required" });

        // Sent empty is still refused: the caller named the key.
        const empty = thrown(() => assertWriteValuesValid({ title: "Hello", authorId: 1, code: "" }, tableFrom(withCode), { status: "existing" }));
        expect(details(empty).violations?.[0]).toMatchObject({ field: "code", code: "required" });
    });

    it("accepts either spelling of an owning relation", () => {
        expect(() => assertWriteValuesValid({ title: "Hello", author: 1 }, tableFrom(posts), { status: "new" })).not.toThrow();
        expect(() => assertWriteValuesValid({ title: "Hello", authorId: 1 }, tableFrom(posts), { status: "new" })).not.toThrow();
        const error = thrown(() => assertWriteValuesValid({ title: "Hello" }, tableFrom(posts), { status: "new" }));
        expect(details(error).violations?.[0]).toMatchObject({ field: "authorId", code: "required" });
    });

    it("treats an explicit null as absent", () => {
        const error = thrown(() => assertWriteValuesValid({ title: null, authorId: 1 }, tableFrom(posts), { status: "new" }));
        expect(details(error).violations?.[0]).toMatchObject({ field: "title", code: "required" });
    });

    it("says nothing on a partial update, which omits keys legitimately", () => {
        expect(() => assertWriteValuesValid({ title: "Hi" }, tableFrom(posts), { status: "existing" })).not.toThrow();
        // And nothing at all without a status: the caller has not said which
        // this is, so `required` stays the database's NOT NULL.
        expect(() => assertWriteValuesValid({ title: "Hi" }, tableFrom(posts))).not.toThrow();
    });

    it("steps aside for a collection whose `beforeSave` may supply the value", () => {
        // The reference app's `posts` derives a required `slug` from `title` in
        // `beforeSave`, and this check runs before that hook. Demanding `slug`
        // in the request refused a write that was always going to be complete
        // by the time it reached the INSERT — it broke the realtime e2e, and it
        // would have broken every project using the same pattern on upgrade.
        //
        // There is no way to know which fields a hook fills, so the check steps
        // aside entirely and `NOT NULL` is the backstop.
        const withHook: LegacyCollectionConfig = {
            ...posts,
            properties: {
                ...posts.properties,
                // No `defaultValue` here: the hook is the only thing that fills it.
                slug: { type: "string", validation: { required: true } }
            },
            callbacks: {
                beforeSave: ({ values }: { values: Record<string, unknown> }) => values
            }
        } as LegacyCollectionConfig;

        expect(() => assertWriteValuesValid({ title: "Hello", authorId: 1 }, tableFrom(withHook), { status: "new" })).not.toThrow();

        // The same collection without the hook still answers at the boundary.
        const { callbacks: _dropped, ...withoutHook } = withHook as LegacyCollectionConfig & { callbacks?: unknown };
        const error = thrown(() => assertWriteValuesValid({ title: "Hello", authorId: 1 }, tableFrom(withoutHook as LegacyCollectionConfig), { status: "new" }));
        expect(details(error).violations?.[0]).toMatchObject({ field: "slug", code: "required" });
    });

    it("uses the author's own requiredMessage when there is one", () => {
        const collection: LegacyCollectionConfig = {
            slug: "t", name: "T", table: "t",
            properties: { name: { type: "string", validation: { required: true, requiredMessage: "Every widget needs a name." } } }
        };
        const error = thrown(() => assertWriteValuesValid({}, tableFrom(collection), { status: "new" }));
        expect(error.message).toContain("Every widget needs a name.");
    });
});

// Calls 2026-10-12 (P5, D2 b): an empty string on a required string is
// refused like a missing value. The form already writes NULL for a cleared
// field; an API caller sending `""` stored an empty required title.
describe("an empty string on a required string", () => {
    const posts: LegacyCollectionConfig = {
        slug: "posts",
        name: "Posts",
        table: "posts",
        properties: {
            id: { type: "number", isId: "increment" },
            title: { type: "string", validation: { required: true } },
            slug: { type: "string", validation: { required: true }, defaultValue: "untitled" },
            subtitle: { type: "string" },
            tags: { type: "array", of: { type: "string" } }
        }
    };

    it("is refused on a create, as the required violation", () => {
        const error = thrown(() => assertWriteValuesValid({ title: "" }, tableFrom(posts), { status: "new" }));
        expect(error.statusCode).toBe(400);
        expect(details(error).violations).toEqual([
            expect.objectContaining({ field: "title", code: "required", message: "'title' is required." })
        ]);
    });

    it("is refused on an update and without a status, where a missing key is not", () => {
        for (const options of [{ status: "existing" as const }, undefined]) {
            const error = thrown(() => assertWriteValuesValid({ title: "" }, tableFrom(posts), options));
            expect(details(error).violations).toEqual([expect.objectContaining({ field: "title", code: "required" })]);
            expect(() => assertWriteValuesValid({ subtitle: "x" }, tableFrom(posts), options)).not.toThrow();
        }
    });

    it("is refused even where a defaultValue would have filled a missing key", () => {
        // A `defaultValue` applies to an absent key; `""` is stored as sent.
        const error = thrown(() => assertWriteValuesValid({ title: "Hi", slug: "" }, tableFrom(posts), { status: "new" }));
        expect(details(error).violations).toEqual([expect.objectContaining({ field: "slug", code: "required" })]);
    });

    it("is reported once on a create, not as both missing and empty", () => {
        const error = thrown(() => assertWriteValuesValid({ title: "" }, tableFrom(posts), { status: "copy" }));
        expect(details(error).violations?.filter(v => v.field === "title")).toHaveLength(1);
    });

    it("is still accepted on a string that is not required", () => {
        expect(() => assertWriteValuesValid({ title: "Hi", subtitle: "" }, tableFrom(posts), { status: "new" })).not.toThrow();
        expect(() => assertWriteValuesValid({ subtitle: "" }, tableFrom(posts), { status: "existing" })).not.toThrow();
    });

    it("steps aside, like a missing value, for a collection whose beforeSave may fill it", () => {
        const withHook = {
            ...posts,
            callbacks: { beforeSave: ({ values }: { values: Record<string, unknown> }) => values }
        } as LegacyCollectionConfig;
        expect(() => assertWriteValuesValid({ title: "" }, tableFrom(withHook), { status: "new" })).not.toThrow();
        expect(() => assertWriteValuesValid({ title: "" }, tableFrom(withHook), { status: "existing" })).not.toThrow();
    });
});

describe("the 400 carries structured violations alongside the message list", () => {
    const products: LegacyCollectionConfig = {
        slug: "products",
        name: "Products",
        table: "products",
        properties: {
            price: { type: "number", validation: { min: 0 } },
            sku: { type: "string", validation: { length: 8 } }
        }
    };

    it("reports every failing field at once, each with a field and a code", () => {
        const error = thrown(() => assertWriteValuesValid({ price: -5, sku: "abc" }, tableFrom(products)));
        const d = details(error);
        expect(d.collection).toBe("products");
        expect(d.violations).toEqual([
            expect.objectContaining({ field: "price", code: "min" }),
            expect.objectContaining({ field: "sku", code: "length" })
        ]);
        // The message list is kept, and the joined message is still the
        // human-readable sentence a form without violation support shows.
        expect(d.messages).toHaveLength(2);
        expect(error.message).toBe(d.messages!.join(" "));
    });

    it("dots the field through a map, so a nested input can be marked", () => {
        const collection: LegacyCollectionConfig = {
            slug: "orders", name: "Orders", table: "orders",
            properties: {
                address: {
                    type: "map",
                    properties: { zip: { type: "string", validation: { length: 5 } } }
                }
            }
        };
        const error = thrown(() => assertWriteValuesValid({ address: { zip: "1" } }, tableFrom(collection)));
        expect(details(error).violations?.[0]).toMatchObject({ field: "address.zip", code: "length" });
    });
});

/**
 * These rules judge what a *caller sent*. Server code writing through
 * `corabase.data` is not a caller.
 *
 * A hook that stamps a moderation flag, a migration that backfills a column, a
 * seed script — none of them should be measured against rules written to
 * describe a public API, and none of them come through this module. The
 * database's own constraints (NOT NULL, the enum type, a CHECK) are what hold
 * for those, and they hold for every path.
 *
 * A guard rather than a sentence in a docblock, because the exemption is a
 * property of *where this is called from*, and the way it would be lost is
 * somebody importing it into the driver to "make validation consistent" — which
 * would silently change the contract for every in-process write in every
 * project. See `prefer a guard over a doc`.
 */
describe("in-process writes are exempt, by placement", () => {
    /** Where the write path lives, from this package's test directory. */
    const driverPath = path.resolve(
        __dirname,
        "../../server-postgres/src/PostgresBackendDriver.ts"
    );

    it("is not imported by the Postgres driver", () => {
        if (!fs.existsSync(driverPath)) {
            // A published/partial checkout without the sibling package. Nothing
            // to assert, and failing here would be about the checkout.
            return;
        }
        const source = fs.readFileSync(driverPath, "utf-8");
        // The module specifier, in any position that loads it: a static import,
        // a dynamic one, a `require`. A call cannot exist without one of these,
        // so this is the whole surface — and matching the *function names*
        // instead would fail on a docblock that merely explains the split, which
        // is a comment worth having.
        expect(source).not.toMatch(/(?:from|import|require)\s*\(?\s*["'][^"']*write-validation["']/);
    });

    it("is reached from the request boundaries, which is where a caller is", () => {
        // The REST routes and the two sockets. `assertWriteRequestValid` is
        // exported for the sockets precisely because they are the *other*
        // request boundary — not because the rule belongs deeper down.
        const routes = path.resolve(__dirname, "../src/api/rest/api-generator.ts");
        expect(fs.readFileSync(routes, "utf-8")).toMatch(/from "\.\/write-validation"/);
    });
});
