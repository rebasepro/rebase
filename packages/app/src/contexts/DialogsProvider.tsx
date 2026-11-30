import type { DialogControllerEntryProps, DialogsController } from "@corabase/cms-types";
import React, { PropsWithChildren, useCallback, useRef, useState, useMemo } from "react";
;

/** `null` outside `<Corabase>` — see `CorabaseDataContext`. */
export const DialogsControllerContext = React.createContext<DialogsController | null>(null);

export const DialogsProvider: React.FC<PropsWithChildren> = ({ children }) => {

    const [dialogEntries, setDialogEntries] = useState<DialogControllerEntryProps[]>([]);
    const dialogEntriesRef = useRef<DialogControllerEntryProps[]>(dialogEntries);

    const updateDialogEntries = (newPanels: DialogControllerEntryProps<any>[]) => {
        dialogEntriesRef.current = newPanels;
        setDialogEntries(newPanels);
    };

    const close = useCallback(() => {

        if (dialogEntries.length === 0)
            return;

        const updatedPanels = [...dialogEntriesRef.current.slice(0, -1)];
        updateDialogEntries(updatedPanels);

    }, [dialogEntries]);

    const open = useCallback(<T extends object = object>(dialogEntry: DialogControllerEntryProps<T>) => {

        const updatedPanels = [...dialogEntriesRef.current, dialogEntry];
        updateDialogEntries(updatedPanels);

        return {
            closeDialog: () => {
                const updatedPanels = dialogEntriesRef.current.filter(e => e.key !== dialogEntry.key);
                updateDialogEntries(updatedPanels);
            }
        }
    }, [dialogEntries]);

    const dialogsController = useMemo(() => ({
        open,
        close
    }), [open, close]);

    return (
        <DialogsControllerContext.Provider value={dialogsController}>
            {children}
            {dialogEntries.map((entry, i) => <entry.Component
                key={`dialog_${i}`}
                open={true}
                closeDialog={close}
                {...entry.props}
            />)}
        </DialogsControllerContext.Provider>
    );
};
