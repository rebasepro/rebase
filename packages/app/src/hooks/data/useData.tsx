import { useContext } from "react";
import { CorabaseData } from "@corabase/cms-types";
import { CorabaseDataContext } from "../../contexts/CorabaseDataContext";

/**
 * The admin's own data layer: every collection routed to its data source,
 * read in the admin's `Entity` view model. An app reads rows with `useRows`,
 * `useRow` and `context.data`, and writes them with `useRowWrites`.
 *
 * @internal
 */
export const useData = (): CorabaseData => {
    const data = useContext(CorabaseDataContext);
    if (!data) throw new Error("useData must be used inside <Corabase>");
    return data;
};
