/**
 * The one declaration a project writes to type its data with no codegen run:
 * its `backend/schema` module, registered on `@corabase/types`' `Register`.
 */
declare module "@corabase/types" {
    interface Register {
        tables: typeof import("../src/typed-sdk/schema");
    }
}

export {};
