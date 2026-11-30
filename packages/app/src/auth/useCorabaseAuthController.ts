import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { deepEqual } from "fast-equals";
import { CorabaseClientError } from "@corabase/types";
import type { User, AuthChangeEvent, CorabaseSession } from "@corabase/types";
import type { AuthConfigResponse } from "./api";
import { CorabaseAuthController, CorabaseAuthControllerProps } from "./types";
import { bindSessionCachesToUser, clearSessionCaches } from "./session_caches";
import { isAppleCancellation } from "./apple-sign-in";
import { platformSignInFromAddress } from "./platform-signin";

/**
 * Auth controller hook for JWT-based authentication.
 *
 * This is a thin React binding over the headless SDK `client.auth`.
 * It synchronizes React state with the SDK's internal state and delegates
 * all operations to the SDK to ensure a single source of truth for
 * authentication sessions across the entire application.
 *
 * @param props Configuration options
 * @returns CorabaseAuthController instance
 */
export function useCorabaseAuthController(
    props: CorabaseAuthControllerProps = {}
): CorabaseAuthController {
    const { client, onSignOut, defineRolesFor } = props;
    const auth = client?.auth;

    const [user, setUser] = useState<User | null>(null);
    const [authLoading, setAuthLoading] = useState(false);
    const [initialLoading, setInitialLoading] = useState(true);
    const [authError, setAuthError] = useState<Error | null>(null);
    const [authProviderError, setAuthProviderError] = useState<Error | null>(null);
    const [loginSkipped, setLoginSkipped] = useState(false);
    const [extra, setExtra] = useState<unknown>(null);
    const [authConfig, setAuthConfig] = useState<AuthConfigResponse | null>(null);
    const [authConfigFailed, setAuthConfigFailed] = useState(false);
    const [heldScopes, setHeldScopes] = useState<string[] | undefined>(undefined);

    const isMountedRef = useRef(true);
    // Keep a stable ref to onSignOut so the listener never goes stale.
    const onSignOutRef = useRef(onSignOut);
    onSignOutRef.current = onSignOut;
    // Keep a stable ref to defineRolesFor too, so an inline (non-memoized)
    // function from the consumer does not re-run the sync effect on every
    // render — which would re-subscribe to auth events and re-fetch the
    // (uncached) auth config each time.
    const defineRolesForRef = useRef(defineRolesFor);
    defineRolesForRef.current = defineRolesFor;

    const clearError = useCallback(() => {
        setAuthProviderError(null);
    }, []);

    // Sync state with client.auth
    useEffect(() => {
        if (!auth) {
            setInitialLoading(false);
            return;
        }

        isMountedRef.current = true;

        // `defineRolesFor` is usually a fetch, so updates can finish out of
        // order. Only the latest one may set the user: an earlier call that
        // resolves last would otherwise bring back a user who has since signed
        // out, or overwrite the one who signed in after them.
        let latestUpdate = 0;

        const updateState = async (session: CorabaseSession | null) => {
            if (!isMountedRef.current) return;
            const update = ++latestUpdate;

            let userToSet = session?.user ?? null;
            const defineRolesFor = defineRolesForRef.current;
            if (userToSet && defineRolesFor) {
                try {
                    const roles = await defineRolesFor(userToSet);
                    if (roles && isMountedRef.current) {
                        userToSet = { ...userToSet, roles };
                    }
                } catch (e) {
                    console.error("Error defining roles:", e);
                }
            }

            if (update !== latestUpdate) return;
            if (isMountedRef.current) {
                const nextUser = userToSet;
                if (nextUser) bindSessionCachesToUser(nextUser.uid);
                // A token refresh (hourly, and a few times at boot) hands over a
                // freshly mapped user every time. The same user, field for field,
                // keeps the object the app already holds: as a new one it changed
                // the controller, and with it every context consumer, and re-ran
                // every effect keyed on the user.
                setUser(previous => (previous && nextUser && deepEqual(previous, nextUser)) ? previous : nextUser);
            }
        };

        // Fetched at mount and again on every sign-in and sign-out. The config
        // is not fixed for the life of the tab: `needsSetup` turns false the
        // moment the first admin is created, and a stale `true` showed only
        // the bootstrap form to the next person to sign out — no way to sign
        // in until a reload. Only the latest answer is applied.
        let latestConfigRequest = 0;
        function loadAuthConfig() {
            if (!auth) return;
            const request = ++latestConfigRequest;
            auth.getAuthConfig().then((config: AuthConfigResponse) => {
                if (isMountedRef.current && request === latestConfigRequest) setAuthConfig(config);
            }).catch((e: unknown) => {
                // Swallowed entirely before. This is what tells the login view which
                // providers exist, so losing it renders a login form that is wrong
                // rather than one that is broken — the hardest kind to report. Not
                // promoted to `authError`, which blanks the whole app: a signed-in
                // user is unaffected by this failing.
                console.warn("[Corabase] Could not load the backend auth configuration; " +
                    "the login view will fall back to defaults.", e);
                if (isMountedRef.current && request === latestConfigRequest) setAuthConfigFailed(true);
            });
        }

        const syncState = async (event: AuthChangeEvent, session: CorabaseSession | null) => {
            if (event === "SIGNED_IN" || event === "SIGNED_OUT") {
                loadAuthConfig();
            }
            if (event === "SIGNED_OUT") {
                // What the session that just ended read. The caches are
                // module-level and keyed by path only, so without this the next
                // user in the same tab is shown rows they may not be allowed to
                // read — tables and previews render straight out of them.
                clearSessionCaches();
            }
            await updateState(session);
            if (event === "SIGNED_OUT") {
                if (isMountedRef.current) {
                    setLoginSkipped(false);
                }
                onSignOutRef.current?.();
            }
        };

        // Initial sync with whatever is currently in the SDK
        updateState(auth.getSession());

        // Opened from the platform's console with a sign-in token in the
        // address: it is taken out of the address now, and spent once the SDK
        // has settled. The first screen stays the loading one until then, so
        // an owner sent here never sees a login form flash past.
        const signInWithPlatformToken = auth.signInWithPlatformToken?.bind(auth);
        const platformSignIn = typeof window !== "undefined" && signInWithPlatformToken
            ? platformSignInFromAddress(token => auth.isInitialized().then(() => signInWithPlatformToken(token)))
            : undefined;

        // Wait for SDK initialization (restoring session from storage or silent refresh)
        auth.isInitialized().then(async () => {
            if (platformSignIn) {
                await platformSignIn.catch((error: unknown) => {
                    if (isMountedRef.current) setAuthProviderError(error instanceof Error ? error : new Error(String(error)));
                });
            }
            if (isMountedRef.current) {
                updateState(auth.getSession());
                setInitialLoading(false);
            }
        }).catch(() => {
            if (isMountedRef.current) setInitialLoading(false);
        });

        // Fetch backend auth configuration
        loadAuthConfig();

        const unsubscribe = auth.onAuthStateChange(syncState);

        return () => {
            isMountedRef.current = false;
            unsubscribe();
        };
    }, [auth]);

    // The scopes the signed-in user holds, read again whenever who that is, or
    // which roles they have, changes. A screen offers an admin action only to
    // those its route admits; `undefined` — not yet known — admits nobody.
    const scopeListing = client?.personalKeys;
    const signedInAs = user ? `${user.uid}|${(user.roles ?? []).join(",")}` : undefined;
    useEffect(() => {
        setHeldScopes(undefined);
        if (!signedInAs || !scopeListing) return;
        let current = true;
        scopeListing.listScopes()
            .then(({ held }) => { if (current) setHeldScopes(held); })
            .catch((e: unknown) => console.warn("[Corabase] Could not read the scopes this user holds.", e));
        return () => { current = false; };
    }, [signedInAs, scopeListing]);

    const getAuthToken = useCallback(async (): Promise<string> => {
        if (!auth) throw new Error("Corabase client with auth is required");
        let session = auth.getSession();

        // On load the session may still be being restored (in cookie mode it
        // always is, until the server answers): what that finds is the answer.
        if (!session) {
            await auth.isInitialized().catch(() => undefined);
            session = auth.getSession();
        }

        // Nobody is signed in, so there is nothing to refresh. Asking anyway
        // sent a `POST /auth/refresh` the server could only refuse, an error in
        // the console for every anonymous caller.
        if (!session) {
            throw new CorabaseClientError("Not signed in: there is no session to read a token from.", { code: "NOT_SIGNED_IN" });
        }

        // A token with time left is returned as it is. So is one whose expiry
        // the server never stated: the SDK uses it until the server refuses
        // it, and reading the missing expiry as passed refreshed the session —
        // a `POST /auth/refresh` and a rotated refresh token — on every call.
        if (session.accessToken && (!Number.isFinite(session.expiresAt) || session.expiresAt > Date.now() + 10000)) {
            return session.accessToken;
        }

        // Otherwise, refresh
        const newSession = await auth.refreshSession();
        return newSession.accessToken;
    }, [auth]);

    const signOut = useCallback(async () => {
        if (!auth) return;
        setAuthLoading(true);
        try {
            await auth.signOut();
            // signOut emits SIGNED_OUT → syncState calls onSignOutRef.current
        } catch (error: unknown) {
            const err = error instanceof Error ? error : new Error(String(error));
            setAuthProviderError(err);
        } finally {
            setAuthLoading(false);
        }
    }, [auth]);

    const emailPasswordLogin = useCallback(async (email: string, password: string) => {
        if (!auth) throw new Error("Corabase client with auth is required");
        setAuthLoading(true);
        setAuthProviderError(null);
        try {
            await auth.signInWithEmail(email, password);
        } catch (error: unknown) {
            const err = error instanceof Error ? error : new Error(String(error));
            setAuthProviderError(err);
            throw error;
        } finally {
            setAuthLoading(false);
        }
    }, [auth]);

    const register = useCallback(async (email: string, password: string, displayName?: string) => {
        if (!auth) throw new Error("Corabase client with auth is required");
        setAuthLoading(true);
        setAuthProviderError(null);
        try {
            const result = await auth.signUp(email, password, displayName);
            const confirmationRequired = typeof result === "object" && result !== null
                && "confirmationRequired" in result && result.confirmationRequired === true;
            return { confirmationRequired };
        } catch (error: unknown) {
            const err = error instanceof Error ? error : new Error(String(error));
            setAuthProviderError(err);
            throw error;
        } finally {
            setAuthLoading(false);
        }
    }, [auth]);

    const googleLogin = useCallback(async (
        payload: { idToken: string } | { accessToken: string } | { code: string; redirectUri: string }
    ) => {
        if (!auth) throw new Error("Corabase client with auth is required");
        setAuthLoading(true);
        setAuthProviderError(null);
        try {
            await auth.signInWithGoogle(payload);
        } catch (error: unknown) {
            const err = error instanceof Error ? error : new Error(String(error));
            setAuthProviderError(err);
            throw error;
        } finally {
            setAuthLoading(false);
        }
    }, [auth]);

    const oauthLogin = useCallback(async (providerId: string, payload: Record<string, unknown>) => {
        if (!auth) throw new Error("Corabase client with auth is required");
        setAuthLoading(true);
        setAuthProviderError(null);
        try {
            await auth.signInWithOAuth(providerId, payload);
        } catch (error: unknown) {
            const err = error instanceof Error ? error : new Error(String(error));
            setAuthProviderError(err);
            throw error;
        } finally {
            setAuthLoading(false);
        }
    }, [auth]);

    const appleLogin = useCallback(async (options?: { clientId?: string; redirectUri?: string }) => {
        if (!auth?.signInWithApplePopup) throw new Error("Corabase client with auth is required");
        setAuthLoading(true);
        setAuthProviderError(null);
        try {
            // Called straight from the click, with nothing awaited before it:
            // Apple's popup has to open in the task the click started.
            await auth.signInWithApplePopup(options);
        } catch (error: unknown) {
            // Closing Apple's popup is an answer, not a failure.
            if (!isAppleCancellation(error)) {
                setAuthProviderError(error instanceof Error ? error : new Error(String(error)));
            }
            throw error;
        } finally {
            setAuthLoading(false);
        }
    }, [auth]);

    /**
     * Open the challenge that finishes a sign-in refused with `MFA_REQUIRED`.
     *
     * `mfaToken` is that refusal's `details.mfaToken`, sent on this request
     * only. Every sign-in method above lands such a refusal in
     * `authProviderError`, which is where the login view reads it from.
     */
    const startMfaChallenge = useCallback(async (mfaToken: string, factorId: string) => {
        if (!auth?.mfa) throw new Error("Corabase client with MFA is required");
        const { challengeId } = await auth.mfa.challenge(factorId, { mfaToken });
        return challengeId;
    }, [auth]);

    /**
     * Answer that challenge. On success the SDK adopts the session and emits
     * SIGNED_IN, which sets the user like any other sign-in.
     *
     * A refused code is rethrown and NOT recorded in `authProviderError`: the
     * code step reports it itself, and the refusal it would replace is the
     * `MFA_REQUIRED` that says a sign-in is still waiting for its second
     * factor.
     */
    const verifyMfaChallenge = useCallback(async (mfaToken: string, challengeId: string, code: string) => {
        if (!auth?.mfa) throw new Error("Corabase client with MFA is required");
        setAuthLoading(true);
        try {
            await auth.mfa.verifyChallenge(challengeId, code, { mfaToken });
            // Answered. Left in place, the refusal would reopen the code step
            // — for a token long expired — the next time the login screen is
            // shown, after a sign-out.
            setAuthProviderError(null);
        } finally {
            setAuthLoading(false);
        }
    }, [auth]);

    const skipLogin = useCallback(() => {
        setLoginSkipped(true);
        setUser(null);
    }, []);

    const forgotPassword = useCallback(async (email: string) => {
        if (!auth) throw new Error("Corabase client with auth is required");
        setAuthLoading(true);
        setAuthProviderError(null);
        try {
            await auth.resetPasswordForEmail(email);
        } catch (error: unknown) {
            const err = error instanceof Error ? error : new Error(String(error));
            setAuthProviderError(err);
            throw error;
        } finally {
            setAuthLoading(false);
        }
    }, [auth]);

    const resetPassword = useCallback(async (token: string, password: string) => {
        if (!auth) throw new Error("Corabase client with auth is required");
        setAuthLoading(true);
        setAuthProviderError(null);
        try {
            await auth.resetPassword(token, password);
        } catch (error: unknown) {
            const err = error instanceof Error ? error : new Error(String(error));
            setAuthProviderError(err);
            throw error;
        } finally {
            setAuthLoading(false);
        }
    }, [auth]);

    const verifyEmail = useCallback(async (token: string, options?: { password?: string; removeUnproven?: boolean }) => {
        if (!auth?.verifyEmail) throw new Error("Corabase client with email verification is required");
        const result = await auth.verifyEmail(token, options);
        const isObject = typeof result === "object" && result !== null;
        return {
            passwordRemoved: isObject && "passwordRemoved" in result && result.passwordRemoved === true,
            signedIn: isObject && "session" in result && Boolean(result.session)
        };
    }, [auth]);

    const changePassword = useCallback(async (oldPassword: string, newPassword: string) => {
        if (!auth) throw new Error("Corabase client with auth is required");
        setAuthLoading(true);
        setAuthProviderError(null);
        try {
            // The SDK adopts the fresh session the server answers with: this
            // device stays signed in, every other one is signed out.
            await auth.changePassword(oldPassword, newPassword);
        } catch (error: unknown) {
            const err = error instanceof Error ? error : new Error(String(error));
            setAuthProviderError(err);
            throw error;
        } finally {
            setAuthLoading(false);
        }
    }, [auth]);

    /**
     * Sign in with a magic link's token. The SDK adopts the session and emits
     * SIGNED_IN; a refusal lands in `authProviderError` like every other
     * sign-in's, which is how an `MFA_REQUIRED` reaches the code step.
     */
    const magicLinkLogin = useCallback(async (token: string) => {
        if (!auth?.verifyMagicLink) throw new Error("Corabase client with magic links is required");
        setAuthLoading(true);
        setAuthProviderError(null);
        try {
            await auth.verifyMagicLink(token);
        } catch (error: unknown) {
            const err = error instanceof Error ? error : new Error(String(error));
            setAuthProviderError(err);
            throw error;
        } finally {
            setAuthLoading(false);
        }
    }, [auth]);


    const changeEmail = useCallback(async (newEmail: string) => {
        if (!auth?.changeEmail) throw new Error("Corabase client with email change is required");
        return await auth.changeEmail(newEmail);
    }, [auth]);

    const confirmEmailChange = useCallback(async (token: string) => {
        if (!auth?.confirmEmailChange) throw new Error("Corabase client with email change is required");
        const { email, removedProviders } = await auth.confirmEmailChange(token);
        return { email, removedProviders };
    }, [auth]);

    const updateProfile = useCallback(async (displayName?: string, photoURL?: string) => {
        if (!auth) throw new Error("Corabase client with auth is required");
        setAuthLoading(true);
        setAuthProviderError(null);
        try {
            const updatedUser = await auth.updateUser({ displayName, photoURL });
            return updatedUser;
        } catch (error: unknown) {
            const err = error instanceof Error ? error : new Error(String(error));
            setAuthProviderError(err);
            throw error;
        } finally {
            setAuthLoading(false);
        }
    }, [auth]);

    const fetchSessions = useCallback(async () => {
        if (!auth) throw new Error("Corabase client with auth is required");
        return await auth.getSessions();
    }, [auth]);

    const revokeSession = useCallback(async (sessionId: string) => {
        if (!auth) throw new Error("Corabase client with auth is required");
        await auth.revokeSession(sessionId);
    }, [auth]);

    const revokeAllSessions = useCallback(async () => {
        if (!auth) throw new Error("Corabase client with auth is required");
        await auth.revokeAllSessions();
    }, [auth]);

    const baseUrl = client?.baseUrl;
    const getApiUrl = useCallback(() => baseUrl, [baseUrl]);
    const googleClientId = props.googleClientId;

    // One object per state, not per render: the controller is the auth
    // context's value, and `useCorabaseContext()` is rebuilt — for every consumer
    // in the app — whenever it changes. Every field it carries is in the deps.
    return useMemo<CorabaseAuthController>(() => ({
        user,
        authLoading,
        initialLoading,
        authError,
        authProviderError,
        loginSkipped,
        needsSetup: authConfig?.needsSetup ?? false,
        registrationEnabled: authConfig?.registrationEnabled ?? false,
        getAuthToken,
        getApiUrl,
        signOut,
        emailPasswordLogin,
        register,
        googleLogin,
        oauthLogin,
        // Offered only when the client can open Apple's popup.
        appleLogin: auth?.signInWithApplePopup ? appleLogin : undefined,
        skipLogin,
        forgotPassword,
        resetPassword,
        verifyEmail,
        changePassword,
        // Offered only when the client can, so the settings view and the
        // link's screen can tell a missing feature from a failed request.
        changeEmail: auth?.changeEmail ? changeEmail : undefined,
        magicLinkLogin: auth?.verifyMagicLink ? magicLinkLogin : undefined,
        // Where "Continue with Corabase Cloud" goes, when the backend's platform
        // signs its project's owners in; see `platform-signin.ts`.
        platformSignIn: authConfig?.platformSignIn,
        confirmEmailChange: auth?.confirmEmailChange ? confirmEmailChange : undefined,
        updateProfile,
        fetchSessions,
        revokeSession,
        revokeAllSessions,
        clearError,
        setAuthProviderError,
        // Offered only when the client can answer a challenge, so a login
        // view can tell a second step it can take from one it cannot.
        startMfaChallenge: auth?.mfa ? startMfaChallenge : undefined,
        verifyMfaChallenge: auth?.mfa ? verifyMfaChallenge : undefined,
        heldScopes,
        // `null` until the config has been read, so the panel waits for it
        // rather than asking for storage sources the backend may not have.
        // `undefined` when it cannot be read, or says nothing: ask then.
        storageEnabled: authConfig
            ? authConfig.storage
            : (auth && !authConfigFailed ? null : undefined),
        extra,
        setExtra,
        // `authConfig` is null until `GET /auth/config` lands, so each fallback
        // is what to assume *while it is still in flight* — not a stand-in for a
        // backend that might omit the field. The backend always sends all of them.
        capabilities: {
            emailPasswordLogin: true,
            googleLogin: !!(googleClientId),
            registrationEnabled: authConfig?.registrationEnabled ?? false,
            passwordReset: authConfig?.passwordReset ?? false,
            // True while loading: the admin UI's "Reset Password" action is worth
            // showing optimistically and hiding once a backend says it cannot.
            adminPasswordReset: authConfig?.adminPasswordReset ?? true,
            sessionManagement: true,
            profileUpdate: true,
            emailVerification: authConfig?.emailVerification ?? false,
            enabledProviders: authConfig?.enabledProviders ?? [],
            providerClientIds: authConfig?.providerClientIds ?? {}
        }
    }), [
        user, authLoading, initialLoading, authError, authProviderError, loginSkipped,
        authConfig, authConfigFailed, heldScopes, extra, auth, googleClientId,
        getAuthToken, getApiUrl, signOut, emailPasswordLogin, register, googleLogin, oauthLogin, appleLogin,
        skipLogin, forgotPassword, resetPassword, verifyEmail, changePassword, changeEmail,
        magicLinkLogin, confirmEmailChange, updateProfile, fetchSessions, revokeSession,
        revokeAllSessions, clearError, startMfaChallenge, verifyMfaChallenge
    ]);
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `useCorabaseAuthController` in 0.39. */
export { useCorabaseAuthController as useRebaseAuthController };
