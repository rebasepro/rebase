import type { NavigationEntry, NavigationResult } from "@corabase/cms-types";
import React, { useCallback, useMemo } from "react";

import { useCollapsedGroups, buildCollapsedDefaults, useLargeLayout, useAdminModeController, useAuthController, useModeController, useTranslation, useSlot, useCorabaseContext, useAnalyticsController, useCorabaseRegistry, useComponentOverride } from "@corabase/app";
import type { AdminModeController } from "@corabase/app";
import { useUrlController } from "../hooks/navigation/contexts/UrlContext";
import { useNavigationStateController } from "../hooks/navigation/contexts/NavigationStateContext";


import { Link, useNavigate } from "react-router";
import { AnalyticsEvent } from "@corabase/cms-types";
import {
    Avatar,
    ChevronsLeftIcon,
    ChevronsRightIcon,
    cls,
    iconSize,
    IconButton,
    LanguagesIcon,
    LogOutIcon,
    Menu,
    MenuItem,
    MoonIcon,
    SearchIcon,
    Separator,
    SettingsIcon,
    Skeleton,
    SunIcon,
    SunMoonIcon,
    ToggleButtonGroup,
    Tooltip,
    Typography
} from "@corabase/ui";
import { DrawerNavigationGroup } from "./DrawerNavigationGroup";
import { openCommandPalette } from "./CommandPalette";
import { DrawerExpansionContext, useDrawerExpansion } from "./drawer_expansion";
import { LanguageToggle, McpConnectButton, CorabaseLogo, RlsSimulatorBar, useCanConnectMcp, useCanSimulateAccess } from "@corabase/app";
import { useApp } from "./app/useApp";
import { BrandLogo } from "./BrandLogo";

/**
 * Default drawer used in the admin.
 *
 * When no `children` are provided, renders the full admin navigation
 * (collection groups, mode switch, plugin slots).
 *
 * When `children` **are** provided, renders the shared drawer shell
 * (logo, scrollable area, footer actions, collapse toggle) with the
 * custom content injected in the scrollable area. This lets consumers
 * like the SaaS dashboard reuse the identical structural layout while
 * supplying their own navigation items.
 *
 * @group Core
 */
export function DefaultDrawer({
    title,
    logo,
    logoDark,
    logoDestination,
    children,
    footerActions,
    className,
    style
}: {
    title?: React.ReactNode;
    logo?: string;
    /** The logo for the dark theme. Falls back to `logo`. */
    logoDark?: string;
    logoDestination?: string;
    /**
     * Custom navigation content for the drawer.
     * When provided, replaces the default admin navigation (collection groups,
     * mode switch, slots). The shared shell (logo, scroll area, footer
     * actions, collapse toggle) is still rendered around it.
     */
    children?: React.ReactNode;
    /**
     * Custom content for the drawer footer actions area (language, theme, user menu).
     * - `undefined` — renders the default `DrawerFooterActions`.
     * - `null` — renders nothing (hides the footer actions).
     * - `ReactNode` — renders the provided custom content.
     */
    footerActions?: React.ReactNode | null;
    className?: string;
    style?: React.CSSProperties;
}) {

    const {
        drawerHovered,
        drawerOpen,
        openDrawer,
        closeDrawer,
        logo: appLogo,
        logoDark: appLogoDark
    } = useApp();

    // A drawer given its own `logo` does not borrow the app's dark variant:
    // that one was drawn for a different image.
    const resolvedLogo = logo ?? appLogo;
    const resolvedLogoDark = logo ? logoDark : (logoDark ?? appLogoDark);

    const scrollRef = React.useRef<HTMLDivElement>(null);
    const [scrolled, setScrolled] = React.useState(false);

    // Open, pinned or floating under the pointer. The rows read it from the
    // `data-expanded` attribute (through CSS) and the expansion store, not as a
    // prop, so the rail opening under the pointer re-renders none of them.
    const expanded = drawerOpen || drawerHovered;
    const expansion = useDrawerExpansion(expanded);

    const handleScroll = () => {
        if (scrollRef.current) {
            setScrolled(scrollRef.current.scrollTop > 0);
        }
    };

    return (
        <div role="navigation" aria-label="Main navigation"
            data-expanded={expanded}
            className={cls("group/drawer flex flex-col h-full relative grow w-full", className)} style={style}>

            <DrawerLogo
                logo={resolvedLogo}
                logoDark={resolvedLogoDark}
                title={title}
                logoDestination={logoDestination}
                drawerOpen={drawerOpen}
                drawerHovered={drawerHovered}
            />

            <div
                ref={scrollRef}
                onScroll={handleScroll}
                className={"flex-grow min-h-0 overflow-y-auto overflow-x-hidden no-scrollbar px-2"}
                style={{
                    maskImage: scrolled
                        ? "linear-gradient(to bottom, transparent 0, black 20px, black calc(100% - 20px), transparent 100%)"
                        : "linear-gradient(to bottom, black 0, black calc(100% - 20px), transparent 100%)"
                }}>
                <DrawerExpansionContext.Provider value={expansion}>
                    {children ?? <AdminNavigationContent />}
                </DrawerExpansionContext.Provider>
            </div>

            {footerActions !== null && (
                footerActions !== undefined
                    ? footerActions
                    : <DrawerFooterActions
                        drawerOpen={drawerOpen}
                        drawerHovered={drawerHovered}
                    />
            )}

            <DrawerToggle
                drawerOpen={drawerOpen}
                drawerHovered={drawerHovered}
                openDrawer={openDrawer}
                closeDrawer={closeDrawer}
            />
        </div>
    );
}

