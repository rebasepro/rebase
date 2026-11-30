import React from "react";
import {
    useCorabaseRegistry,
    useAuthController,
    useComponentOverride
} from "@corabase/app";
import { CircularProgressCenter } from "@corabase/ui";
import { LoginView, readEmailLinkAction } from "@corabase/app";
import type { AuthControllerExtended } from "@corabase/cms-types";

/**
 * Auth gate component that handles the authentication flow.
 *
 * - Shows a loading spinner while `authController.initialLoading` is true.
 * - Shows the login view when no user is authenticated.
 * - Renders `children` when a user is authenticated.
 *
 * **Independently usable**: Use this alone when you want auth gating
 * without the full admin layout or navigation.
 *
 * @example
 * ```tsx
 * <CorabaseAuthGate>
 *   <MyCustomApp />
 * </CorabaseAuthGate>
 * ```
 */
export function CorabaseAuthGate({
    children,
    logo,
    logoDark
}: {
    children: React.ReactNode;
    /** The logo the built-in sign-in screen shows. `<CorabaseShell logo>` passes its own. */
    logo?: string;
    /** The sign-in screen's logo in the dark theme. Falls back to `logo`. */
    logoDark?: string;
}) {
    const registry = useCorabaseRegistry();
    const authController = useAuthController();
    // `<CorabaseAuth loginView>` is an element and wins; `"Auth.LoginView"` in
    // `<Corabase components>` replaces or wraps the built-in screen.
    const ResolvedLoginView = useComponentOverride("Auth.LoginView", LoginView);

    if (authController?.initialLoading) {
        return <CircularProgressCenter size={"large"}/>;
    }

    // A verification link opened while signed in is verified by the session
    // itself — which keeps everything on the account — on the screen that
    // knows the link, and an address-change link is usually followed in the
    // tab that asked for the change. A magic link opened while signed in is
    // sent on to the app by that screen, without being spent. Left to the
    // app's router each was a page that does not exist.
    const openedLink = typeof window !== "undefined" ? readEmailLinkAction(window.location)?.kind : undefined;
    const linkOpensOverSession = openedLink === "verify-email"
        || openedLink === "confirm-email-change"
        || openedLink === "magic-link";

    if (!authController?.user || linkOpensOverSession) {
        const ActiveLoginView = registry.authConfig?.loginView ?? (
            <ResolvedLoginView authController={authController as AuthControllerExtended}
                logo={logo}
                logoDark={logoDark}/>
        );
        return <>{ActiveLoginView}</>;
    }

    return <>{children}</>;
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseAuthGate` in 0.39. */
export { CorabaseAuthGate as RebaseAuthGate };
