import React from "react";
import { render } from "@testing-library/react";
import type { AdminCollection, CollectionConfig } from "@rebasepro/cms-types";
import { useColumnIds } from "../../src/components/common/useColumnsIds";

/**
 * A column order lists some columns; it never hides the rest.
 *
 * Dragging a column header saved the new order with the property columns
 * only, and an order read back drew every property it left out after the
 * ones it named — but not an additional field, nor a child view's column. So
 * the first drag took every computed column off the table, for good: the
 * order is the visitor's saved preference, and nothing offered them back.
 */

const orders: CollectionConfig = {
    slug: "orders",
    name: "Orders",
    table: "orders",
    properties: { id: { type: "string" }, total: { type: "number" } }
};

const customers = (extra: Record<string, unknown> = {}): AdminCollection => ({
    slug: "customers",
    name: "Customers",
    table: "customers",
    properties: {
        id: { type: "string" },
        name: { type: "string" },
        email: { type: "string" }
    },
    additionalFields: [{ key: "lifetime_value", name: "Lifetime value", Builder: () => null }],
    relations: [
        { kind: "hasMany", relationName: "orders", target: () => orders, foreignKeyOnTarget: "customer_id" }
    ],
    ...extra
});

function columnsOf(collection: AdminCollection, includeSubcollections = true): string[] {
    const state: { current?: { key: string }[] } = {};
    function Probe() {
        state.current = useColumnIds(collection, includeSubcollections);
        return null;
    }
    render(React.createElement(Probe));
    return state.current!.map(c => c.key);
}

describe("a saved column order", () => {
    it("draws the computed and child-view columns it leaves out, after the ones it names", () => {
        // What a drag used to save: the property columns, reordered.
        expect(columnsOf(customers({ propertiesOrder: ["email", "name", "id"] })))
            .toEqual(["email", "name", "id", "lifetime_value", "subcollection:orders"]);
    });

    it("keeps them where it names them", () => {
        expect(columnsOf(customers({ propertiesOrder: ["lifetime_value", "email", "subcollection:orders", "name", "id"] })))
            .toEqual(["lifetime_value", "email", "subcollection:orders", "name", "id"]);
    });

    it("adds no child-view column where the table shows none", () => {
        expect(columnsOf(customers({ propertiesOrder: ["email", "name", "id"] }), false))
            .toEqual(["email", "name", "id", "lifetime_value"]);
    });

    it("adds no button column for a relation whose own column is drawn", () => {
        // The relation, declared as a property, has a column showing the
        // child rows; its jump-to-tab button would repeat the heading.
        const collection: AdminCollection = {
            slug: "customers_2",
            name: "Customers",
            table: "customers_2",
            properties: {
                id: { type: "string" },
                orders: { type: "relation", relation: { kind: "hasMany", target: () => orders, foreignKeyOnTarget: "customer_id" } }
            },
            propertiesOrder: ["id"]
        };
        expect(columnsOf(collection)).toEqual(["id", "orders"]);
    });
});
