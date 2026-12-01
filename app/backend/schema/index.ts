export { products } from "./products";
export { orders } from "./orders";
export { customers } from "./customers";
export { orderItems } from "./order_items";
export { productLocales } from "./product_locales";
export { posts } from "./posts";
export { authors } from "./authors";
export { tags } from "./tags";
export { tickets } from "./tickets";
export { exercises } from "./exercises";
export { users } from "./users";

export const defaultRls = [
    { operation: "select", access: "public" },
    // `editor` is what a demo visitor signs up as (`defaultRole` in
    // src/index.ts): the demo is there to be edited, and the hourly reset
    // restores it. `users` keeps its own admin-only rules.
    { operations: ["insert", "update", "delete"], roles: ["admin", "editor"] }
] as const;
