import React, { useLayoutEffect, useRef } from "react";
import { useCorabaseRegistryDispatch } from "../hooks";
import type { CorabaseAuthViewConfig } from "@corabase/cms-types";

/**
 * Declarative component to configure authentication in Corabase.
 * Renders nothing — purely registers config into the CorabaseRegistry.
 *
 * This is a framework-level component that lives in core since
 * authentication is cross-cutting (admin, Studio, any app area).
 * @group Core
 */
export function CorabaseAuth({ loginView }: CorabaseAuthViewConfig) {
    const dispatch = useCorabaseRegistryDispatch();
    const registeredRef = useRef(false);

    useLayoutEffect(() => {
        dispatch.registerAuth({ loginView });
        registeredRef.current = true;
        return () => {
            registeredRef.current = false;
            dispatch.unregisterAuth();
        };
    }, [dispatch, loginView]);

    return null;
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseAuth` in 0.39. */
export { CorabaseAuth as RebaseAuth };
