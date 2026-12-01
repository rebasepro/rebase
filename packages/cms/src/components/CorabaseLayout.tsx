import React from "react";
import { Outlet } from "react-router";
import {
    useAdminModeController,
    useComponentOverride,
    useCorabaseRegistry
} from "@corabase/app";

import { Scaffold } from "./app/Scaffold";
import { Drawer } from "./app/Drawer";
import { DefaultAppBar } from "./DefaultAppBar";
import { SideDialogs } from "./SideDialogs";
import { AdminModeSyncer } from "./AdminModeSyncer";
import { CommandPalette } from "./CommandPalette";
import type { AppView } from "@corabase/cms-types";
import { useUrlController } from "../hooks/navigation/contexts/UrlContext";
import { modePath } from "../util/mode_path";

export interface CorabaseLayoutProps {
    /** Title shown in the drawer. */
    title?: string;
    /**
     * Top bar. Only rendered if provided — pass `<AppBar/>` for the default
     * one — or when `<Corabase components>` overrides `"Shell.AppBar"`.
     */
    appBar?: React.ReactNode;
    /** Custom Drawer to override the default. */
    drawer?: React.ReactNode;
    /** Expand the drawer while the pointer is over it. On by default; pass `false` to opt out. Not a load-time default — that is `defaultDrawerOpen`. */
    autoOpenDrawer?: boolean;
    /** Start with the drawer expanded instead of collapsed to icons. Ignored on small layouts. */
    defaultDrawerOpen?: boolean;
    /** Path to the logo shown in the drawer and top bar. Falls back to the Corabase mark. */
    logo?: string;
    /** The logo for the dark theme, when `logo` would not read on a dark background. Falls back to `logo`. */
    logoDark?: string;
    /** Dev views passed to AdminModeSyncer (resolved from CorabaseNavigation). */
    devViews?: AppView[];
}

/**
 * Layout layer — provides the Scaffold, Drawer, and SideDialogs.
 *
 * Wraps the route outlet with the standard Corabase admin layout.
 * Override the drawer via props; pass `appBar` to add a top bar (there is
 * none by default — the drawer owns navigation and user actions).
 *
 * **Independently usable**: Use this when you want the Corabase layout
 * without its default route definitions.
 *
 * It takes no children: the routed view arrives through react-router's
 * `<Outlet/>`. This example used to pass `<Route>` elements, which is neither
 * what the component renders nor something `CorabaseLayoutProps` accepts — a
 * reader following it wrote a type error whose message was about `children`,
 * not about routes.
 *
 * Hand it to `<CorabaseRouteDefs layout>`, which renders the routes inside it:
 *
 * @example
 * ```tsx
 * <CorabaseRouteDefs layout={<CorabaseLayout title="My Admin" appBar={<AppBar/>}/>}>
 *     <Route path="/custom" element={<CustomView/>}/>
 * </CorabaseRouteDefs>
 * ```
 */
export function CorabaseLayout(props: CorabaseLayoutProps) {
    const {
        title = "Corabase",
        appBar,
        drawer,
        autoOpenDrawer = true,
        defaultDrawerOpen = false,
        logo,
        logoDark,
        devViews = []
    } = props;

    const adminModeController = useAdminModeController();
    const urlController = useUrlController();
    const ResolvedDrawer = useComponentOverride("Shell.Drawer", Drawer);
    const ResolvedAppBar = useComponentOverride("Shell.AppBar", DefaultAppBar);

    // There is no top bar by default, so an override of it is also the ask
    // for one: a replacement renders on its own, and a wrapper is handed the
    // default bar as `OriginalComponent`. An `appBar` element still wins, the
    // way a `drawer` element wins over a `"Shell.Drawer"` override.
    const ActiveAppBar = appBar ?? (ResolvedAppBar !== DefaultAppBar
        ? <ResolvedAppBar title={title} logo={logo} logoDark={logoDark}/>
        : null);

    const ActiveDrawer = drawer ?? (
        <ResolvedDrawer
            title={title}
            logoDestination={modePath(adminModeController.mode, urlController.basePath)}
        />
    );

    return (
        <Scaffold autoOpenDrawer={autoOpenDrawer} defaultDrawerOpen={defaultDrawerOpen} logo={logo} logoDark={logoDark}>
            <AdminModeSyncer devViews={devViews}/>
            {ActiveAppBar}
            {ActiveDrawer}
            <Outlet/>
            <SideDialogs/>
            <CommandPalette/>
        </Scaffold>
    );
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseLayoutProps` in 0.39. */
export type { CorabaseLayoutProps as RebaseLayoutProps };
/** @deprecated Renamed to `CorabaseLayout` in 0.39. */
export { CorabaseLayout as RebaseLayout };
