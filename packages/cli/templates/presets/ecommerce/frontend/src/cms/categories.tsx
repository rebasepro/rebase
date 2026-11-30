import { customizeTable } from "@corabase/cms";
import type { categories } from "../../../backend/schema/categories";

export const categoriesCms = customizeTable<typeof categories>("categories", {
    icon: "Shapes",
    fieldOrder: ["id", "name", "slug", "description", "icon"],
    fields: {
        description: {
            multiline: true
        }
    }
});