/**
 * Default admin navigation content — rendered inside DefaultDrawer when no
 * custom `children` are provided.  Contains the mode switch, navigation
 * groups, and header / footer plugin slots.
 */
function AdminNavigationContent() {

    const {
        drawerHovered,
        drawerOpen,
        closeDrawer,
        closeHover
    } = useApp();

    const analyticsController = useAnalyticsController();
    const navigationState = useNavigationStateController();
    const context = useCorabaseContext();

    const largeLayout = useLargeLayout();
    const adminModeController = useAdminModeController();
    const registry = useCorabaseRegistry();
    const ResolvedDrawerNavigationGroup = useComponentOverride("Shell.DrawerNavigationGroup", DrawerNavigationGroup);

    const allNavigationEntries = navigationState.topLevelNavigation?.navigationEntries ?? [];

    // Build a set of Studio-only dev view slugs so we can distinguish them from
    // admin custom views added via <CorabaseCMS views={...}> or plugins.
    const studioViewSlugs = useMemo(() => {
        const slugs = new Set<string>();
        (registry.studioConfig?.devViews ?? []).forEach(v => slugs.add(v.slug));
        return slugs;
    }, [registry]);

    // Studio mode shows Studio dev views + admin entries (Users/Roles).
    // Content mode shows collections, admin custom views, and admin entries — but not Studio dev views.
    const filteredEntries = adminModeController.mode === "studio"
        ? allNavigationEntries.filter(e => (e.type === "view" && studioViewSlugs.has(e.slug)) || e.type === "admin")
        : allNavigationEntries.filter(e => e.type !== "view" || !studioViewSlugs.has(e.slug));

    // Derive groups from the filtered entries, preserving the order from topLevelNavigation.groups
    const entryGroups = new Set(filteredEntries.map(e => e.group).filter(Boolean));
    const orderedGroups = navigationState.topLevelNavigation?.groups ?? [];
    const groupsToRender = [
        ...orderedGroups.filter(g => entryGroups.has(g)),
        ...[...entryGroups].filter(g => !orderedGroups.includes(g))
    ];

    // Group header icons, declared on `navigationGroupMappings`. Keyed by name
    // because that is what a navigation entry's `group` holds.
    const groupIcons = useMemo(() => {
        const icons = new Map<string, string>();
        (registry.cmsConfig?.navigationGroupMappings ?? []).forEach(mapping => {
            if (mapping.icon) icons.set(mapping.name, mapping.icon);
        });
        return icons;
    }, [registry.cmsConfig?.navigationGroupMappings]);

    // Collapsible groups state - using "drawer" namespace for independent state from home page
    const collapsedDefaults = useMemo(
        () => buildCollapsedDefaults(registry.cmsConfig?.navigationGroupMappings, "drawer"),
        [registry.cmsConfig?.navigationGroupMappings]
    );
    const { isGroupCollapsed, toggleGroupCollapsed } = useCollapsedGroups(groupsToRender, "drawer", collapsedDefaults);

    const headerSlot = useSlot("navigation.header", { drawerOpen,
drawerHovered,
context });
    const footerSlot = useSlot("navigation.footer", { drawerOpen,
drawerHovered,
context });

    // The same handler across a hover: every row is handed it.
    const onItemClick = useCallback((view: NavigationEntry) => {
        const eventName: AnalyticsEvent = view.type === "collection"
            ? "drawer_navigate_to_collection"
            : (view.type === "view" ? "drawer_navigate_to_view" : "unmapped_event");
        analyticsController.onAnalyticsEvent?.(eventName, { url: view.url });
        if (!largeLayout) {
            closeDrawer();
        } else if (!drawerOpen) {
            closeHover();
        }
    }, [analyticsController, largeLayout, drawerOpen, closeDrawer, closeHover]);

    if (!navigationState.topLevelNavigation)
        return null;

    const drawerVisuallyOpen = drawerOpen || drawerHovered;

    return (
        <>
            {registry.studioConfig && (
                <DrawerModeSwitch
                    drawerOpen={drawerOpen}
                    drawerHovered={drawerHovered}
                />
            )}

            {headerSlot}

            {groupsToRender.map((group) => {
                const entriesInGroup = filteredEntries.filter(e => e.group === group);
                return (
                    <ResolvedDrawerNavigationGroup
                        key={`drawer_group_${group}`}
                        group={group}
                        entries={entriesInGroup}
                        collapsed={isGroupCollapsed(group)}
                        onToggleCollapsed={() => toggleGroupCollapsed(group)}
                        drawerOpen={drawerVisuallyOpen}
                        onItemClick={onItemClick}
                        icon={groupIcons.get(group)}
                    />
                );
            })}

            {footerSlot}
        </>
    );
}

