import { defineTable, col, rel } from "@corabase/server/schema";
import { posts } from "./posts.js";
export const tags = defineTable("tags", {
    columns: {
        id: col.uuid().primaryKey().defaultRandom(),
        name: col.text().notNull()
    },
    relations: {
        posts: rel.manyToMany(() => posts)
    },
    rls: "inherit",
    history: true
});
//# sourceMappingURL=tags.js.map