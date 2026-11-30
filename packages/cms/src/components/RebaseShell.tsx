import React, { useMemo } from "react";
import { MemoryRouter } from "react-router";
import {
    useRebaseEmbedHost,
    useRebaseRegistry
} from "@rebasepro/app";
import { ErrorBoundary } from "@rebasepro/ui";

import { RebaseAuthGate } from "./RebaseAuthGate";
import { RebaseNavigation } from "./RebaseNavigation";
import { SideDialogs } from "./SideDialogs";
import { RebaseLayout } from "./RebaseLayout";
import { RebaseRouteDefs } from "./RebaseRouteDefs";

export interface RebaseShellProps {
    title?: string;
    /**
     * Top bar. Only rendered if provided — pass `<AppBar/>` for the default
     * one — or when `<Rebase components>` overrides `"Shell.AppBar"`.
     */
    appBar?: React.ReactNode;
    drawer?: React.ReactNode;
    /** Expand the drawer while the pointer is over it. On by default; pass `false` to opt out. Not a load-time default — that is `defaultDrawerOpen`. */
    autoOpenDrawer?: boolean;
    /** Start with the drawer expanded instead of collapsed to icons. Ignored on small layouts. */
    defaultDrawerOpen?: boolean;
    /** Path to the logo shown in the drawer, the top bar and the sign-in screen. Falls back to the Corabase mark. */
    logo?: string;
    /**
     * The logo for the dark theme, for a logo drawn in dark ink that would
     * disappear on the dark admin. Falls back to `logo`.
     */
    logoDark?: string;
    children?: React.ReactNode;
}

/**
 * Convenience component that composes all four admin layers:
 *
 * ```
 * <RebaseAuthGate>
 *   <RebaseNavigation>
 *     <RebaseRouteDefs layout={<RebaseLayout>}>
 *       {children}
 *     </RebaseRouteDefs>
 *   </RebaseNavigation>
 * </RebaseAuthGate>
 * ```
 *
 * Each layer is independently usable — see their individual docs.
 * RebaseShell is sugar that composes them all with sensible defaults.
 */
export function RebaseShell(props: RebaseShellProps) {
    const {
        title = "Corabase",
        appBar,
        drawer,
        autoOpenDrawer = true,
        defaultDrawerOpen = false,
        logo,
        logoDark,
        children
    } = props;

    const registry = useRebaseRegistry();
    const embed = useRebaseEmbedHost();

    // Compute devViews for the layout's AdminModeSyncer
    const devViews = useMemo(() => {
        return registry.studioConfig?.devViews ?? [];
    }, [registry.studioConfig?.devViews]);

    // In an embedding (an MCP App view, `embed_host.ts`) the person is signed
    // in by the host and there is no address bar: the providers stay, and the
    // host's screen takes the place of the gate, the routes and the layout.
    if (embed) {
        return (
            <MemoryRouter>
                <RebaseNavigation>
                    <ErrorBoundary>{embed.renderCms()}</ErrorBoundary>
                    {/* Where records open over the screen; the layout draws it otherwise. */}
                    <SideDialogs/>
                </RebaseNavigation>
            </MemoryRouter>
        );
    }

    return (
        <RebaseAuthGate logo={logo} logoDark={logoDark}>
            <RebaseNavigation>
                <ErrorBoundary fullPage>
                    <RebaseRouteDefs
                        layout={
                            <RebaseLayout
                                title={title}
                                appBar={appBar}
                                drawer={drawer}
                                autoOpenDrawer={autoOpenDrawer}
                                defaultDrawerOpen={defaultDrawerOpen}
                                logo={logo}
                                logoDark={logoDark}
                                devViews={devViews}
                            />
                        }
                    >
                        {children}
                    </RebaseRouteDefs>
                </ErrorBoundary>
            </RebaseNavigation>
        </RebaseAuthGate>
    );
}