export function DrawerLogo({
    logo,
    logoDark,
    title,
    logoDestination = "/",
    drawerOpen,
    drawerHovered
}: {
    logo?: string;
    logoDark?: string;
    title?: React.ReactNode;
    logoDestination?: string;
    drawerOpen: boolean;
    drawerHovered: boolean;
}) {

    const showFullContent = drawerOpen || drawerHovered;
    const { t } = useTranslation();

    return (
        <div className="flex flex-row items-center shrink-0 pt-4 pb-0 px-2">
            {/* Logo — always visible */}
            {/* Named explicitly because neither branch below carries text: the
                stock `CorabaseLogo` is a bare <svg> with no <title>, and a custom
                `logo` only ever gets the generic alt "Logo", which names the image
                rather than saying where the link goes. The title link beside it is
                no help either — it renders only when a `title` is set. */}
            <Link
                className="shrink-0 flex items-center justify-center w-[56px] h-[40px]"
                to={logoDestination}
                aria-label={t("home", { defaultValue: "Home" })}
            >
                {logo
                    ? <BrandLogo logo={logo} logoDark={logoDark} className="w-[28px] h-[28px] object-contain"/>
                    : <CorabaseLogo width="28px" height="28px"/>
                }
            </Link>

            {/* Title + quick search trigger (fades in when expanded or hovered).
                `overflow-hidden` is what lets the width animate from 0, and it
                clips the search button's focus ring, which is painted 2px
                outside the button, and the row is exactly the button's
                height, so whenever the drawer was expanded (open, or hovered)
                the ring lost its top and bottom. `py-0.5 -my-0.5` gives the ring
                those 2px inside the clip without moving anything. Collapsed,
                the row is 0px wide and transparent, so `inert` takes its link
                and button out of the tab order, as the mode switch below does:
                Tab used to stop on a search button nobody could see. */}
            <div
                inert={!showFullContent}
                className={cls(
                    "flex flex-row items-center justify-between gap-1 overflow-hidden py-0.5 -my-0.5 transition-all duration-200 ease-in-out",
                    showFullContent ? "opacity-100 w-full ml-1 pr-1" : "opacity-0 w-0 ml-0"
                )}
            >
                {title ? (
                    <Link
                        className="visited:text-inherit dark:visited:text-inherit block truncate min-w-0"
                        to={logoDestination}
                    >
                        {typeof title === "string"
                            ? <Typography variant="subtitle1" noWrap className="truncate">{title}</Typography>
                            : title
                        }
                    </Link>
                ) : <span />}
                <Tooltip title={t("search", { defaultValue: "Search" })} shortcut={["⌘", "K"]} side="bottom">
                    <IconButton
                        size="small"
                        aria-label={t("search", { defaultValue: "Search" })}
                        onClick={openCommandPalette}
                        className="shrink-0 text-surface-500 hover:text-text-primary dark:hover:text-text-primary-dark"
                    >
                        <SearchIcon size={iconSize.smallest} />
                    </IconButton>
                </Tooltip>
            </div>
        </div>
    );
}

