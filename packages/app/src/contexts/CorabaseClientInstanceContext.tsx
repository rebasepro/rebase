import React from "react";

/**
 * Context that exposes the full CorabaseClient instance.
 * Used by the JS Editor to give developer scripts access to `client.data`, `client.auth`, etc.
 */
export const CorabaseClientInstanceContext = React.createContext<any>(undefined);

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseClientInstanceContext` in 0.39. */
export { CorabaseClientInstanceContext as RebaseClientInstanceContext };
