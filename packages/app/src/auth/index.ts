/**
 * Authentication controller for Corabase frontends.
 *
 * Provides the `useCorabaseAuthController` hook and API utilities for
 * communicating with a Corabase backend's JWT auth endpoints.
 *
 * The generic LoginView and CorabaseAuth components that render on top of this
 * controller are in `../components`. Both are re-exported from the package
 * root, which is where applications should import them from.
 */

// Types
export type {
    CorabaseAuthController, RebaseAuthController,
    CorabaseAuthControllerProps, RebaseAuthControllerProps,
    User,
    AuthTokens,
    DeviceSession,
    AuthResponse,
    RefreshResponse
} from "./types";

export { useCorabaseAuthController, useRebaseAuthController } from "./useCorabaseAuthController";
// API utilities
export { fetchAuthConfig, clearAuthConfigCache, createAuthConfigCache } from "./api";
export type { AuthConfigResponse, AuthConfigCache } from "./api";
// Sign in with Apple in the admin: building blocks of the LoginView, for a copy of it
export { isAppleCancellation, preloadAppleSdk } from "./apple-sign-in";
// Sign in with Google, the same: the script its button runs, fetched on demand
export { loadGoogleIdentityServices } from "./google-sign-in";
