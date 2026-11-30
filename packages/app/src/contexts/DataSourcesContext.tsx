import React from "react";
import { DataSourceDefinition } from "@corabase/types";
import { CorabaseData } from "@corabase/cms-types";

/**
 * The data-source configuration provided to `<Corabase>`: the declared
 * definitions plus the built {@link CorabaseData} instances for direct/custom
 * transports.
 *
 * The actual path-based routing is assembled by the navigation layer (which
 * has the collection registry) via `resolveDataSource` + `buildRoutedCorabaseData`
 * and re-provided through `CorabaseDataContext`.
 *
 * @internal
 */
export interface DataSourcesContextValue {
    /** All declared data sources, keyed by data-source key. */
    registry: Record<string, DataSourceDefinition>;
    /**
     * Built {@link CorabaseData} for direct/custom data sources, keyed by
     * data-source key. Server-mediated sources are absent (they ride the
     * default client).
     */
    sources: Record<string, CorabaseData>;
}

const EMPTY: DataSourcesContextValue = { registry: {}, sources: {} };

/** @internal */
export const DataSourcesContext = React.createContext<DataSourcesContextValue>(EMPTY);

/**
 * Access the data-source configuration provided to `<Corabase>` via the
 * `dataSources` prop.
 * @internal
 */
export const useDataSources = (): DataSourcesContextValue => React.useContext(DataSourcesContext);