/**
 * Toggle button at the bottom of the drawer.
 * Uses double-chevron icons to indicate collapse/expand direction.
 */
export function DrawerToggle({
    drawerOpen,
    drawerHovered,
    openDrawer,
    closeDrawer
}: {
    drawerOpen: boolean;
    drawerHovered: boolean;
    openDrawer: () => void;
    closeDrawer: () => void;
}) {
    const isExpanded = drawerOpen;
    const isHovered = drawerHovered && !drawerOpen;
    const showFullContent = isExpanded || isHovered;

    const [wantsTooltip, setWantsTooltip] = React.useState(false);
    // See {@link DrawerNavigationItem}: a masked tooltip never hears the pointer
    // leave, so the stale state is dropped as the mask goes on.
    if (showFullContent && wantsTooltip) setWantsTooltip(false);

    const { t } = useTranslation();

    return (
        <div className="shrink-0 mt-auto px-4 pt-0.5 pb-2">
            <Tooltip
                title={isExpanded ? t("collapse") : t("expand")}
                // The row spells out "Collapse"/"Expand" itself whenever it is wide
                // enough to show the label — expanded, or floating open under the
                // pointer. A tooltip repeating that word is noise; it earns its
                // place only on a bare rail, where the chevron stands alone.
                //
                // Masked, not withheld: see {@link DrawerNavigationItem} for why
                // this stays controlled in both states.
                open={!showFullContent && wantsTooltip}
                onOpenChange={setWantsTooltip}
                side="right"
                sideOffset={12}
                asChild={true}
            >
                <button
                    type="button"
                    className={cls(
                        "flex flex-row items-center rounded-lg cursor-pointer w-full",
                        "hover:bg-surface-hover",
                        "transition-colors duration-150",
                        "py-2"
                    )}
                    aria-expanded={isExpanded}
                    aria-label={isExpanded ? t("collapse") : t("expand")}
                    onClick={() => isExpanded ? closeDrawer() : openDrawer()}
                >
                    {/* 44px in both states, on the same grid as the rows above and
                        for the same reason: the rail floats open under the pointer,
                        and a slot that changed width with it walked the chevron
                        sideways on hover. See the note in DrawerNavigationItem. */}
                    <div className="shrink-0 flex items-center justify-center w-[44px] h-[24px] text-surface-500 dark:text-surface-400">
                        {isExpanded
                            ? <ChevronsLeftIcon size={iconSize.small}/>
                            : <ChevronsRightIcon size={iconSize.small}/>
                        }
                    </div>
                    <div className={cls(
                        "overflow-hidden transition-all duration-200 ease-in-out",
                        showFullContent ? "opacity-100 w-auto" : "opacity-0 w-0"
                    )}>
                        <Typography
                            variant="body2"
                            className="text-surface-500 dark:text-surface-400 select-none whitespace-nowrap"
                        >
                            {isExpanded ? t("collapse") : t("expand")}
                        </Typography>
                    </div>
                </button>
            </Tooltip>
        </div>
    );
}

