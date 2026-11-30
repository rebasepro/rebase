import { useContext } from "react";
import { CorabaseClientInstanceContext } from "../contexts/CorabaseClientInstanceContext";

/**
 * Hook to retrieve the full CorabaseClient instance from context.
 * Returns `undefined` if no client was provided to `<Corabase>`.
 */
export function useCorabaseClient<T = any>(): T | undefined {
    return useContext(CorabaseClientInstanceContext) as T | undefined;
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `useCorabaseClient` in 0.39. */
export { useCorabaseClient as useRebaseClient };
