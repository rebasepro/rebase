/**
 * The Settings tab sends only what the person changed.
 *
 * It sent every field it shows on each save, and the server wrote them over
 * the table's overlay. Worse, "Read-only" is shown as one switch over a list:
 * a table with one read-only column (`created_by`) loaded with the switch on,
 * and saving anything — a description — wrote back *every* non-key column as
 * read-only.
 */
import { describe, expect, it, jest } from "@jest/globals";

// `tableModel` reads with `adminFetch`'s parsers; nothing here renders.
jest.mock("@rebasepro/app", () => ({}));

import { settingsMetaPatch, type DbTableInfo, type SettingsForm } from "../src/components/TableEditor/tableModel";

function table(meta: DbTableInfo["meta"]): DbTableInfo {
    return {
        schema: "public",
        name: "orders",
        key: "public.orders",
        slug: "orders",
        kind: "table",
        materialized: false,
        rlsEnabled: true,
        rlsForced: false,
        exposed: true,
        served: true,
        comment: null,
        rowEstimate: null,
        columns: [
            { name: "id", primaryKey: true },
            { name: "created_by", primaryKey: false },
            { name: "total", primaryKey: false }
        ].map(column => ({ ...column, key: column.name, dataType: "text", udtName: "text", nullable: false, defaultExpr: null, unique: false })),
        policies: [],
        indexes: [],
        foreignKeys: [],
        meta
    };
}

const loadedMeta: NonNullable<DbTableInfo["meta"]> = {
    slug: "orders",
    exposed: true,
    description: "Orders",
    softDelete: true,
    softDeleteColumn: "removed_at",
    history: true,
    readOnly: true
};

const unchanged: SettingsForm = {
    slug: "orders",
    description: "Orders",
    exposed: true,
    softDelete: true,
    history: true,
    readOnly: true
};

describe("settingsMetaPatch", () => {
    it("editing the description sends the description (and exposure), nothing else", () => {
        expect(settingsMetaPatch(table(loadedMeta), { ...unchanged, description: "All orders" }))
            .toEqual({ exposed: true, description: "All orders" });
    });

    it("leaves a partial read-only list alone unless the switch was flipped", () => {
        expect(settingsMetaPatch(table(loadedMeta), unchanged)).not.toHaveProperty("readonlyColumns");
        expect(settingsMetaPatch(table(loadedMeta), { ...unchanged, readOnly: false }))
            .toEqual({ exposed: true, readonlyColumns: [] });
        expect(settingsMetaPatch(table({ ...loadedMeta, readOnly: false }), unchanged))
            .toEqual({ exposed: true, readonlyColumns: ["created_by", "total"] });
    });

    it("keeps the soft-delete column it loaded, and sends it only when the switch moved", () => {
        expect(settingsMetaPatch(table(loadedMeta), unchanged)).not.toHaveProperty("softDeleteColumn");
        expect(settingsMetaPatch(table(loadedMeta), { ...unchanged, softDelete: false }))
            .toEqual({ exposed: true, softDeleteColumn: null });
        expect(settingsMetaPatch(table({ ...loadedMeta, softDelete: false, softDeleteColumn: null }), unchanged))
            .toEqual({ exposed: true, softDeleteColumn: "deleted_at" });
    });

    it("a cleared slug or description is sent as null", () => {
        expect(settingsMetaPatch(table(loadedMeta), { ...unchanged, slug: " ", description: "" }))
            .toEqual({ exposed: true, slug: null, description: null });
    });
});
