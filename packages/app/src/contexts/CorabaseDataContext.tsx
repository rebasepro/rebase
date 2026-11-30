import React from "react";
import { CorabaseData } from "@corabase/cms-types";

/**
 * `null` outside `<Corabase>`, so {@link useData} can say so.
 *
 * The default used to be `{} as CorabaseData` — a lie the type system agreed
 * with. A hook called outside the tree handed back an empty object, and the
 * first thing anyone does with it is `data.table("posts")`, which fails as
 * "data.table is not a function" somewhere in a component's render. That
 * names neither the hook nor the missing provider.
 */
export const CorabaseDataContext = React.createContext<CorabaseData | null>(null);

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseDataContext` in 0.39. */
export { CorabaseDataContext as RebaseDataContext };
