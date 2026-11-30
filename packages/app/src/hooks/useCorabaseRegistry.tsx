import React, { createContext, useContext, useState, useCallback, useMemo, useRef } from "react";
import type { CorabaseRegistryController, CorabaseCMSConfig, CorabaseStudioConfig, CorabaseAuthViewConfig } from "@corabase/cms-types";

/**
 * Split into two contexts to prevent infinite re-render loops:
 * - DispatchContext: stable register/unregister functions (never changes identity)
 * - StateContext: the current config values (changes when modules register)
 *
 * Feature components (CorabaseAuth, CorabaseCMS, CorabaseStudio) only consume
 * the dispatch context, so registering does NOT cause them to re-render.
 * CorabaseShell consumes state context to read the collected configs.
 */

interface RegistryDispatch {
    registerAdmin: (config: CorabaseCMSConfig) => void;
    unregisterAdmin: () => void;
    registerStudio: (config: CorabaseStudioConfig) => void;
    unregisterStudio: () => void;
    registerAuth: (config: CorabaseAuthViewConfig) => void;
    unregisterAuth: () => void;
}

interface RegistryState {
    cmsConfig: CorabaseCMSConfig | null;
    studioConfig: CorabaseStudioConfig | null;
    authConfig: CorabaseAuthViewConfig | null;
}

const RegistryDispatchContext = createContext<RegistryDispatch | undefined>(undefined);
const RegistryStateContext = createContext<RegistryState>({
    cmsConfig: null,
    studioConfig: null,
    authConfig: null
});

export function CorabaseRegistryProvider({ children }: { children: React.ReactNode }) {
    const [cmsConfig, setCmsConfig] = useState<CorabaseCMSConfig | null>(null);
    const [studioConfig, setStudioConfig] = useState<CorabaseStudioConfig | null>(null);
    const [authConfig, setAuthConfig] = useState<CorabaseAuthViewConfig | null>(null);

    // Dispatch functions are stable — never change identity
    const dispatch = useMemo<RegistryDispatch>(() => ({
        registerAdmin: (config: CorabaseCMSConfig) => setCmsConfig(config),
        unregisterAdmin: () => setCmsConfig(null),
        registerStudio: (config: CorabaseStudioConfig) => setStudioConfig(config),
        unregisterStudio: () => setStudioConfig(null),
        registerAuth: (config: CorabaseAuthViewConfig) => setAuthConfig(config),
        unregisterAuth: () => setAuthConfig(null)
    }), []);

    const state = useMemo<RegistryState>(() => ({
        cmsConfig,
studioConfig,
authConfig
    }), [cmsConfig, studioConfig, authConfig]);

    return (
        <RegistryDispatchContext.Provider value={dispatch}>
            <RegistryStateContext.Provider value={state}>
                {children}
            </RegistryStateContext.Provider>
        </RegistryDispatchContext.Provider>
    );
}

/**
 * Returns the full registry (state + dispatch).
 * Use this in CorabaseShell where you need to read configs.
 */
export function useCorabaseRegistry(): CorabaseRegistryController {
    const dispatch = useContext(RegistryDispatchContext);
    const state = useContext(RegistryStateContext);
    if (!dispatch) {
        throw new Error("useCorabaseRegistry must be used inside <Corabase>");
    }
    return useMemo(() => ({ ...state,
...dispatch }), [state, dispatch]);
}

/**
 * Returns only the stable dispatch functions.
 * Use this in feature components (CorabaseAuth, CorabaseCMS, CorabaseStudio)
 * to avoid re-render loops.
 */
export function useCorabaseRegistryDispatch(): RegistryDispatch {
    const dispatch = useContext(RegistryDispatchContext);
    if (!dispatch) {
        throw new Error("useCorabaseRegistryDispatch must be used inside <Corabase>");
    }
    return dispatch;
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseRegistryProvider` in 0.39. */
export { CorabaseRegistryProvider as RebaseRegistryProvider };
/** @deprecated Renamed to `useCorabaseRegistry` in 0.39. */
export { useCorabaseRegistry as useRebaseRegistry };
/** @deprecated Renamed to `useCorabaseRegistryDispatch` in 0.39. */
export { useCorabaseRegistryDispatch as useRebaseRegistryDispatch };