/**
 * Segmented Content / Studio switch rendered inside the drawer.
 * Animates in/out with the drawer open state via opacity + max-height.
 */
function DrawerModeSwitch({
    drawerOpen,
    drawerHovered
}: {
    drawerOpen: boolean;
    drawerHovered: boolean;
}) {
    const adminModeController = useAdminModeController();
    const urlController = useUrlController();
    const navigate = useNavigate();
    const { t } = useTranslation();
    const showSwitch = drawerOpen || drawerHovered;

    return (
        <div
            // Hidden by opacity so it can fade with the rail; `inert` takes it
            // out of the tab order and the accessibility tree while it is.
            inert={!showSwitch}
            className={cls(
                "shrink-0 overflow-hidden transition-all duration-200 ease-in-out px-3 mb-0",
                showSwitch ? "h-8 mt-2 opacity-100" : "h-0 mt-0 opacity-0 pointer-events-none"
            )}
        >
            <ToggleButtonGroup<AdminModeController["mode"]>
                fullWidth
                aria-label={t("panel_mode")}
                value={adminModeController.mode}
                onValueChange={(mode) => {
                    adminModeController.setMode(mode);
                    if (mode === "cms") navigate(urlController.basePath ?? "/");
                    else navigate(urlController.basePath === "/" ? "/s" : `${urlController.basePath ?? ""}/s`);
                }}
                options={[
                    { value: "cms", label: "CMS" },
                    { value: "studio", label: "Studio" }
                ]}
            />
        </div>
    );
}

/**
 * Footer actions rendered at the bottom of the drawer, above the collapse/expand toggle.
 * Replaces the app bar icons (language, theme, user avatar) with a drawer-native layout
 * that adapts between collapsed (icons only) and expanded (full labels + user bar) states.
 *
 * @group Core
 */
