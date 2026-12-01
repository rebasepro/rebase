import type { CorabaseClient, User } from "@corabase/types";
import type { CorabaseProps } from "../src/core/CorabaseProps";

/**
 * `<Corabase client={...}>` has to accept the client a project actually built.
 *
 * `CorabaseProps` was generic over `USER` and not over the database, so its
 * `client` prop was pinned to `CorabaseClient` — that is, `CorabaseClient<unknown>`,
 * whose `data` is the untyped branch of `CorabaseSdkData`: an index signature
 * `[slug: string]: SDKTableClient`. Reaching `data.products` through it
 * yields `SDKTableClient<Record<string, unknown>>`, so every row a project
 * generated types for came back untyped — and the saas console, which passes a
 * client built against a generated `Database`, could not compile at all.
 *
 * There is no runtime here on purpose. These are assertions tsc makes, and the
 * file is named `.type-test.ts` rather than `.test.ts` so jest does not try to
 * execute declarations that emit nothing. `tsconfig.tests.json` names it
 * individually — an unread type fixture asserts precisely nothing, which is the
 * failure mode this repo has been bitten by more than once.
 *
 * Written as assignments rather than `T extends U ? ... : never`: a conditional
 * type uses a laxer relation, and the first draft of this file went on
 * compiling with the bug put back. Verified by restoring `client?: CorabaseClient`
 * and watching `pnpm typecheck` go red here.
 */

/** A generated `Database`, in the shape codegen emits. */
type Database = {
    products: {
        Row: { id: string; title: string; price: number };
        Insert: { title: string; price: number };
        Update: { title?: string; price?: number };
    };
    orders: {
        Row: { id: string; total: number };
    };
};

declare const typedClient: CorabaseClient<Database>;
declare const untypedClient: CorabaseClient;

/** The assignment a JSX prop performs, with and without a type argument. */
export const typedProp: CorabaseProps<User, Database>["client"] = typedClient;
export const untypedProp: CorabaseProps<User>["client"] = untypedClient;

/** `DB` defaults to `unknown`, so existing callers need no type argument. */
export const defaulted: CorabaseProps<User, unknown>["client"] = untypedProp;

/**
 * The row type survives the trip through the prop.
 *
 * Asserted in both directions: a widening to `Record<string, unknown>` is
 * assignable *from* nothing useful but would otherwise pass as a supertype, so
 * only the round trip catches the regression. This is the line that goes red.
 */
type Products = NonNullable<CorabaseProps<User, Database>["client"]>["data"]["products"];
type ProductRow = Awaited<ReturnType<Products["find"]>>["data"][number];
declare const productRow: ProductRow;

export const exactRow: { id: string; title: string; price: number } = productRow;
export const roundTrip: ProductRow = exactRow;
