import { useMemo } from "react";
import { useCorabaseEmbedHost, useTableDescriptors, type TableDescriptorsState } from "@corabase/app";
import type { TableDescriptor } from "@corabase/types";

/**
 * The tables a panel scope renders: the ones handed to it (`tables` on
 * `<CorabaseCMS>` or `CollectionsProvider`, for embedding and tests), else in an
 * embedding (an MCP App view) the ones its host received, or else the ones the
 * server serves the signed-in caller.
 *
 * Given tables are ready at once and nothing is asked of the server.
 */
export function usePanelTables(handed: readonly TableDescriptor[] | undefined, enabled: boolean): TableDescriptorsState {
    const embedded = useCorabaseEmbedHost()?.tables;
    const given = handed ?? embedded;
    const served = useTableDescriptors({ enabled: enabled && given === undefined });
    const reload = served.reload;
    return useMemo<TableDescriptorsState>(() => given === undefined ? served : {
        tables: given,
        status: "ready",
        error: undefined,
        unavailable: false,
        unavailableReason: undefined,
        reload
    }, [given, served, reload]);
}
