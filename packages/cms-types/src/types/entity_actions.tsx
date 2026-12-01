import React from "react";

import type { SelectionController } from "../collections";
import type { FormContext } from "./entity_views";
import type { User } from "@corabase/types";
import type { CorabaseContext } from "../corabase_context";
import type { SidePanelController } from "../controllers/side_panel_controller";
import type { AdminCollection } from "@corabase/cms-types";

/**
 * A entity action is a custom action that can be performed on a entity.
 * They are displayed in the entity view and in the collection view.
 */
export interface EntityAction<M extends Record<string, unknown> = Record<string, unknown>, USER extends User = User> {
    /**
     * Title of the action
     */
    name: string;

    /**
     * Translation key for the name, looked up in the admin's translations
     * (`CorabaseTranslations`, or keys you add through the `translations` prop).
     * When set, the admin shows the translated text and falls back to
     * {@link name} where the key has no translation; when not, it shows
     * {@link name} as written. The built-in actions set it (`"edit"`,
     * `"copy"`, `"delete"`, …), so their names follow the admin language.
     */
    nameKey?: string;

    /**
     * Key of the action. You only need to provide this if you want to
     * override the default actions, or if you are not passing the action
     * directly to the `entityActions` prop of a collection.
     * You can define your actions at the app level, in which case you
     * must provide a key.
     * The default actions are:
     * - edit
     * - delete
     * - copy
     */
    key?: string;

    /**
     * Icon of the action: a Lucide icon name (`"FileBarChart"`) or an element.
     *
     * The name form is what lets a collection declare one from the config package,
     * which is plain `.ts` with no React dependency — an element would drag the
     * whole UI layer into a backend that only loads the collection for its schema.
     * It also matches how every other icon in a collection is written
     * (`admin.icon`, `entityViews[].icon`), which were already strings while this
     * one alone was not.
     */
    icon?: React.ReactElement | string;

    /**
     * Callback when the action is clicked
     * @param props
     */
    onClick(props: EntityActionClickProps<M, USER>): Promise<void> | void;

    /**
     * Optional callback in case you want to disable the action
     * @param props
     */
    isEnabled?(props: EntityActionClickProps<M, USER>): boolean;

    /**
     * Why the action is unavailable, asked only when {@link isEnabled} returns
     * false. A greyed-out item that does not say why reads as broken.
     *
     * Shown under the action's name in a menu, and as the tooltip of a
     * disabled button or icon. It receives the same props as `isEnabled`, so
     * the reason can name what is missing:
     * `disabledReason: ({ row }) => row?.email ? "Already sent" : "No email on file"`.
     *
     * A method, like `isEnabled`, and not a `string | function` property: a
     * function-typed property is checked strictly against `M`, which made an
     * `AdminCollection<Product>` no longer an `AdminCollection`.
     */
    disabledReason?(props: EntityActionClickProps<M, USER>): string | undefined;

    /**
     * When true, this action is rendered inline on each row in the list view.
     * By default, entity actions only appear in the table view and entity form.
     * Use this for actions that should be easily accessible regardless of view mode.
     */
    showActionsInListView?: boolean;

    /**
     * Whether the action waits in the overflow menu (⋮) or gets a button of
     * its own. Defaults to `true`: an action is a menu item until you say
     * otherwise.
     *
     * Set it to `false` for the action people open the record to run —
     * "Publish", "Recalculate tier", "Resend invoice" — and it shows:
     * - in the record's bar, on its edit form and its read-only view, as a
     *   labelled button ahead of Save. Where the bar runs short of room (a side
     *   panel, a dialog) the buttons drop their labels first, then the last
     *   ones declared fold back into the menu;
     * - in a table row, as an icon beside Edit while the row is hovered.
     *
     * The menu lists what is left in three groups: the collection's own
     * actions, then Copy, then Delete — last, and apart from the rest.
     */
    collapsed?: boolean;

    /**
     * Show this action on the record — its edit form and its read-only view —
     * and not only in the collection. Defaults to true.
     */
    includeInForm?: boolean;

}

export type EntityActionClickProps<M extends Record<string, unknown>, USER extends User = User> = {
    /**
     * The record the action runs on, as the server sends the row — the shape
     * `useRows` and `context.data` return: dates as ISO strings, a belongsTo
     * as its foreign-key column, `id` only where the table has that column. Absent where there is no
     * record yet (a new record's form).
     */
    row?: Record<string, unknown>;

    /**
     * The record's id. Present whenever {@link row} is.
     */
    id?: string | number;

    context?: CorabaseContext<USER>;

    /**
     * The collection path the record is at, subcollection segments included
     * (`authors/7/posts`).
     */
    path?: string;
    collection?: AdminCollection<M>;

    /**
     * Optional form context, present if the action is being called from a form.
     * This allows you to access the form state and methods, including modifying the form values.
     */
    formContext?: FormContext;

    /**
     * Present if this actions is being called from a side dialog only
     */
    sidePanelController?: SidePanelController;

    /**
     * Is the action being called from the collection view or from an open
     * record? `"form"` covers the record's read-only view too, where there is
     * no form and `formContext` is absent.
     */
    view: "collection" | "form";

    /**
     * If the action is rendered in the form, is it open in a side panel or full screen?
     */
    openEntityMode?: "side_panel" | "full_screen" | "split" | "dialog";

    /**
     * Optional selection controller, present if the action is being called from a collection view
     */
    selectionController?: SelectionController;

    /**
     * Highlight a record in the collection view, by its id. Present when the
     * action is called from a collection view.
     */
    highlightRow?: (id: string | number) => void;

    /**
     * Remove the highlight {@link highlightRow} set, by the record's id.
     */
    unhighlightRow?: (id: string | number) => void;

    /**
     * Optional function to navigate back (e.g. when deleting a entity or navigating from a form)
     */
    navigateBack?: () => void;

    /**
     * Callback to be called when the collection changes, e.g. after a entity is deleted or created.
     */
    onCollectionChange?: () => void;

};
