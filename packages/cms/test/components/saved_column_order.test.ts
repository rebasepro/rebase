import { describe, expect, it } from "@jest/globals";
import type { AdminCollection } from "@rebasepro/cms-types";
import { savedColumnOrder } from "../../src/components/CollectionViewBinding/fields";

/**
 * Dragging a column header saves the new order as the visitor's own. It kept
 * only the property columns, so every computed column and every child view's
 * jump column fell out of the saved order on the first drag — and out of the
 * table, on every reload after.
 */
const customers = {
    slug: "customers",
    name: "Customers",
    properties: {
        id: { type: "string", name: "Id" },
        name: { type: "string", name: "Name" },
        address: { type: "map", name: "Address", properties: { city: { type: "string", name: "City" } } }
    },
    additionalFields: [{ key: "lifetime_value", name: "Lifetime value", Builder: () => null }]
} as AdminCollection;

describe("the column order a drag saves", () => {
    it("keeps the computed and child-view columns where they were dropped", () => {
        const dragged = [
            { key: "id", frozen: true },
            { key: "lifetime_value" },
            { key: "name" },
            { key: "subcollection:orders" },
            { key: "address.city" }
        ];
        expect(savedColumnOrder(dragged, customers, ["lifetime_value", "subcollection:orders"]))
            .toEqual(["lifetime_value", "name", "subcollection:orders", "address.city"]);
    });

    it("leaves out frozen columns, the panel's row actions, unknown keys and repeats", () => {
        const dragged = [
            { key: "name" },
            { key: "__row_actions" },
            { key: "gone" },
            { key: "name" },
            { key: "lifetime_value", frozen: true }
        ];
        expect(savedColumnOrder(dragged, customers, ["lifetime_value", "__row_actions"])).toEqual(["name"]);
    });
});
