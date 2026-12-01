import type { NavigationEntry } from "@corabase/cms-types";
import React, { useContext } from "react";
import { ChevronDownIcon, cls, iconSize, Typography } from "@corabase/ui";

import { IconForView, getIcon } from "@corabase/app";
import { DrawerNavigationItem, DrawerNavigationItemProps } from "./DrawerNavigationItem";
import { DrawerExpansionContext } from "./drawer_expansion";
import { useComponentOverride, useNavigationGroupLabel } from "@corabase/app";
import { NAVIGATION_DEFAULT_GROUP_NAME } from "../hooks/navigation/utils";

export interface DrawerNavigationGroupProps {
    /**
     * Group name to display in header
     */
    group: string;
    /**
     * Navigation entries in this group
     */
    entries: NavigationEntry[];
    /**
     * Whether the group is collapsed
     */
    collapsed: boolean;
    /**
     * Callback when collapse state should toggle
     */
    onToggleCollapsed: () => void;
    /**
     * Whether the drawer is in open (expanded) state
     */
    drawerOpen: boolean;
    /**
     * Optional actions to render in the group header (e.g., "Add collection" button)
     */
    headerActions?: React.ReactNode;
    /**
     * Optional callback when a navigation item is clicked
     */
    onItemClick?: (entry: NavigationEntry) => void;
    /**
     * Hide the group header (title and expandable panel)
     */
    hideHeader?: boolean;
    /**
     * Lucide icon name for the group header, from `NavigationGroupMapping.icon`.
     *
     * It decorates the header and nothing else: the entries below are untouched and
     * keep their own icons. An app that wants the categorised look — rows giving up
     * their icons to indent under the group — builds it in its own drawer, by
     * overriding `Shell.DrawerNavigationItem` and passing `indented`.
     */
    icon?: string;
}

/**
 * Shared drawer navigation group component used by both DefaultDrawer and CorabaseCloudDrawer.
 * Renders a collapsible group with header and navigation items.
 */
export function DrawerNavigationGroup({
    group,
    entries,
    collapsed,
    onToggleCollapsed,
    drawerOpen,
    headerActions,
    onItemClick,
    hideHeader,
    icon
}: DrawerNavigationGroupProps) {
    // The group name is the identifier everything else keys off — the icon
    // mapping, the collapse memory, `AppView.group`. Only the header is
    // translated, and only for the groups Corabase itself ships.
    const groupLabel = useNavigationGroupLabel();
    const ResolvedDrawerNavigationItem = useComponentOverride("Shell.DrawerNavigationItem", DrawerNavigationItem);

    // Inside the stock drawer, the stock rows follow the drawer themselves (see
    // DrawerNavigationItem), so they are handed a `drawerOpen` that does not
    // change with the hover and are not re-rendered by it. An app's own row is
    // still told the drawer's state, as it always was.
    const rowsFollowDrawer = useContext(DrawerExpansionContext) !== null
        && ResolvedDrawerNavigationItem === DrawerNavigationItem;
    const rowDrawerOpen = rowsFollowDrawer ? false : drawerOpen;

    // The icon decorates the header, and stops there. It used to also strip the
    // entries of theirs and indent them, which made a per-app styling choice into
    // framework behaviour: every project that labelled a group with an icon lost the
    // icons on its rows, with nothing to turn it off. An app that wants that look
    // now opts into it in its own drawer — see `indented` on
    // {@link DrawerNavigationItem}.
    const groupIcon = !hideHeader && drawerOpen ? getIcon(icon, undefined, undefined, "small") : undefined;
    return (
        <div
            className={cls("mx-2 flex flex-col", drawerOpen ? "my-2" : "my-1")}
            key={`drawer_group_${group}`}
        >
            {/* Group Header — collapses cleanly when the rail is narrow so
                collapsed icon clusters don't carry 28px ghost gaps. */}
            {!hideHeader && (
                <>
                    {!drawerOpen && (
                        <div className="mx-3 my-1.5 border-t border-hairline" aria-hidden="true"/>
                    )}
                    {/* Hidden by height and opacity while the rail is
                        narrow; `inert` takes the header's actions out of the
                        tab order and the accessibility tree with it. */}
                    <div
                        inert={!drawerOpen}
                        className={cls(
                            "flex flex-row items-center transition-all duration-150",
                            drawerOpen
                                ? "pl-3 pr-2 py-1 opacity-100 cursor-pointer hover:bg-surface-hover rounded-lg"
                                : "h-0 py-0 overflow-hidden opacity-0 pointer-events-none"
                        )}
                        onClick={drawerOpen ? onToggleCollapsed : undefined}
                    >
                        <ChevronDownIcon
                            size={iconSize.small}
                            className={cls(
                                "text-text-disabled dark:text-text-disabled-dark transition-transform duration-200 mr-1",
                                collapsed ? "-rotate-90" : "rotate-0"
                            )}
                        />
                        {groupIcon && (
                            <span className="shrink-0 mr-2 flex items-center text-text-secondary dark:text-text-secondary-dark [&>svg]:size-4">
                                {groupIcon}
                            </span>
                        )}
                        <Typography
                            variant={"micro"}
                            color={"disabled"}
                            className="flex-grow truncate"
                        >
                            {groupLabel(group || NAVIGATION_DEFAULT_GROUP_NAME)}
                        </Typography>
                        {headerActions && (
                            <div onClick={(e) => e.stopPropagation()}>
                                {headerActions}
                            </div>
                        )}
                    </div>
                </>
            )}

            {/* Collapsible Content */}
            <div
                className={cls(
                    "transition-all duration-200 ease-in-out",
                    "overflow-hidden",
                    !hideHeader && "dark:bg-transparent",
                    "rounded-lg",
                    (!hideHeader && collapsed) ? "max-h-0 opacity-0" : "max-h-[2000px] opacity-100"
                )}
            >
                {entries.map((entry) => (
                    <DrawerNavigationEntry
                        key={entry.id}
                        entry={entry}
                        Item={ResolvedDrawerNavigationItem}
                        drawerOpen={rowDrawerOpen}
                        onItemClick={onItemClick}
                    />
                ))}
            </div>
        </div>
    );
}

/**
 * One row, memoised on the entry: its icon element and click handler are made
 * here, once per entry, so a group re-rendering (its header follows the hover)
 * hands its rows nothing new.
 */
const DrawerNavigationEntry = React.memo(function DrawerNavigationRow({
    entry,
    Item,
    drawerOpen,
    onItemClick
}: {
    entry: NavigationEntry,
    Item: React.ComponentType<DrawerNavigationItemProps>,
    drawerOpen: boolean,
    onItemClick?: (entry: NavigationEntry) => void
}) {
    return <Item
        icon={<IconForView collectionOrView={entry.collection ?? entry.view} size={"small"}/>}
        drawerOpen={drawerOpen}
        onClick={() => onItemClick?.(entry)}
        url={entry.url}
        name={entry.name}
    />;
});
