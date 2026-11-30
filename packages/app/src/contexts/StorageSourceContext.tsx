import React from "react";
import { StorageSource } from "@corabase/types";

/**
 * Three states, and they mean different things:
 *
 * - `null` — outside `<Corabase>`.
 * - `undefined` — inside it, but the project configured no storage. `<Corabase>`
 *   already warns about this on the console.
 * - a source — the resolved default storage.
 *
 * See {@link CorabaseDataContext} for why the default is not `{}`.
 */
export const StorageSourceContext = React.createContext<StorageSource | null | undefined>(null);
