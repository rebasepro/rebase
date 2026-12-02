/**
 * A partial `meta` on `PATCH /admin/db/tables/:table` merges into the table's
 * API overlay; it does not reset what it leaves out.
 *
 * Studio's Settings tab sends the fields it shows (slug, description, exposed,
 * soft delete, history, read-only columns) and "Enable RLS & Expose" sends
 * `{ exposed: true }`. The upsert wrote every `corabase.table_meta` column from
 * the request, defaults for anything absent, so saving a description cleared
 * `tenantColumn`, `privateColumns` and `columnAccess` set through the API or
 * MCP: the data API then served every tenant's rows, private columns included.
 */
import { describe, expect, it } from "@jest/globals";
import type { SQLAdmin } from "@corabase/types";
import { createDbAdminRoutes } from "../src/baas/db-admin-routes";

type Row = Record<string, unknown>;

/**
 * Keeps `corabase.table_meta` in memory and applies its upsert as Postgres
 * would: every column on INSERT, only the `SET` list's columns on conflict.
 */
function tableMetaAdmin(rows: Map<string, Row>): SQLAdmin {
    return {
        executeSql: async (sql: string, options?: { params?: unknown[] }) => {
            const insert = /INSERT INTO "corabase"\."table_meta" \(([^)]*)\)/.exec(sql);
            if (!insert) return [];
            const columns = insert[1].split(",").map(c => c.trim()).filter(c => c !== "updated_at");
            const params = options?.params ?? [];
            const incoming: Row = Object.fromEntries(columns.map((column, i) => [column, params[i]]));
            const key = `${String(incoming.schema_name)}.${String(incoming.table_name)}`;
            const existing = rows.get(key);
            if (!existing) {
                rows.set(key, incoming);
                return [];
            }
            const setList = sql.slice(sql.indexOf("DO UPDATE SET"));
            for (const match of setList.matchAll(/(\w+) = EXCLUDED\.(\w+)/g)) {
                existing[match[1]] = incoming[match[2]];
            }
            return [];
        }
    };
}

function routes(rows: Map<string, Row>) {
    return createDbAdminRoutes({
        admin: tableMetaAdmin(rows),
        getServedTables: () => [],
        reloadSchema: async () => ({ tables: 0, revision: 0, unprotectedTables: [] })
    });
}

const patch = (body: unknown) => ({
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
});

/** The overlay an API/MCP caller set on `orders`. */
function seeded(): Map<string, Row> {
    return new Map([["public.orders", {
        schema_name: "public",
        table_name: "orders",
        slug: "orders",
        exposed: true,
        description: "Orders",
        soft_delete_column: "deleted_at",
        history_enabled: true,
        tenant_column: "org_id",
        tenant_source: JSON.stringify({ claim: "org_id" }),
        tenant_bypass_roles: ["admin", "support"],
        search_config: JSON.stringify({ columns: ["title"] }),
        column_access: JSON.stringify({ total: { read: ["admin"] } }),
        column_storage: JSON.stringify({ receipt: { bucket: "receipts" } }),
        private_columns: ["internal_notes"],
        readonly_columns: ["created_by"]
    }]]);
}

describe("PATCH /tables/:table with a partial meta", () => {
    it("changes the description and keeps the tenant, private and column-access settings", async () => {
        const rows = seeded();
        const res = await routes(rows).request("/tables/orders", patch({ schema: "public", meta: { description: "All orders" } }));
        expect(res.status).toBe(200);

        expect(rows.get("public.orders")).toEqual({ ...seeded().get("public.orders"), description: "All orders" });
    });

    it("\"Enable RLS & Expose\" ({ exposed: true }) touches nothing else", async () => {
        const rows = seeded();
        rows.get("public.orders")!.exposed = false;
        const res = await routes(rows).request("/tables/orders", patch({ schema: "public", rlsEnabled: true, meta: { exposed: true } }));
        expect(res.status).toBe(200);

        expect(rows.get("public.orders")).toEqual(seeded().get("public.orders"));
    });

    it("clears a setting the request sends empty", async () => {
        const rows = seeded();
        await routes(rows).request("/tables/orders", patch({ schema: "public", meta: { tenantColumn: null, privateColumns: [] } }));

        expect(rows.get("public.orders")).toMatchObject({ tenant_column: null, private_columns: [], column_access: JSON.stringify({ total: { read: ["admin"] } }) });
    });

    it("creates a missing overlay with defaults for what it leaves out", async () => {
        const rows = new Map<string, Row>();
        await routes(rows).request("/tables/invoices", patch({ schema: "public", meta: { description: "Invoices" } }));

        expect(rows.get("public.invoices")).toMatchObject({
            description: "Invoices",
            exposed: true,
            tenant_column: null,
            tenant_bypass_roles: ["admin"],
            private_columns: [],
            column_access: "{}"
        });
    });
});

describe("POST /tables (a new table) with meta", () => {
    it("replaces an overlay a dropped table of the same name left behind", async () => {
        const rows = seeded();
        const res = await routes(rows).request("/tables", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                schema: "public",
                name: "orders",
                columns: [{ name: "id", type: "uuid", primaryKey: true }],
                meta: { description: "New orders" }
            })
        });
        expect(res.status).toBe(201);

        expect(rows.get("public.orders")).toMatchObject({ description: "New orders", tenant_column: null, private_columns: [] });
    });
});
