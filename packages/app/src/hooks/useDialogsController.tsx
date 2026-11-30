import type { DialogsController } from "@corabase/cms-types";
import { useContext } from "react";
import { DialogsControllerContext } from "../contexts/DialogsProvider";
;

/**
 * Use this hook to open a dialog imperatively.
 * Alternatively, you can use dialogs declaratively using the `Dialog` component.
 *
 * Consider that in order to use this hook you need to have a parent
 * `Corabase`
 *
 * @group Hooks and utilities
 */
export const useDialogsController = (): DialogsController => {
    const controller = useContext(DialogsControllerContext);
    if (!controller) throw new Error("useDialogsController must be used inside <Corabase>");
    return controller;
};
