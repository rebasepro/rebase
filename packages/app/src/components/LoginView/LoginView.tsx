import React, { ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";

import {
    ArrowLeftIcon,
    Button,
    CheckCircle2Icon,
    Checkbox,
    CircularProgress,
    cls,
    IconButton,
    iconSize,
    LoadingButton,
    MailIcon,
    Menu,
    MenuItem,
    MoonIcon,
    Select,
    SelectItem,
    SunIcon,
    SunMoonIcon,
    TextField,
    Typography,
    isKeyHandled
} from "@corabase/ui";
import { User } from "@corabase/types";
import { AuthControllerExtended, MfaFactorSummary } from "@corabase/cms-types";
import { ErrorView } from "../ErrorView";
import { CorabaseLogo } from "../CorabaseLogo";
import { LanguageToggle } from "../LanguageToggle";
import { useModeController, useTranslation } from "../../hooks";
import { consumeOAuthCallback, startOAuthRedirect } from "./oauth-redirect-flow";
import { authErrorMessage } from "./auth-error-message";
import { appAddressOfEmailLink, readEmailLinkAction } from "./email-link";
import { emailChangeErrorMessage } from "../email-change-message";
import { canAnswerMfa, classifyMfaRefusal, PendingMfaSignIn, readMfaRequired } from "./mfa-required";
import { isAppleCancellation, preloadAppleSdk } from "../../auth/apple-sign-in";
import { loadGoogleIdentityServices } from "../../auth/google-sign-in";


/**
 * Props for the generic LoginView.
 * Consumes {@link AuthControllerExtended} — works with any backend
 * (Corabase custom backend, Firebase, etc.)
 */
export interface LoginViewProps {
    /**
     * Auth controller — must implement AuthControllerExtended.
     */
    authController: AuthControllerExtended;

    /**
     * Path to the logo displayed in the login screen
     */
    logo?: string;

    /**
     * The logo for the dark theme, for a logo drawn in dark ink that would
     * disappear on the dark sign-in screen. Falls back to `logo`.
     */
    logoDark?: string;

    /**
     * Enable the skip login button
     */
    allowSkipLogin?: boolean;

    /**
     * Disable the login buttons
     */
    disabled?: boolean;

    /**
     * Prevent users from creating new accounts.
     * If not set, checks `authController.capabilities.registrationEnabled`.
     */
    disableSignupScreen?: boolean;

    /**
     * Display this component when no user is found
     */
    noUserComponent?: ReactNode;

    /**
     * Display this component below the sign-in buttons
     */
    additionalComponent?: ReactNode;

    /**
     * Display this component above the sign-in buttons
     */
    topComponent?: ReactNode;

    /**
     * Error message when user is not allowed access
     */
    notAllowedError?: string | Error;


    /**
     * Google client ID for Google OAuth.
     * Required when Google login is enabled via ID token flow.
     */
    googleClientId?: string;

    /**
     * GitHub client ID for GitHub OAuth.
     */
    githubClientId?: string;

    /**
     * LinkedIn client ID for LinkedIn OAuth.
     */
    linkedinClientId?: string;

    /**
     * Apple Services ID for Sign in with Apple. Defaults to the one the
     * backend publishes in `GET /auth/config` (its `APPLE_CLIENT_ID`), so the
     * button appears once the backend is configured and needs nothing here.
     */
    appleClientId?: string;

    /**
     * The Return URL registered on the Apple Services ID. Defaults to this
     * page's origin plus `/` (`https://admin.example.com/`). Apple accepts
     * only HTTPS URLs on a real domain — not `localhost`.
     */
    appleRedirectUri?: string;

    /**
     * Optional custom title shown above options
     */
    title?: string;

    /**
     * Optional custom subtitle shown above options
     */
    subtitle?: string;

    /**
     * When true, shows bootstrap/setup UI (first-user creation).
     * If not set, derived from `authController` if it exposes `needsSetup`.
     */
    needsSetup?: boolean;

    /**
     * Whether registration is enabled.
     * If not set, derived from `authController.capabilities.registrationEnabled`.
     */
    registrationEnabled?: boolean;

    /**
     * Pre-fill the email field (e.g. for demo or testing environments).
     */
    defaultEmail?: string;

    /**
     * Pre-fill the password field (e.g. for demo or testing environments).
     */
    defaultPassword?: string;

    /**
     * When set, a "Join the newsletter" opt-in checkbox is offered. Called with
     * the address that just authenticated — by any method — if the box was
     * ticked. Wire it to whatever stores the subscription; failures are the
     * callback's problem, the login flow never waits on it.
     *
     * The checkbox sits on the **provider screen**, beside the buttons that
     * choose how to sign in, rather than on the credentials form. It is a
     * decision about the visitor, not about the password: asking on the
     * credentials form put it in front of only the people who got that far by
     * typing an address, so anyone signing in with Google was never offered it
     * at all. Bootstrap mode is the exception — there is no provider screen
     * there, so the form keeps it.
     */
    onNewsletterOptIn?: (email: string) => void;

    /**
     * How the screen is laid out.
     *
     * `"card"` (the default): a centred card on the frame, with the logo, the
     * language and theme menus, and every sign-in method as a list of buttons
     * — email behind one of them.
     *
     * `"form-first"`: no chrome of its own, for a host page that frames the
     * sign-in itself (a split screen, a column beside a product picture). It
     * opens on the email form, with the providers in a row under it after an
     * "or continue with" rule. Every flow — two-factor, reset, registration,
     * first-admin setup, the newsletter opt-in — is the same as the card's.
     */
    layout?: "card" | "form-first";
}

type AuthMode = "buttons" | "login" | "register" | "forgot" | "reset-password" | "verify-email" | "confirm-email-change" | "magic-link";

/**
 * The shared field background mixin (`dark:bg-black/30`) is invisible on the
 * near-black login card, so login inputs get an explicit border in dark mode.
 */
const loginFieldClasses = "w-full border border-hairline hover:border-hairline-strong";

/** One warning per provider per page load — this is a config hint, not a log stream. */
const warnedProviders = new Set<string>();

/**
 * An OAuth button needs a client id in the frontend *and* the provider
 * configured on the backend. Half a configuration renders nothing at all, with
 * no error anywhere — the button simply is not there, which reads as "the
 * feature broke" rather than "one env var is missing". Say which half is
 * missing instead.
 */
function warnAboutHalfConfiguredOAuth(
    provider: string,
    clientId: string | undefined,
    backendProviders: string[]
) {
    const backendHasIt = backendProviders.includes(provider);
    if (Boolean(clientId) === backendHasIt) return; // both or neither — nothing to say
    if (warnedProviders.has(provider)) return;
    warnedProviders.add(provider);

    const envVar = `${provider.toUpperCase()}_CLIENT_ID`;
    // Apple signs its own client secret from a key, so it has no `_SECRET`.
    const companions = provider === "apple"
        ? "APPLE_TEAM_ID, APPLE_KEY_ID and APPLE_PRIVATE_KEY"
        : `${provider.toUpperCase()}_CLIENT_SECRET`;
    console.warn(
        clientId
            ? `[Corabase] ${provider} login is hidden: the login view has a client id, but the backend reports no "${provider}" provider. `
              + `Set ${envVar} (and ${companions}) on the server and restart it.`
            : `[Corabase] ${provider} login is hidden: the backend has a "${provider}" provider, but the login view was given no client id. `
              + `Pass it to the login view (e.g. VITE_${envVar}) and restart the frontend so the new env var is picked up.`
    );
}

/**
 * Whether a provider's error code means "the visitor backed out" rather than
 * "the sign-in failed". Closing the popup is an answer, not a fault, and
 * showing it in red reads as a broken login.
 */
function isUserCancellation(code: string | undefined): boolean {
    if (!code) return false;
    return [
        "access_denied",
        "popup_closed",
        "popup_closed_by_user",
        "user_cancel",
        "immediate_failed"
    ].includes(code);
}

/**
 * The controller's last refused sign-in, as a sign-in screen should show it:
 * not at all once a user is present — a stale failure must not sit over a
 * screen that has since succeeded — and not at all for an `MFA_REQUIRED` this
 * view can take to its code step, where it is a cue rather than a failure.
 */
function signInRefusal(authController: AuthControllerExtended): unknown {
    const error = authController.authProviderError;
    if (!error || authController.user) return null;
    if (canAnswerMfa(authController) && readMfaRequired(error)) return null;
    return error;
}

/**
 * Generic login view component that works with any AuthControllerExtended.
 * Feature-detects capabilities to show/hide login methods.
 * @group Core
 */
export function LoginView({
    logo,
    logoDark,
    authController,
    noUserComponent,
    disableSignupScreen = false,
    disabled = false,
    notAllowedError,
    googleClientId,
    githubClientId,
    linkedinClientId,
    appleClientId,
    appleRedirectUri,
    title,
    subtitle,
    needsSetup,
    registrationEnabled,
    additionalComponent,
    topComponent,
    defaultEmail,
    defaultPassword,
    onNewsletterOptIn,
    layout = "card"
}: LoginViewProps) {
    // In the form-first layout the email form is the home screen; everything
    // that returns "home" returns there instead of to the button list.
    const formFirst = layout === "form-first";
    const home: AuthMode = formFirst ? "login" : "buttons";

    const modeState = useModeController();
    const { mode: colorMode, setMode: setColorMode } = modeState;
    const { t } = useTranslation();

    // A link from an auth email opens this screen on its own step: setting a
    // new password (a reset, or an invitation's first password) or confirming
    // an address. Read once — the token is spent by the step it opens.
    const [emailLink] = useState(() => typeof window === "undefined" ? null : readEmailLinkAction(window.location));
    const [mode, setMode] = useState<AuthMode>(emailLink?.kind ?? home);
    const [fadeIn, setFadeIn] = useState(false);
    const [viewVisible, setViewVisible] = useState(true);
    // Failures that never reach the auth controller: a provider that answers the
    // popup with an error, a redirect whose `state` does not match, a Google
    // script that never loaded. The controller records everything it is *given*
    // in `authProviderError`, so it cannot speak for the half of the flow that
    // happens before the code reaches it.
    const [providerError, setProviderError] = useState<string | null>(null);
    // Lives here, not in LoginForm: the box is ticked on the provider screen
    // and read after a sign-in that happens one or two screens later, so it has
    // to outlive both. The form also unmounts on every login↔register switch.
    const [newsletterOptIn, setNewsletterOptIn] = useState(false);
    // A sign-in waiting for its second factor. Every sign-in method — the
    // email form, Google, an OAuth redirect — reports an `MFA_REQUIRED`
    // refusal through the controller, so this is taken from there rather
    // than from any one of them, and shown in place of whichever screen
    // started it. Back clears it and that screen is still there.
    const [pendingMfa, setPendingMfa] = useState<PendingMfaSignIn | null>(null);
    const mfaAnswerable = canAnswerMfa(authController);
    useEffect(() => {
        if (!mfaAnswerable || authController.user) return;
        const pending = readMfaRequired(authController.authProviderError);
        if (!pending) return;
        setProviderError(null);
        setPendingMfa(pending);
    }, [authController.authProviderError, authController.user, mfaAnswerable]);

    // A magic link has done its job once somebody is signed in: by its own
    // token, by the code step after it, or before it was ever opened. The app
    // starts at its own address, not at the link's — and an already signed-in
    // visitor does not spend the link at all.
    const signedIn = Boolean(authController.user);
    useEffect(() => {
        if (emailLink?.kind === "magic-link" && signedIn) leaveEmailLink();
    }, [emailLink, signedIn]);

    // The controller as of the latest render. A provider callback resolves long
    // after the click that started it, and the `authController` captured in that
    // closure is the one from the render that mounted the button — which, for a
    // controller replaced on each render, has no `user` on it yet.
    const authControllerRef = useRef(authController);
    authControllerRef.current = authController;

    /**
     * Subscribe the address that just authenticated, if the visitor asked for
     * it. Every sign-in path calls this, which is the point: the checkbox sits
     * beside the provider buttons, so it has to mean the same thing whichever
     * one is pressed.
     *
     * Only ever from a resolution path — a ticked box on a *failed* attempt
     * must not subscribe an address nobody proved they control.
     */
    const subscribeIfOptedIn = useCallback((email?: string | null) => {
        if (!newsletterOptIn || !onNewsletterOptIn || !email) return;
        onNewsletterOptIn(email);
    }, [newsletterOptIn, onNewsletterOptIn]);

    const switchMode = (newMode: AuthMode) => {
        // A message about the last Google attempt has nothing to say about the
        // email form the visitor just opened.
        setProviderError(null);
        setViewVisible(false);
        setTimeout(() => {
            setMode(newMode);
            setViewVisible(true);
        }, 150);
    };

    // Resolve capabilities — explicit props override authController.capabilities
    const caps = authController.capabilities ?? {};
    const isBootstrapMode = needsSetup
        ?? ("needsSetup" in authController && !!(authController as { needsSetup?: boolean }).needsSetup)
        ?? false;
    const canRegister = registrationEnabled ?? caps.registrationEnabled ?? false;
    // Every OAuth button needs BOTH halves: a client id here and the matching
    // provider configured on the backend. `enabledProviders` is always an array
    // (the controller defaults it to `[]`), so a missing entry means "the
    // backend has no such provider" — never "unknown". A client id on its own
    // shows nothing, which is silent enough that `warnAboutHalfConfiguredOAuth`
    // below says so out loud.
    const backendProviders = caps.enabledProviders ?? [];
    const hasGoogleLogin = Boolean(googleClientId) && backendProviders.includes("google");
    const hasGitHubLogin = githubClientId && backendProviders.includes("github");
    const hasLinkedinLogin = linkedinClientId && backendProviders.includes("linkedin");
    // Apple's Services ID is public, so the backend publishes it: unlike the
    // three above, the button needs no client id in the frontend's env.
    const resolvedAppleClientId = appleClientId ?? caps.providerClientIds?.apple;
    const hasAppleLogin = Boolean(resolvedAppleClientId)
        && backendProviders.includes("apple")
        && Boolean(authController.appleLogin);

    useEffect(() => {
        // `enabledProviders` is empty until /auth/config lands, which looks
        // exactly like "the backend has no providers" — so wait for the value
        // to settle. A config that arrives late re-runs this effect and cancels
        // the pending warning.
        const timer = setTimeout(() => {
            warnAboutHalfConfiguredOAuth("google", googleClientId, backendProviders);
            warnAboutHalfConfiguredOAuth("github", githubClientId, backendProviders);
            warnAboutHalfConfiguredOAuth("linkedin", linkedinClientId, backendProviders);
            // Only an explicit id can be half a configuration: a backend with
            // Apple and no Services ID is a native-only setup, not a mistake.
            if (appleClientId) warnAboutHalfConfiguredOAuth("apple", appleClientId, backendProviders);
        }, 3000);
        return () => clearTimeout(timer);
    }, [googleClientId, githubClientId, linkedinClientId, appleClientId, backendProviders.join(",")]);
    const hasPasswordReset = caps.passwordReset ?? !!authController.forgotPassword;

    const showRegistration = !disableSignupScreen && canRegister;

    useEffect(() => {
        const timer = setTimeout(() => setFadeIn(true), 50);
        return () => clearTimeout(timer);
    }, []);

    // Effect to handle incoming redirect OAuth codes (GitHub, LinkedIn, etc.).
    //
    // The `code` is only spent when it belongs to an authorization this browser
    // started: `consumeOAuthCallback` matches the returned `state` against the
    // one generated at button-click time. Without that, an attacker who starts
    // their own authorization, captures the code and gets the victim to load
    // `?code=<theirs>` hands the victim a session on the *attacker's* account.
    useEffect(() => {
        const result = consumeOAuthCallback(window.location.search);
        if (result.status === "none") return;

        // Clear URL search params without page reload. The entry's state is
        // kept as it is: it is the router's `{ usr, key, idx }`, and an entry
        // without its index makes the next Back a navigation the router cannot
        // measure, which it lets through past every unsaved-changes blocker.
        const cleanUrl = window.location.origin + window.location.pathname;
        window.history.replaceState(window.history.state, document.title, cleanUrl);

        if (result.status === "error") {
            console.error(`OAuth sign-in failed: ${result.error}`);
            if (!isUserCancellation(result.error)) {
                setProviderError(`Sign-in failed: ${result.error}`);
            }
            return;
        }
        if (result.status === "mismatch") {
            console.error("Ignoring an OAuth code that does not match a sign-in this browser started.");
            setProviderError("This sign-in could not be verified as one you started in this browser. Please try again.");
            return;
        }

        if (authController.oauthLogin) {
            // The rejection is recorded in `authProviderError`, which the screen
            // renders — the catch is here so a shown error does not also surface
            // as an unhandled rejection.
            authController.oauthLogin(result.provider, {
                code: result.code,
                redirectUri: result.redirectUri,
                ...(result.codeVerifier ? { codeVerifier: result.codeVerifier } : {})
            }).catch((err: unknown) => {
                console.error(`${result.provider} login failed:`, err);
            });
        }
    }, [authController]);

    let logoComponent;
    if (logo) {
        const logoStyle = {
            height: "100%",
            width: "100%",
            objectFit: "cover"
        } as const;
        // Both are in the DOM and the `dark` class on <html> picks one, so the
        // swap follows the theme toggle on this screen too.
        logoComponent = logoDark
            ? <>
                <img src={logo} style={logoStyle} className="dark:hidden" alt={"Logo"}/>
                <img src={logoDark} style={logoStyle} className="hidden dark:block" alt={"Logo"}/>
            </>
            : <img src={logo} style={logoStyle} alt={"Logo"}/>;
    } else {
        logoComponent = <CorabaseLogo/>;
    }

    // The controller's own record of the last rejected sign-in — see
    // `signInRefusal`. `LoginForm` renders the same value for the email path.
    const refusal = signInRefusal(authController);
    const controllerError = refusal ? authErrorMessage(refusal, t) : null;
    const buttonsErrorMessage = providerError ?? controllerError;

    // The provider buttons, shared by both layouts: a full-width list on the
    // card, a two-up row of short labels under the form-first form.
    const providerButtons = (short: boolean) => (
        <>
            {hasGoogleLogin && googleClientId && (
                <GoogleLoginButton
                    disabled={disabled}
                    short={short}
                    googleClientId={googleClientId}
                    authController={authController}
                    onSignedIn={() => subscribeIfOptedIn(authControllerRef.current.user?.email)}
                    onError={setProviderError}
                />
            )}
            {hasAppleLogin && resolvedAppleClientId && (
                <AppleLoginButton
                    disabled={disabled}
                    short={short}
                    appleClientId={resolvedAppleClientId}
                    appleRedirectUri={appleRedirectUri}
                    authController={authController}
                    onSignedIn={() => subscribeIfOptedIn(authControllerRef.current.user?.email)}
                    onError={setProviderError}
                />
            )}
            {hasGitHubLogin && githubClientId && (
                <GitHubLoginButton
                    disabled={disabled}
                    short={short}
                    githubClientId={githubClientId}
                />
            )}
            {hasLinkedinLogin && linkedinClientId && (
                <LinkedInLoginButton
                    disabled={disabled}
                    short={short}
                    linkedinClientId={linkedinClientId}
                />
            )}
        </>
    );
    const providerCount = [
        hasGoogleLogin && googleClientId,
        hasAppleLogin && resolvedAppleClientId,
        hasGitHubLogin && githubClientId,
        hasLinkedinLogin && linkedinClientId
    ].filter(Boolean).length;

    // Email and password is the only way in: no OAuth button and no platform
    // sign-in. A list holding one "Sign in with email" button is then a click
    // in front of the form, so the card shows the form itself. Both depend on
    // `GET /auth/config`, so this waits for it (`storageEnabled` is `null`
    // while the config is in flight).
    const emailOnly = !formFirst
        && providerCount === 0
        && !authController.platformSignIn
        && authController.storageEnabled !== null;
    const buttonsScreenError = emailOnly ? providerError : buttonsErrorMessage;

    let notAllowedMessage: string | undefined;
    if (notAllowedError) {
        if (typeof notAllowedError === "string") {
            notAllowedMessage = notAllowedError;
        } else if (notAllowedError instanceof Error) {
            notAllowedMessage = notAllowedError.message;
        } else {
            notAllowedMessage = "It looks like you don't have access, based on the specified access configuration";
        }
    }

    const body = (
        <>
                {notAllowedMessage && (
                    <div className="p-4 w-full">
                        <ErrorView error={notAllowedMessage}/>
                    </div>
                )}

                <div className={cls(
                    "w-full transition-opacity duration-150",
                    viewVisible ? "opacity-100" : "opacity-0"
                )}>

                    {/* Bootstrap mode: show setup form directly */}
                    {isBootstrapMode && !authController.user && (
                        <LoginForm
                            authController={authController}
                            registrationMode={true}
                            onClose={() => {}}
                            onForgotPassword={() => {}}
                            disableSignupScreen={false}
                            bootstrapMode={true}
                            defaultEmail={defaultEmail}
                            defaultPassword={defaultPassword}
                            onSignedIn={subscribeIfOptedIn}
                            newsletterOptIn={newsletterOptIn}
                            setNewsletterOptIn={setNewsletterOptIn}
                            showNewsletterOptIn={Boolean(onNewsletterOptIn)}
                        />
                    )}

                    {/* The second step of a sign-in, whichever screen began it */}
                    {!isBootstrapMode && pendingMfa && (
                        <MfaChallengeForm
                            key={pendingMfa.mfaToken}
                            pending={pendingMfa}
                            authController={authController}
                            onBack={() => setPendingMfa(null)}
                            onSignedIn={() => subscribeIfOptedIn(authControllerRef.current.user?.email)}
                        />
                    )}

                    {/* Normal mode */}
                    {!isBootstrapMode && !pendingMfa && (
                        <>
                            {/* Provider buttons screen */}
                            {mode === "buttons" && (
                                <div className="w-full flex flex-col gap-3 mt-2">
                                    {/* Every provider button fails here, and this
                                        screen used to render nothing for it: a
                                        refused Google sign-in closed the popup
                                        and returned the visitor to an unchanged
                                        login screen, with the reason only in the
                                        browser console. */}
                                    {/* The email form renders the controller's
                                        refusal itself; only a failure it never
                                        sees is shown here when it is on screen. */}
                                    {buttonsScreenError && (
                                        <ErrorView error={buttonsScreenError}/>
                                    )}
                                    {(title || subtitle) && (
                                        <div className="text-center mb-2">
                                            {title && (
                                                <Typography variant="h6" className="mb-0.5 font-semibold">
                                                    {title}
                                                </Typography>
                                            )}
                                            {subtitle && (
                                                <Typography variant="body2" color="secondary" className="mb-4">
                                                    {subtitle}
                                                </Typography>
                                            )}
                                        </div>
                                    )}
                                    {topComponent && (
                                        <div className="w-full">
                                            {topComponent}
                                        </div>
                                    )}
                                    {/* Above the buttons, not below them: it is a
                                        condition on the sign-in you are about to
                                        make, and it reads as one more line of the
                                        consent block a host puts in
                                        `topComponent` — the demo's privacy tick
                                        sits directly above it.

                                        Which is why it pulls back most of the
                                        column's `gap-3`: at the full gap the two
                                        ticks sat 24px apart and read as two
                                        unrelated questions rather than one
                                        consent block. The offset is against this
                                        column's own gap, not against whatever
                                        margins the host's `topComponent` happens
                                        to carry, so it lands the same way under
                                        any of them — but only when there is
                                        something above to hug. With no header
                                        and no `topComponent` this row is the
                                        column's first child, and pulling back a
                                        gap that is not there would crowd it into
                                        the logo. */}
                                    {onNewsletterOptIn && (
                                        <label className={cls(
                                            "flex items-center gap-2 cursor-pointer",
                                            (topComponent || title || subtitle) && "-mt-3"
                                        )}>
                                            <Checkbox
                                                checked={newsletterOptIn}
                                                onCheckedChange={(checked) => setNewsletterOptIn(checked === true)}
                                                size="small"
                                            />
                                            <Typography variant="caption" color="secondary" className="select-none">
                                                {t("join_newsletter")}
                                            </Typography>
                                        </label>
                                    )}
                                    {authController.platformSignIn && (
                                        <PlatformSignIn platformSignIn={authController.platformSignIn} disabled={disabled}/>
                                    )}
                                    {emailOnly ? (
                                        <LoginForm
                                            authController={authController}
                                            registrationMode={false}
                                            embedded={true}
                                            disabled={disabled}
                                            onClose={() => undefined}
                                            onForgotPassword={hasPasswordReset ? () => switchMode("forgot") : undefined}
                                            noUserComponent={noUserComponent}
                                            disableSignupScreen={disableSignupScreen}
                                            switchToRegister={showRegistration ? () => switchMode("register") : undefined}
                                            defaultEmail={defaultEmail}
                                            defaultPassword={defaultPassword}
                                            onSignedIn={subscribeIfOptedIn}
                                        />
                                    ) : (
                                        <LoginButton
                                            disabled={disabled}
                                            text={"Sign in with email"}
                                            icon={<MailIcon size={16}/>}
                                            onClick={() => switchMode("login")}
                                        />
                                    )}
                                    {providerButtons(false)}
                                    {showRegistration && !emailOnly && (
                                        <div className="mt-2 text-center">
                                            <Typography variant="body2" color="secondary">
                                                Don&apos;t have an account?{" "}
                                                {/* `disabled` gates this as it gates
                                                    the sign-in buttons: a host that
                                                    holds them behind a consent tick
                                                    (the demo's privacy box) must not
                                                    leave account creation open past it. */}
                                                <button
                                                    type="button"
                                                    disabled={disabled}
                                                    className="font-semibold hover:underline cursor-pointer text-primary dark:text-primary-light disabled:opacity-50 disabled:cursor-not-allowed disabled:no-underline"
                                                    onClick={() => switchMode("register")}
                                                >
                                                    Create one
                                                </button>
                                            </Typography>
                                        </div>
                                    )}
                                </div>
                            )}

                            {/* Form-first: the platform's sign-in, above the form */}
                            {formFirst && mode === "login" && authController.platformSignIn && (
                                <div className="w-full mb-5">
                                    <PlatformSignIn platformSignIn={authController.platformSignIn} disabled={disabled}/>
                                </div>
                            )}

                            {/* Login form */}
                            {mode === "login" && (
                                <LoginForm
                                    authController={authController}
                                    registrationMode={false}
                                    embedded={formFirst}
                                    onClose={() => switchMode(home)}
                                    onForgotPassword={hasPasswordReset ? () => switchMode("forgot") : undefined}
                                    noUserComponent={noUserComponent}
                                    disableSignupScreen={disableSignupScreen}
                                    switchToRegister={showRegistration ? () => switchMode("register") : undefined}
                                    defaultEmail={defaultEmail}
                                    defaultPassword={defaultPassword}
                                    onSignedIn={subscribeIfOptedIn}
                                />
                            )}

                            {/* Form-first: the providers, in a row under the form */}
                            {formFirst && mode === "login" && (
                                <div className="w-full flex flex-col gap-4 mt-5">
                                    {onNewsletterOptIn && (
                                        <label className="flex items-center gap-2 cursor-pointer">
                                            <Checkbox
                                                checked={newsletterOptIn}
                                                onCheckedChange={(checked) => setNewsletterOptIn(checked === true)}
                                                size="small"
                                            />
                                            <Typography variant="caption" color="secondary" className="select-none">
                                                {t("join_newsletter")}
                                            </Typography>
                                        </label>
                                    )}
                                    {buttonsErrorMessage && (
                                        <ErrorView error={buttonsErrorMessage}/>
                                    )}
                                    {providerCount > 0 && (
                                        <>
                                            <div className="flex items-center gap-3" role="separator">
                                                <span className="h-px flex-1 bg-hairline"/>
                                                <Typography variant="micro" color="secondary">
                                                    {t("or_continue_with")}
                                                </Typography>
                                                <span className="h-px flex-1 bg-hairline"/>
                                            </div>
                                            <div className={cls("grid gap-3", providerCount > 1 ? "grid-cols-2" : "grid-cols-1")}>
                                                {providerButtons(true)}
                                            </div>
                                        </>
                                    )}
                                </div>
                            )}

                            {/* Registration form */}
                            {mode === "register" && (
                                <LoginForm
                                    authController={authController}
                                    registrationMode={true}
                                    onClose={() => switchMode(home)}
                                    onForgotPassword={hasPasswordReset ? () => switchMode("forgot") : undefined}
                                    noUserComponent={noUserComponent}
                                    disableSignupScreen={disableSignupScreen}
                                    switchToLogin={() => switchMode("login")}
                                    defaultEmail={defaultEmail}
                                    defaultPassword={defaultPassword}
                                    onSignedIn={subscribeIfOptedIn}
                                />
                            )}

                            {/* Forgot password form */}
                            {mode === "forgot" && authController.forgotPassword && (
                                <ForgotPasswordForm
                                    authController={authController}
                                    onClose={() => switchMode("login")}
                                />
                            )}

                            {/* Opened from a reset or invitation email */}
                            {mode === "reset-password" && emailLink?.kind === "reset-password" && (
                                <ResetPasswordForm
                                    token={emailLink.token}
                                    authController={authController}
                                    onDone={leaveEmailLink}
                                />
                            )}

                            {/* Opened from a verification email */}
                            {mode === "verify-email" && emailLink?.kind === "verify-email" && (
                                <VerifyEmailView
                                    token={emailLink.token}
                                    authController={authController}
                                    onDone={leaveEmailLink}
                                />
                            )}

                            {/* Opened from a magic link */}
                            {mode === "magic-link" && emailLink?.kind === "magic-link" && !signedIn && (
                                <MagicLinkView
                                    token={emailLink.token}
                                    authController={authController}
                                    onDone={leaveEmailLink}
                                />
                            )}

                            {/* Opened from the link an address change mails to the new address */}
                            {mode === "confirm-email-change" && emailLink?.kind === "confirm-email-change" && (
                                <ConfirmEmailChangeView
                                    token={emailLink.token}
                                    authController={authController}
                                    onDone={leaveEmailLink}
                                />
                            )}
                        </>
                    )}
                </div>

                {additionalComponent && !isBootstrapMode && mode === "buttons" && !pendingMfa && (
                    <div className="w-full">
                        {additionalComponent}
                    </div>
                )}
        </>
    );

    if (formFirst) {
        return (
            <div className={cls(
                "relative flex flex-col w-full transition-opacity duration-500",
                fadeIn ? "opacity-100" : "opacity-0"
            )}>
                {body}
            </div>
        );
    }

    return (
        <div
            className={cls(
                "relative flex items-center justify-center h-screen w-screen p-4 transition-opacity duration-500 bg-surface-frame overflow-hidden",
                fadeIn ? "opacity-100" : "opacity-0"
            )}>

            {/* Top-right controls */}
            <div className="absolute top-4 right-4 flex items-center gap-1 z-10">
                <LanguageToggle/>
                <Menu
                    trigger={<IconButton
                        aria-label="Toggle theme">
                        {colorMode === "dark"
                            ? <MoonIcon size={iconSize.small}/>
                            : colorMode === "light"
                                ? <SunIcon size={iconSize.small}/>
                                : <SunMoonIcon size={iconSize.small}/>}
                    </IconButton>}>
                    <MenuItem onClick={() => setColorMode("dark")}><MoonIcon size={iconSize.smallest}/> {t("dark_mode")}</MenuItem>
                    <MenuItem onClick={() => setColorMode("light")}><SunIcon size={iconSize.smallest}/> {t("light_mode")}</MenuItem>
                    <MenuItem onClick={() => setColorMode("system")}><SunMoonIcon size={iconSize.smallest}/> {t("system_mode")}</MenuItem>
                </Menu>
            </div>

            <div className="relative flex flex-col items-center w-[400px] max-w-full p-7 sm:p-8 bg-surface-card border border-hairline rounded-xl shadow-sm z-10">
                {/* Logo */}
                <div className="w-11 h-11 mb-5">
                    {logoComponent}
                </div>

                {body}
            </div>
        </div>
    );
}

function LoginButton({
    icon,
    onClick,
    text,
    disabled
}: { icon: React.ReactNode, onClick: () => void, text: string, disabled?: boolean }) {
    return (
        <Button
            disabled={disabled}
            className="w-full h-10"
            variant="outlined"
            size="medium"
            onClick={onClick}>
            <div className="flex items-center justify-center w-full gap-2.5">
                <span className="flex items-center justify-center w-4 h-4 shrink-0">
                    {icon}
                </span>
                <Typography variant="button" className="text-[13px] font-medium">{text}</Typography>
            </div>
        </Button>
    );
}

const GoogleIcon = () => (
    <svg viewBox="0 0 24 24" width="16" height="16">
        <path fill="#4285F4"
            d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"/>
        <path fill="#34A853"
            d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"/>
        <path fill="#FBBC05"
            d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z"/>
        <path fill="#EA4335"
            d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z"/>
    </svg>
);

function GoogleLoginButton({
    disabled,
    short = false,
    googleClientId,
    authController,
    onSignedIn,
    onError
}: {
    disabled?: boolean,
    /** The provider's name alone, for a row of buttons side by side. */
    short?: boolean,
    googleClientId: string,
    authController: AuthControllerExtended,
    /** Called once the controller has accepted the provider's code. */
    onSignedIn?: () => void,
    /**
     * Reports a failure the auth controller never saw — Google answering the
     * popup with an error, or its script never having loaded. A rejected
     * `googleLogin` is not reported here: the controller already records it.
     */
    onError?: (message: string | null) => void
}) {
    const codeClientRef = useRef<{ requestCode(): void } | null>(null);
    // The code client is built once and its callback closes over this render's
    // props forever. A ref keeps the callback reaching the *current* handler
    // rather than the one that existed when Google's script happened to load.
    const onSignedInRef = useRef(onSignedIn);
    onSignedInRef.current = onSignedIn;
    const onErrorRef = useRef(onError);
    onErrorRef.current = onError;

    /**
     * Build Google's code client, if its script has arrived. The script is
     * fetched when this button mounts, so a fast click can beat it: the click
     * tries again rather than trusting whatever the mount saw.
     */
    const ensureCodeClient = useCallback(() => {
        if (codeClientRef.current || !authController.googleLogin) return codeClientRef.current;

        const google = window.google;
        if (!google) return null;

        codeClientRef.current = google.accounts.oauth2.initCodeClient({
            client_id: googleClientId,
            scope: "openid email profile",
            ux_mode: "popup",
            callback: async (response: { code?: string; error?: string }) => {
                if (response.error || !response.code) {
                    console.error("Google login error:", response.error);
                    if (!isUserCancellation(response.error)) {
                        onErrorRef.current?.(
                            response.error
                                ? `Google sign-in failed: ${response.error}`
                                : "Google sign-in failed. Please try again."
                        );
                    }
                    return;
                }
                onErrorRef.current?.(null);
                try {
                    // Send the authorization code to the backend.
                    // redirectUri "postmessage" is required when using popup ux_mode.
                    await authController.googleLogin!({
                        code: response.code,
                        redirectUri: "postmessage"
                    });
                    // After the await, and only on the resolution path: a
                    // newsletter tick must not subscribe an address whose
                    // sign-in the controller rejected.
                    onSignedInRef.current?.();
                } catch (err: unknown) {
                    console.error("Google login error:", err);
                }
            }
        });
        return codeClientRef.current;
    }, [googleClientId, authController]);

    useEffect(() => {
        if (!authController.googleLogin) return;
        // Already on the page (a tag the app still carries, an earlier mount):
        // built now, synchronously, as before.
        if (ensureCodeClient()) return;
        let cancelled = false;
        loadGoogleIdentityServices().then(
            () => { if (!cancelled) ensureCodeClient(); },
            () => { /* reported on click, where the user is looking */ }
        );
        return () => { cancelled = true; };
    }, [ensureCodeClient, authController.googleLogin]);

    const handleClick = () => {
        const codeClient = ensureCodeClient();
        if (!codeClient) {
            // Still loading, or it failed: try again, for the next click.
            void loadGoogleIdentityServices().then(() => ensureCodeClient(), () => undefined);
            console.error("Google Sign-In not loaded");
            onErrorRef.current?.("Google Sign-In could not be loaded. Check your connection or any script blockers, then try again.");
            return;
        }
        onErrorRef.current?.(null);
        codeClient.requestCode();
    };

    return (
        <LoginButton
            disabled={disabled}
            text={short ? "Google" : "Sign in with Google"}
            icon={<GoogleIcon/>}
            onClick={handleClick}
        />
    );
}

const AppleIcon = () => (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
        <path d="M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45z"/>
    </svg>
);

function AppleLoginButton({
    disabled,
    short = false,
    appleClientId,
    appleRedirectUri,
    authController,
    onSignedIn,
    onError
}: {
    disabled?: boolean,
    /** The provider's name alone, for a row of buttons side by side. */
    short?: boolean,
    appleClientId: string,
    appleRedirectUri?: string,
    authController: AuthControllerExtended,
    /** Called once the controller has accepted Apple's code. */
    onSignedIn?: () => void,
    /** Clears a message left by another provider; the controller records Apple's own failures. */
    onError?: (message: string | null) => void
}) {
    // On mount, not on click: the popup has to open in the click's own task,
    // and a script still downloading at that point makes it open too late.
    useEffect(() => {
        preloadAppleSdk();
    }, []);

    const handleClick = () => {
        if (!authController.appleLogin) return;
        onError?.(null);
        authController.appleLogin({
            clientId: appleClientId,
            ...(appleRedirectUri ? { redirectUri: appleRedirectUri } : {})
        }).then(() => {
            // Only on the resolution path: a newsletter tick must not
            // subscribe an address whose sign-in was refused.
            onSignedIn?.();
        }).catch((err: unknown) => {
            // A closed popup is an answer; anything else is already in
            // `authProviderError`, which the screen renders.
            if (!isAppleCancellation(err)) console.error("Apple login error:", err);
        });
    };

    return (
        <LoginButton
            disabled={disabled}
            text={short ? "Apple" : "Sign in with Apple"}
            icon={<AppleIcon/>}
            onClick={handleClick}
        />
    );
}

const GitHubIcon = () => (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
        <path d="M12 2C6.477 2 2 6.477 2 12c0 4.42 2.865 8.166 6.839 9.489.5.092.682-.217.682-.482 0-.237-.008-.866-.013-1.7-2.782.603-3.369-1.34-3.369-1.34-.454-1.156-1.11-1.464-1.11-1.464-.908-.62.069-.608.069-.608 1.003.07 1.531 1.03 1.531 1.03.892 1.529 2.341 1.087 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.11-4.555-4.943 0-1.091.39-1.984 1.029-2.683-.103-.253-.446-1.27.098-2.647 0 0 .84-.269 2.75 1.025A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.294 2.747-1.025 2.747-1.025.546 1.377.203 2.394.1 2.647.64.699 1.028 1.592 1.028 2.683 0 3.842-2.339 4.687-4.566 4.935.359.309.678.919.678 1.852 0 1.336-.012 2.415-.012 2.743 0 .267.18.579.688.481C19.137 20.162 22 16.418 22 12c0-5.523-4.477-10-10-10z"/>
    </svg>
);

function GitHubLoginButton({
    disabled,
    short = false,
    githubClientId
}: {
    disabled?: boolean,
    /** The provider's name alone, for a row of buttons side by side. */
    short?: boolean,
    githubClientId: string
}) {
    const handleClick = () => {
        // GitHub OAuth Apps do not implement PKCE, so `state` is the whole
        // binding between this click and the code that comes back.
        void startOAuthRedirect({
            provider: "github",
            authorizeUrl: "https://github.com/login/oauth/authorize",
            clientId: githubClientId,
            redirectUri: window.location.origin + window.location.pathname,
            scope: "read:user,user:email"
        });
    };

    return (
        <LoginButton
            disabled={disabled}
            text={short ? "GitHub" : "Sign in with GitHub"}
            icon={<GitHubIcon/>}
            onClick={handleClick}
        />
    );
}

const LinkedInIcon = () => (
    <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
        <path d="M19 0h-14c-2.761 0-5 2.239-5 5v14c0 2.761 2.239 5 5 5h14c2.762 0 5-2.239 5-5v-14c0-2.761-2.238-5-5-5zm-11 19h-3v-11h3v11zm-1.5-12.268c-.966 0-1.75-.79-1.75-1.764s.784-1.764 1.75-1.764 1.75.79 1.75 1.764-.783 1.764-1.75 1.764zm13.5 12.268h-3v-5.604c0-3.368-4-3.113-4 0v5.604h-3v-11h3v1.765c1.396-2.586 7-2.777 7 2.476v6.759z"/>
    </svg>
);

function LinkedInLoginButton({
    disabled,
    short = false,
    linkedinClientId
}: {
    disabled?: boolean,
    /** The provider's name alone, for a row of buttons side by side. */
    short?: boolean,
    linkedinClientId: string
}) {
    const handleClick = () => {
        void startOAuthRedirect({
            provider: "linkedin",
            authorizeUrl: "https://www.linkedin.com/oauth/v2/authorization",
            clientId: linkedinClientId,
            redirectUri: window.location.origin + window.location.pathname,
            scope: "openid profile email"
        });
    };

    return (
        <LoginButton
            disabled={disabled}
            text={short ? "LinkedIn" : "Sign in with LinkedIn"}
            icon={<LinkedInIcon/>}
            onClick={handleClick}
        />
    );
}

function LoginForm({
    onClose,
    onForgotPassword,
    authController,
    registrationMode,
    noUserComponent,
    disableSignupScreen,
    bootstrapMode = false,
    switchToRegister,
    switchToLogin,
    defaultEmail,
    defaultPassword,
    onSignedIn,
    newsletterOptIn = false,
    setNewsletterOptIn,
    showNewsletterOptIn = false,
    embedded = false,
    disabled = false
}: {
    onClose: () => void,
    onForgotPassword?: () => void,
    authController: AuthControllerExtended,
    registrationMode: boolean,
    noUserComponent?: ReactNode,
    disableSignupScreen: boolean,
    bootstrapMode?: boolean,
    switchToRegister?: () => void,
    switchToLogin?: () => void,
    defaultEmail?: string,
    defaultPassword?: string,
    /** The address the controller just accepted, reported after every success. */
    onSignedIn?: (email: string) => void,
    newsletterOptIn?: boolean,
    setNewsletterOptIn?: (checked: boolean) => void,
    /**
     * Render the newsletter opt-in here. Only bootstrap mode does: everywhere
     * else it lives on the provider screen, which bootstrap mode never shows.
     */
    showNewsletterOptIn?: boolean,
    /**
     * The form is the screen's home (the form-first layout): no back arrow,
     * since there is nowhere to go back to, and no heading, since the host
     * page titles the sign-in.
     */
    embedded?: boolean,
    /**
     * The view's `disabled`, for a form shown in place of the provider
     * buttons: a host that gates sign-in (a consent tick in `topComponent`)
     * gates the form's submit the same way it gated the buttons.
     */
    disabled?: boolean
}) {
    const passwordRef = useRef<HTMLInputElement | null>(null);
    const { t } = useTranslation();

    // `Typography variant="label"` already renders a real <label> element, it just
    // never pointed at anything, so each field fell back to naming itself after its
    // own placeholder — the password field announced as eight bullets. Associating
    // the existing labels beats passing the kit's `label` prop here: that one moves
    // the text inside the box (`pt-6 pb-2` at this size) and hides the placeholder
    // until focus, which would redesign the login screen to fix a name.
    const emailId = useId();
    const passwordId = useId();
    const [confirmationSent, setConfirmationSent] = useState(false);
    const displayNameId = useId();

    const [email, setEmail] = useState<string | undefined>(defaultEmail);
    const [password, setPassword] = useState<string | undefined>(defaultPassword);
    const [displayName, setDisplayName] = useState<string>();

    useEffect(() => {
        if (!document) return;
        const escFunction = (event: KeyboardEvent) => {
            if (event.key === "Escape" && !isKeyHandled(event)) {
                event.preventDefault();
                onClose();
            }
        };
        document.addEventListener("keydown", escFunction, false);
        return () => {
            document.removeEventListener("keydown", escFunction, false);
        };
    }, [onClose]);

    // Both controller methods record the failure in `authProviderError` — which
    // this form renders above — and then rethrow for programmatic callers. This
    // is not one of those: without a catch here every rejected sign-in becomes an
    // unhandled rejection, reported as a crash by anything listening for one,
    // while the user has already been shown the error.
    // Fires only on the resolution path, i.e. after the controller accepted
    // the credentials — a ticked box on a failed attempt must not subscribe
    // an address its owner never proved they control.
    function reportSignedIn(email: string) {
        onSignedIn?.(email);
    }

    function handleEnterPassword() {
        if (email && password && authController.emailPasswordLogin) {
            void Promise.resolve(authController.emailPasswordLogin(email, password))
                .then(() => reportSignedIn(email))
                .catch(() => undefined);
        }
    }

    function handleRegistration() {
        if (email && password && authController.register) {
            void Promise.resolve(authController.register(email, password, displayName))
                .then((result) => {
                    // Confirm-first: nobody is signed in until the link in the
                    // mail is followed.
                    if (result?.confirmationRequired) setConfirmationSent(true);
                    else reportSignedIn(email);
                })
                .catch(() => undefined);
        }
    }

    const handleSubmit = (event: React.FormEvent) => {
        event.preventDefault();
        if (disabled) return;
        if (registrationMode)
            handleRegistration();
        else
            handleEnterPassword();
    };

    const title = bootstrapMode
        ? "Welcome!"
        : registrationMode
            ? "Create account"
            : "Sign in";

    const subtitle = bootstrapMode
        ? "Create your admin account to get started. This account will have admin privileges."
        : registrationMode
            ? "Fill in your details to create a new account"
            : "Enter your credentials to continue";

    const buttonLabel = registrationMode ? "Create account" : "Sign in";

    if (confirmationSent) {
        return (
            <div className="flex flex-col w-full gap-4 mt-2">
                <div className="flex flex-col items-center text-center rounded-xl p-6 bg-surface-raised">
                    <CheckCircle2Icon size={iconSize.large} className="mb-3 text-primary"/>
                    <Typography variant="subtitle1" className="mb-2">
                        {t("auth_confirm_email_sent_title")}
                    </Typography>
                    <Typography variant="body2" color="secondary">
                        {t("auth_confirm_email_sent_body")}
                    </Typography>
                </div>
                <Button onClick={onClose} variant="filled" color="primary" size="large" className="w-full">
                    {t("auth_continue_to_sign_in")}
                </Button>
            </div>
        );
    }

    return (
        <form onSubmit={handleSubmit} className="flex flex-col w-full gap-1 mt-2">
            {!bootstrapMode && !embedded && (
                <div className="w-full mb-2 -ml-2.5">
                    <IconButton aria-label={t("back")} onClick={onClose}>
                        <ArrowLeftIcon/>
                    </IconButton>
                </div>
            )}

            {(() => {
                const err = signInRefusal(authController);
                if (!err) return null;
                const msg = authErrorMessage(err, t);
                return (
                    <div className="w-full mb-2">
                        <ErrorView error={msg}/>
                    </div>
                );
            })()}

            {!embedded && (
                <>
                    <Typography variant="h6" className="mb-0.5">
                        {title}
                    </Typography>
                    <Typography variant="body2" color="secondary" className="mb-5">
                        {subtitle}
                    </Typography>
                </>
            )}

            {registrationMode && !bootstrapMode && noUserComponent && (
                <div className="w-full mb-2">
                    {noUserComponent}
                </div>
            )}

            {registrationMode && (
                <div className="w-full mb-3">
                    <Typography variant="label" component="label" color="secondary" className="mb-1" htmlFor={displayNameId}>
                        Display Name
                    </Typography>
                    <TextField placeholder="Jane Doe (optional)"
                        id={displayNameId}
                        className={loginFieldClasses}
                        value={displayName ?? ""}
                        disabled={authController.initialLoading}
                        type="text"
                        size="medium"
                        onChange={(event) => setDisplayName(event.target.value)}/>
                </div>
            )}

            <div className="w-full mb-3">
                <Typography variant="label" component="label" color="secondary" className="mb-1" htmlFor={emailId}>
                    Email
                </Typography>
                <TextField placeholder="you@example.com"
                    id={emailId}
                    className={loginFieldClasses}
                    autoFocus
                    value={email ?? ""}
                    disabled={authController.initialLoading}
                    type="email"
                    size="medium"
                    onChange={(event) => setEmail(event.target.value)}/>
            </div>

            <div className="w-full mb-1">
                <Typography variant="label" component="label" color="secondary" className="mb-1" htmlFor={passwordId}>
                    Password
                </Typography>
                <TextField
                    id={passwordId}
                    className={loginFieldClasses}
                    value={password ?? ""}
                    disabled={authController.initialLoading}
                    inputRef={passwordRef}
                    type="password"
                    size="medium"
                    onChange={(event) => setPassword(event.target.value)}/>
            </div>

            {registrationMode && (
                <Typography variant="caption" color="secondary" className="mb-3">
                    Password must be 8+ characters with uppercase, lowercase, and a number
                </Typography>
            )}

            {!registrationMode && onForgotPassword && (
                <div className="w-full text-right mb-3">
                    <button
                        type="button"
                        className="text-xs font-medium hover:underline cursor-pointer text-primary dark:text-primary-light"
                        onClick={onForgotPassword}
                    >
                        Forgot password?
                    </button>
                </div>
            )}

            {/* Bootstrap mode only — see `showNewsletterOptIn`. Every other
                route to this form came through the provider screen, which is
                where the box now is. */}
            {showNewsletterOptIn && (
                <label className="flex items-center gap-2 cursor-pointer mt-1 mb-1">
                    <Checkbox
                        checked={newsletterOptIn}
                        onCheckedChange={(checked) => setNewsletterOptIn?.(checked === true)}
                        size="small"
                    />
                    <Typography variant="caption" color="secondary" className="select-none">
                        {t("join_newsletter")}
                    </Typography>
                </label>
            )}

            <LoadingButton
                type="submit"
                variant="filled"
                color="primary"
                className="w-full mt-1"
                size="large"
                loading={authController.authLoading}
                disabled={disabled || authController.authLoading || !email || !password}
            >
                {buttonLabel}
            </LoadingButton>

            {/* Switch between login/register */}
            {switchToRegister && (
                <div className="mt-4 text-center">
                    <Typography variant="body2" color="secondary">
                        Don&apos;t have an account?{" "}
                        <button
                            type="button"
                            className="font-semibold hover:underline cursor-pointer text-primary dark:text-primary-light"
                            onClick={switchToRegister}
                        >
                            Create one
                        </button>
                    </Typography>
                </div>
            )}

            {switchToLogin && (
                <div className="mt-4 text-center">
                    <Typography variant="body2" color="secondary">
                        Already have an account?{" "}
                        <button
                            type="button"
                            className="font-semibold hover:underline cursor-pointer text-primary dark:text-primary-light"
                            onClick={switchToLogin}
                        >
                            Sign in
                        </button>
                    </Typography>
                </div>
            )}
        </form>
    );
}

/** How a factor is named in the picker: the name its owner gave it, if any. */
function factorName(factor: MfaFactorSummary, index: number, t: (key: string) => string): string {
    if (factor.friendlyName) return factor.friendlyName;
    const kind = factor.factorType === "totp" ? t("auth_mfa_factor_totp") : factor.factorType;
    return `${kind} ${index + 1}`;
}

/**
 * The second step of a sign-in refused with `MFA_REQUIRED`: a code from the
 * authenticator app, or one of the recovery codes, in the same field — the
 * server tries the one and then the other.
 *
 * The challenge is opened on the first submit and answered by every code
 * after it until it is spent, which is after five wrong ones: the next code
 * then opens a new one. The pending token behind both lasts five minutes from
 * the password; once it has lapsed nothing here can help, so the step says so
 * and sends the visitor back to sign in again.
 */
function MfaChallengeForm({
    pending,
    authController,
    onBack,
    onSignedIn
}: {
    pending: PendingMfaSignIn,
    authController: AuthControllerExtended,
    /** Back to the sign-in screen the refusal came from. */
    onBack: () => void,
    /** Called once the controller has accepted a code. */
    onSignedIn?: () => void
}) {
    const { t } = useTranslation();
    const factorFieldId = useId();
    const codeId = useId();
    const [factorId, setFactorId] = useState(pending.factors[0].id);
    const [code, setCode] = useState("");
    const [challengeId, setChallengeId] = useState<string | null>(null);
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [expired, setExpired] = useState(false);

    // A challenge belongs to one factor: another factor needs its own.
    const chooseFactor = (id: string) => {
        setFactorId(id);
        setChallengeId(null);
        setError(null);
    };

    const handleSubmit = async (event: React.FormEvent) => {
        event.preventDefault();
        const answer = code.trim();
        const { startMfaChallenge, verifyMfaChallenge } = authController;
        if (!answer || submitting || expired || !startMfaChallenge || !verifyMfaChallenge) return;

        setError(null);
        setSubmitting(true);
        try {
            const id = challengeId ?? await startMfaChallenge(pending.mfaToken, factorId);
            setChallengeId(id);
            await verifyMfaChallenge(pending.mfaToken, id, answer);
            onSignedIn?.();
        } catch (err: unknown) {
            switch (classifyMfaRefusal(err)) {
                case "invalid-code":
                    setCode("");
                    setError(t("auth_mfa_code_invalid"));
                    break;
                case "exhausted":
                    setCode("");
                    setChallengeId(null);
                    setError(t("auth_mfa_challenge_exhausted"));
                    break;
                case "expired":
                    setExpired(true);
                    setError(t("auth_mfa_expired"));
                    break;
                default:
                    setError(authErrorMessage(err, t));
            }
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <form onSubmit={handleSubmit} className="flex flex-col w-full gap-1 mt-2">
            <div className="w-full mb-2 -ml-2.5">
                <IconButton onClick={onBack} aria-label={t("back")}>
                    <ArrowLeftIcon/>
                </IconButton>
            </div>

            <Typography variant="h6" className="mb-0.5">
                {t("auth_mfa_title")}
            </Typography>
            <Typography variant="body2" color="secondary" className="mb-5">
                {t("auth_mfa_subtitle")}
            </Typography>

            {error && (
                <div className="w-full mb-3">
                    <ErrorView error={error}/>
                </div>
            )}

            {pending.factors.length > 1 && (
                <div className="w-full mb-3">
                    <Typography variant="label" component="label" color="secondary" className="mb-1" htmlFor={factorFieldId}>
                        {t("auth_mfa_factor_label")}
                    </Typography>
                    <Select
                        id={factorFieldId}
                        aria-label={t("auth_mfa_factor_label")}
                        value={factorId}
                        onValueChange={chooseFactor}
                        disabled={submitting || expired}
                        size="medium"
                        fullWidth
                    >
                        {pending.factors.map((factor, index) => (
                            <SelectItem key={factor.id} value={factor.id}>
                                {factorName(factor, index, t)}
                            </SelectItem>
                        ))}
                    </Select>
                </div>
            )}

            <div className="w-full mb-3">
                <Typography variant="label" component="label" color="secondary" className="mb-1" htmlFor={codeId}>
                    {t("auth_mfa_code_label")}
                </Typography>
                {/* Text, not numeric: a recovery code has letters in it. */}
                <TextField
                    id={codeId}
                    className={loginFieldClasses}
                    autoFocus
                    autoComplete="one-time-code"
                    autoCapitalize="none"
                    spellCheck={false}
                    value={code}
                    disabled={expired}
                    type="text"
                    size="medium"
                    onChange={(event) => setCode(event.target.value)}
                />
            </div>

            {expired
                ? (
                    <Button onClick={onBack} variant="filled" color="primary" size="large" className="w-full mt-1">
                        {t("auth_mfa_sign_in_again")}
                    </Button>
                )
                : (
                    <LoadingButton
                        type="submit"
                        variant="filled"
                        color="primary"
                        className="w-full mt-1"
                        size="large"
                        loading={submitting}
                        disabled={submitting || !code.trim()}
                    >
                        {t("auth_mfa_verify")}
                    </LoadingButton>
                )}
        </form>
    );
}

/**
 * Leave an email link for the app's own address, with a fresh load.
 *
 * The router, when there is one, still stands on `/reset-password`: rewriting
 * the address under it would leave it rendering a route that does not exist
 * the moment the user signs in. A load starts it where the app starts, and the
 * spent token leaves the address bar and the history entry with it.
 */
function leaveEmailLink() {
    window.location.replace(appAddressOfEmailLink(window.location));
}

/** What to say about a refused email-link token, or any other failure. */
function emailLinkErrorMessage(error: unknown, t: (key: string) => string): string {
    if (error instanceof Error && "code" in error && error.code === "INVALID_TOKEN") {
        return t("auth_link_invalid_or_expired");
    }
    return authErrorMessage(error, t);
}

/**
 * The step a reset link opens: a new password for the account the token was
 * issued to. An invitation sends the same link, so this is also where an
 * invited user — created without a password — sets their first one.
 */
function ResetPasswordForm({
    token,
    authController,
    onDone
}: {
    token: string,
    authController: AuthControllerExtended,
    /** Back to the app's own address, and the sign-in screen. */
    onDone: () => void
}) {
    const { t } = useTranslation();
    const passwordId = useId();
    const confirmationId = useId();
    const [password, setPassword] = useState("");
    const [confirmation, setConfirmation] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [changed, setChanged] = useState(false);

    const handleSubmit = async (event: React.FormEvent) => {
        event.preventDefault();
        setError(null);

        if (!authController.resetPassword) {
            setError(t("auth_password_reset_unavailable"));
            return;
        }
        if (password !== confirmation) {
            setError(t("passwords_dont_match"));
            return;
        }

        setSubmitting(true);
        try {
            await authController.resetPassword(token, password);
            setChanged(true);
        } catch (err: unknown) {
            setError(emailLinkErrorMessage(err, t));
        } finally {
            setSubmitting(false);
        }
    };

    if (changed) {
        return (
            <div className="flex flex-col w-full gap-4 mt-2">
                <div className="flex flex-col items-center text-center rounded-xl p-6 bg-surface-raised">
                    <CheckCircle2Icon size={iconSize.large} className="mb-3 text-primary"/>
                    <Typography variant="subtitle1" className="mb-2">
                        {t("auth_password_changed_title")}
                    </Typography>
                    <Typography variant="body2" color="secondary">
                        {t("auth_password_changed_body")}
                    </Typography>
                </div>

                <Button onClick={onDone} variant="filled" color="primary" size="large" className="w-full">
                    {t("auth_continue_to_sign_in")}
                </Button>
            </div>
        );
    }

    return (
        <form onSubmit={handleSubmit} className="flex flex-col w-full gap-1 mt-2">
            <div className="w-full mb-2 -ml-2.5">
                <IconButton onClick={onDone} aria-label={t("back")}>
                    <ArrowLeftIcon/>
                </IconButton>
            </div>

            <Typography variant="h6" className="mb-0.5">
                {t("auth_new_password_title")}
            </Typography>
            <Typography variant="body2" color="secondary" className="mb-5">
                {t("auth_new_password_subtitle")}
            </Typography>

            {error && (
                <div className="w-full mb-3">
                    <ErrorView error={error}/>
                </div>
            )}

            <div className="w-full mb-3">
                <Typography variant="label" component="label" color="secondary" className="mb-1" htmlFor={passwordId}>
                    {t("new_password")}
                </Typography>
                <TextField
                    id={passwordId}
                    className={loginFieldClasses}
                    autoFocus
                    autoComplete="new-password"
                    value={password}
                    type="password"
                    size="medium"
                    onChange={(event) => setPassword(event.target.value)}
                />
            </div>

            <div className="w-full mb-1">
                <Typography variant="label" component="label" color="secondary" className="mb-1" htmlFor={confirmationId}>
                    {t("confirm_password")}
                </Typography>
                <TextField
                    id={confirmationId}
                    className={loginFieldClasses}
                    autoComplete="new-password"
                    value={confirmation}
                    type="password"
                    size="medium"
                    onChange={(event) => setConfirmation(event.target.value)}
                />
            </div>

            <Typography variant="caption" color="secondary" className="mb-3">
                {t("auth_password_requirements")}
            </Typography>

            <LoadingButton
                type="submit"
                variant="filled"
                color="primary"
                className="w-full mt-1"
                size="large"
                loading={submitting}
                disabled={submitting || !password || !confirmation}
            >
                {t("auth_set_password")}
            </LoadingButton>
        </form>
    );
}

/**
 * The step a verification link opens.
 *
 * The link proves the inbox, not who registered the address. So when the
 * account holds a password, the server asks for it before keeping it
 * (`PROOF_REQUIRED`): the owner types the password they chose and is signed
 * in; someone who never set one — whose address a stranger registered —
 * verifies without it, and the stranger's password is removed.
 */
function VerifyEmailView({
    token,
    authController,
    onDone
}: {
    token: string,
    authController: AuthControllerExtended,
    onDone: () => void
}) {
    const { t } = useTranslation();
    const [status, setStatus] = useState<"verifying" | "proof" | "verified" | "failed">("verifying");
    const [error, setError] = useState<string | null>(null);
    const [password, setPassword] = useState("");
    const [submitting, setSubmitting] = useState(false);
    const [passwordRemoved, setPasswordRemoved] = useState(false);
    const passwordId = useId();
    // Once per token. A second call — a development double-mount, say —
    // would race the first for the same token.
    const requestedRef = useRef(false);

    const verify = useCallback(async (options?: { password?: string; removeUnproven?: boolean }) => {
        setError(null);
        try {
            if (!authController.verifyEmail) return;
            const result = await authController.verifyEmail(token, options);
            setPasswordRemoved(result?.passwordRemoved === true);
            setStatus("verified");
        } catch (err: unknown) {
            if (err instanceof Error && "code" in err && err.code === "PROOF_REQUIRED") {
                setStatus("proof");
                return;
            }
            if (options?.password !== undefined && err instanceof Error && "code" in err && err.code === "INVALID_CREDENTIALS") {
                setError(t("auth_verify_email_wrong_password"));
                return;
            }
            setError(emailLinkErrorMessage(err, t));
            setStatus("failed");
        }
    }, [authController, token, t]);

    useEffect(() => {
        if (requestedRef.current) return;
        requestedRef.current = true;
        if (!authController.verifyEmail) {
            setError(t("auth_email_verification_unavailable"));
            setStatus("failed");
            return;
        }
        void verify();
    }, [authController, verify, t]);

    if (status === "verifying") {
        return (
            <div className="flex flex-col items-center w-full gap-4 mt-6 mb-4">
                <CircularProgress size="small"/>
                <Typography variant="body2" color="secondary">
                    {t("auth_verifying_email")}
                </Typography>
            </div>
        );
    }

    if (status === "proof") {
        const submit = (options: { password?: string; removeUnproven?: boolean }) => {
            setSubmitting(true);
            void verify(options).finally(() => setSubmitting(false));
        };
        return (
            <form
                className="flex flex-col w-full gap-1 mt-2"
                onSubmit={(event) => {
                    event.preventDefault();
                    if (password) submit({ password });
                }}
            >
                <Typography variant="h6" className="mb-0.5">
                    {t("auth_verify_email_proof_title")}
                </Typography>
                <Typography variant="body2" color="secondary" className="mb-5">
                    {t("auth_verify_email_proof_body")}
                </Typography>
                {error && (
                    <div className="w-full mb-3">
                        <ErrorView error={error}/>
                    </div>
                )}
                <div className="w-full mb-3">
                    <Typography variant="label" component="label" color="secondary" className="mb-1" htmlFor={passwordId}>
                        {t("auth_verify_email_password_label")}
                    </Typography>
                    <TextField
                        id={passwordId}
                        className={loginFieldClasses}
                        autoFocus
                        autoComplete="current-password"
                        value={password}
                        type="password"
                        size="medium"
                        onChange={(event) => setPassword(event.target.value)}
                    />
                </div>
                <LoadingButton
                    type="submit"
                    variant="filled"
                    color="primary"
                    className="w-full mt-1"
                    size="large"
                    loading={submitting}
                    disabled={submitting || !password}
                >
                    {t("auth_verify_email_with_password")}
                </LoadingButton>
                <Button
                    variant="text"
                    className="w-full mt-1"
                    disabled={submitting}
                    onClick={() => submit({ removeUnproven: true })}
                >
                    {t("auth_verify_email_without_password")}
                </Button>
            </form>
        );
    }

    return (
        <div className="flex flex-col w-full gap-4 mt-2">
            {status === "verified"
                ? (
                    <div className="flex flex-col items-center text-center rounded-xl p-6 bg-surface-raised">
                        <CheckCircle2Icon size={iconSize.large} className="mb-3 text-primary"/>
                        <Typography variant="subtitle1" className="mb-2">
                            {t("auth_email_verified_title")}
                        </Typography>
                        <Typography variant="body2" color="secondary">
                            {passwordRemoved ? t("auth_email_verified_password_removed_body") : t("auth_email_verified_body")}
                        </Typography>
                    </div>
                )
                : (
                    <>
                        <Typography variant="h6" className="mb-0.5">
                            {t("auth_email_verification_failed_title")}
                        </Typography>
                        {error && <ErrorView error={error}/>}
                    </>
                )}

            <Button onClick={onDone} variant="filled" color="primary" size="large" className="w-full">
                {t("auth_continue_to_sign_in")}
            </Button>
        </div>
    );
}

/**
 * "Continue with Corabase Cloud": on a backend whose platform signs the
 * project's owners in, the way in for the person who owns it, who holds no
 * password here. It goes to the project's page in the platform's console,
 * which comes back with a sign-in token (`auth/platform-signin.ts`). Without
 * a `url` only the line that explains it is shown.
 */
function PlatformSignIn({ platformSignIn, disabled }: { platformSignIn: { url?: string }, disabled?: boolean }) {
    const { t } = useTranslation();
    const url = platformSignIn.url;
    return (
        <div className="w-full flex flex-col gap-2">
            {url && (
                <Button
                    component="a"
                    href={url}
                    variant="filled"
                    color="primary"
                    size="large"
                    className="w-full"
                    disabled={disabled}
                >
                    {t("auth_continue_with_platform")}
                </Button>
            )}
            <Typography variant="caption" color="secondary" className="text-center">
                {t("auth_platform_signin_hint")}
            </Typography>
        </div>
    );
}

/**
 * The step a magic link opens: it signs in with the link's token as soon as the
 * screen loads. Success is not shown here — the user is signed in, and the
 * view leaves for the app's address. A second factor takes over the screen
 * the way it does after any sign-in, because the controller records the
 * refusal where the code step reads it.
 */
function MagicLinkView({
    token,
    authController,
    onDone
}: {
    token: string,
    authController: AuthControllerExtended,
    onDone: () => void
}) {
    const { t } = useTranslation();
    const [error, setError] = useState<string | null>(null);
    // Once per token: a magic link is single use, and a second request would
    // find it spent and say so over a sign-in that worked.
    const requestedRef = useRef(false);

    useEffect(() => {
        if (requestedRef.current) return;
        requestedRef.current = true;
        if (!authController.magicLinkLogin) {
            setError(t("auth_magic_link_unavailable"));
            return;
        }
        authController.magicLinkLogin(token).catch((err: unknown) => {
            // The code step answers this one; it is not a failure.
            if (err instanceof Error && "code" in err && err.code === "MFA_REQUIRED") return;
            setError(emailLinkErrorMessage(err, t));
        });
    }, [authController, token, t]);

    if (!error) {
        return (
            <div className="flex flex-col items-center w-full gap-4 mt-6 mb-4">
                <CircularProgress size="small"/>
                <Typography variant="body2" color="secondary">
                    {t("auth_signing_in_with_link")}
                </Typography>
            </div>
        );
    }

    return (
        <div className="flex flex-col w-full gap-4 mt-2">
            <Typography variant="h6" className="mb-0.5">
                {t("auth_magic_link_failed_title")}
            </Typography>
            <ErrorView error={error}/>
            <Button onClick={onDone} variant="filled" color="primary" size="large" className="w-full">
                {t("auth_continue_to_sign_in")}
            </Button>
        </div>
    );
}

/**
 * The step an address-change link opens: the account moves onto its new
 * address as soon as the screen loads, signed in or not — the link proves the
 * new inbox, which is all the move needs.
 */
function ConfirmEmailChangeView({
    token,
    authController,
    onDone
}: {
    token: string,
    authController: AuthControllerExtended,
    onDone: () => void
}) {
    const { t } = useTranslation();
    const [status, setStatus] = useState<"confirming" | "confirmed" | "failed">("confirming");
    const [error, setError] = useState<string | null>(null);
    const [result, setResult] = useState<{ email: string; removedProviders: string[] } | null>(null);
    // Once per token: a second request — a development double-mount — would
    // find it spent and report a failure over a change that happened.
    const requestedRef = useRef(false);

    useEffect(() => {
        if (requestedRef.current) return;
        requestedRef.current = true;
        if (!authController.confirmEmailChange) {
            setError(t("auth_email_change_unavailable"));
            setStatus("failed");
            return;
        }
        authController.confirmEmailChange(token).then((moved) => {
            setResult(moved);
            setStatus("confirmed");
        }).catch((err: unknown) => {
            setError(emailChangeErrorMessage(err, t));
            setStatus("failed");
        });
    }, [authController, token, t]);

    if (status === "confirming") {
        return (
            <div className="flex flex-col items-center w-full gap-4 mt-6 mb-4">
                <CircularProgress size="small"/>
                <Typography variant="body2" color="secondary">
                    {t("auth_confirming_email_change")}
                </Typography>
            </div>
        );
    }

    return (
        <div className="flex flex-col w-full gap-4 mt-2">
            {status === "confirmed" && result
                ? (
                    <div className="flex flex-col items-center text-center rounded-xl p-6 bg-surface-raised">
                        <CheckCircle2Icon size={iconSize.large} className="mb-3 text-primary"/>
                        <Typography variant="subtitle1" className="mb-2">
                            {t("auth_email_change_confirmed_title")}
                        </Typography>
                        <Typography variant="body2" color="secondary">
                            {t("auth_email_change_confirmed_body", { email: result.email })}
                        </Typography>
                        {result.removedProviders.length > 0 && (
                            <Typography variant="body2" color="secondary" className="mt-2">
                                {t("auth_email_change_providers_removed", { providers: result.removedProviders.join(", ") })}
                            </Typography>
                        )}
                    </div>
                )
                : (
                    <>
                        <Typography variant="h6" className="mb-0.5">
                            {t("auth_email_change_failed_title")}
                        </Typography>
                        {error && <ErrorView error={error}/>}
                    </>
                )}

            <Button onClick={onDone} variant="filled" color="primary" size="large" className="w-full">
                {t("auth_email_change_continue")}
            </Button>
        </div>
    );
}

function ForgotPasswordForm({
    onClose,
    authController
}: {
    onClose: () => void,
    authController: AuthControllerExtended
}) {
    const { t } = useTranslation();
    const [email, setEmail] = useState<string>("");
    const [submitted, setSubmitted] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const emailId = useId();

    useEffect(() => {
        if (!document) return;
        const escFunction = (event: KeyboardEvent) => {
            if (event.key === "Escape" && !isKeyHandled(event)) {
                event.preventDefault();
                onClose();
            }
        };
        document.addEventListener("keydown", escFunction, false);
        return () => {
            document.removeEventListener("keydown", escFunction, false);
        };
    }, [onClose]);

    const handleSubmit = async (event: React.FormEvent) => {
        event.preventDefault();
        setError(null);

        if (!email) {
            setError("Please enter your email address");
            return;
        }

        if (!authController.forgotPassword) {
            setError("Password reset is not available with this auth provider.");
            return;
        }

        try {
            await authController.forgotPassword(email);
            setSubmitted(true);
        } catch (err: unknown) {
            // Check for EMAIL_NOT_CONFIGURED error
            if (err instanceof Error && (err as { code?: string }).code === "EMAIL_NOT_CONFIGURED") {
                setError("Password reset is not available. Please contact your administrator.");
            } else {
                // Still show success (security: don't reveal if email exists)
                setSubmitted(true);
            }
        }
    };

    if (submitted) {
        return (
            <div className="flex flex-col w-full gap-4 mt-2">
                <div className="w-full -ml-2.5">
                    <IconButton aria-label={t("back")} onClick={onClose}>
                        <ArrowLeftIcon/>
                    </IconButton>
                </div>

                <div className="text-center rounded-xl p-6 bg-surface-raised">
                    <div className="text-3xl mb-3">📧</div>
                    <Typography variant="subtitle1" className="mb-2">
                        Check your email
                    </Typography>
                    <Typography variant="body2" color="secondary">
                        If an account exists for <strong>{email}</strong>, you&apos;ll receive a password reset link shortly.
                    </Typography>
                </div>

                <Button onClick={onClose} variant="text" className="mt-2">
                    Back to sign in
                </Button>
            </div>
        );
    }

    return (
        <form onSubmit={handleSubmit} className="flex flex-col w-full gap-1 mt-2">
            <div className="w-full mb-2 -ml-2.5">
                    <IconButton aria-label={t("back")} onClick={onClose}>
                        <ArrowLeftIcon/>
                </IconButton>
            </div>

            <Typography variant="h6" className="mb-0.5">
                Reset password
            </Typography>
            <Typography variant="body2" color="secondary" className="mb-5">
                Enter your email and we&apos;ll send you a reset link.
            </Typography>

            {error && (
                <div className="w-full mb-3">
                    <ErrorView error={error}/>
                </div>
            )}

            <div className="w-full mb-3">
                <Typography variant="label" component="label" color="secondary" className="mb-1" htmlFor={emailId}>
                    Email
                </Typography>
                <TextField
                    placeholder="you@example.com"
                    id={emailId}
                    className={loginFieldClasses}
                    autoFocus
                    value={email}
                    type="email"
                    size="medium"
                    onChange={(event) => setEmail(event.target.value)}
                />
            </div>

            <LoadingButton
                type="submit"
                variant="filled"
                className="w-full"
                size="large"
                loading={authController.authLoading}
                disabled={authController.authLoading || !email}
            >
                Send reset link
            </LoadingButton>
        </form>
    );
}