export function DrawerFooterActions({
    drawerOpen,
    drawerHovered,
    /**
     * Custom content to render inside the user dropdown menu.
     * When provided, these items are appended after the user info header
     * and before the default Sign Out item.
     */
    dropDownActions,
    /**
     * Override the user object displayed in the footer.
     * When omitted, falls back to `authController.user`.
     */
    user: userProp
}: {
    drawerOpen: boolean;
    drawerHovered: boolean;
    dropDownActions?: React.ReactNode;
    user?: import("@corabase/types").User;
}) {
    const authController = useAuthController();
    const {
        mode,
        setMode
    } = useModeController();
    const navigate = useNavigate();
    const { t } = useTranslation();

    const user = userProp ?? authController.user;
    const showFullContent = drawerOpen || drawerHovered;
    const isFloating = drawerHovered && !drawerOpen;
    const portalRef = React.useRef<HTMLDivElement>(null);
    const canSimulateAccess = useCanSimulateAccess();
    const canConnectMcp = useCanConnectMcp();

    // User avatar
    let avatarComponent: React.ReactElement | null;
    if (user) {
        const initial = user?.displayName
            ? user.displayName[0].toUpperCase()
            : (user?.email ? user.email[0].toUpperCase() : "A");
        avatarComponent = <Avatar src={user.photoURL ?? undefined} className="w-8 h-8 text-xs">
            {initial}
        </Avatar>;
    } else if (user === undefined || authController.initialLoading) {
        avatarComponent = <Skeleton className="w-8 h-8 rounded-full"/>;
    } else {
        avatarComponent = null;
    }

    return (
        <div className="shrink-0 pt-2 pb-0" ref={portalRef}>
            {/* The app's MCP server, for AI agents. An icon on the collapsed rail,
                the pill when expanded, and no row while there is nothing to
                connect to. */}
            {canConnectMcp && (
                <div className="flex items-center px-[16px] py-1">
                    <div className={cls("flex", { "w-[44px] justify-center": !showFullContent })}>
                        <McpConnectButton
                            compact={!showFullContent}
                            side="right"
                            align="end"
                            portalContainer={portalRef.current}/>
                    </div>
                </div>
            )}
            {/* The RLS simulator: an icon on the collapsed rail, the pill when expanded. */}
            {canSimulateAccess && (
                <div className="flex items-center px-[16px] py-1">
                    {/* The avatar's 44px column, so the icon lines up with it. */}
                    <div className={cls("flex", { "w-[44px] justify-center": !showFullContent })}>
                        <RlsSimulatorBar
                            compact={!showFullContent}
                            side="right"
                            align="end"
                            portalContainer={portalRef.current}/>
                    </div>
                </div>
            )}
            {avatarComponent && (
                <div className="flex items-center px-[16px] py-1">
                    <Menu
                        trigger={
                            <div
                                className={cls(
                                    // Same 44px grid, and fixed across both states for
                                    // the same reason — see DrawerNavigationItem.
                                    "shrink-0 flex items-center justify-center w-[44px] cursor-pointer",
                                    "rounded-md py-1",
                                    "hover:bg-surface-hover",
                                    "transition-colors duration-150"
                                )}
                                role="button"
                                tabIndex={0}
                                aria-label={t("user_menu", { defaultValue: "User menu" })}
                            >
                                {avatarComponent}
                            </div>
                        }
                        side="top"
                        align="start"
                    >
                        {user && (
                            <>
                                <div className="px-3 py-2">
                                    {user.displayName && <Typography variant="body2" color="primary" className="font-medium truncate">
                                        {user.displayName}
                                    </Typography>}
                                    {user.email && <Typography variant="caption" color="secondary" className="truncate block">
                                        {user.email}
                                    </Typography>}
                                </div>
                                <Separator orientation="horizontal" className="my-1"/>
                            </>
                        )}

                        {dropDownActions}

                        {!dropDownActions && <>
                            <MenuItem onClick={() => navigate("/settings")}>
                                <SettingsIcon size={iconSize.smallest}/>
                                {t("account_settings")}
                            </MenuItem>
                            <MenuItem onClick={async () => {
                                await authController.signOut();
                                navigate("/");
                            }}>
                                <LogOutIcon size={iconSize.smallest}/>
                                {t("log_out")}
                            </MenuItem>
                        </>}
                    </Menu>

                    {/* Language + Theme — only when expanded */}
                    {showFullContent && (
                        <div className="flex items-center gap-0.5 ml-auto">
                            <LanguageToggle/>
                            <Menu
                                trigger={
                                    <IconButton
                                        aria-label={t("toggle_theme", { defaultValue: "Toggle theme" })}
                                        className="text-surface-500 dark:text-surface-400"
                                    >
                                        {mode === "dark"
                                            ? <MoonIcon size={iconSize.small}/>
                                            : mode === "light"
                                                ? <SunIcon size={iconSize.small}/>
                                                : <SunMoonIcon size={iconSize.small}/>}
                                    </IconButton>
                                }
                                portalContainer={portalRef.current}
                                side="top"
                            >
                                <MenuItem onClick={() => setMode("dark")}><MoonIcon size={iconSize.smallest}/> {t("dark_mode")}</MenuItem>
                                <MenuItem onClick={() => setMode("light")}><SunIcon size={iconSize.smallest}/> {t("light_mode")}</MenuItem>
                                <MenuItem onClick={() => setMode("system")}><SunMoonIcon size={iconSize.smallest}/> {t("system_mode")}</MenuItem>
                            </Menu>
                        </div>
                    )}
                </div>
            )}
        </div>
    );
}
