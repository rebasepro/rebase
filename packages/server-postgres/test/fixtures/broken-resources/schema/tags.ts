import { col, defineTable } from "@corabase/types";

/** One valid table, so the only thing wrong is the sibling `resources.ts`. */
export const tags = defineTable("tags", {
    columns: {
        id: col.integer().primaryKey().generatedByDefaultAsIdentity(),
        name: col.text()
    },
    rls: "admin-only"
});
