// Mutually recursive by design; the reference is only dereferenced inside the
// `target: () =>` thunk below, so module init order never matters.
// fallow-ignore-next-line circular-dependency
import { defineTable, col, rel } from "@corabase/server/schema";
import { LOCALES } from "../lib/locales.js";
import { products } from "./products.js";
export const productLocales = defineTable("product_locales", {
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        productId: col.uuid(),
        locale: col.enum(LOCALES).notNull(),
        name: col.text(),
        description: col.text()
    },
    relations: {
        product: rel.belongsTo(() => products)
    },
    rls: "inherit",
    history: true
});
//# sourceMappingURL=product_locales.js.map