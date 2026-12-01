import type { AppView } from "@corabase/cms-types";
import React, { useEffect } from "react";
import { useLocation } from "react-router";
import { useUrlController } from "../hooks/navigation/contexts/UrlContext";
import { useAdminModeController } from "@corabase/app";
import { modePath } from "../util/mode_path";

export interface AdminModeSyncerProps {
    /**
     * Map of views designated as 'Studio' views.
     * Navigating to any of these views will automatically flag the admin mode as "studio".
     */
    devViews?: AppView[];
}

/**
 * A highly customizable utility component that observes react-router routes and
 * actively shifts the internal Corabase `adminModeController` context to match
 * the user's active window segment (e.g., Content vs Studio mode).
 *
 * Placing this anywhere safely inside the Corabase layout automatically triggers
 * UI mode synchronization.
 */
export function AdminModeSyncer({ devViews }: AdminModeSyncerProps) {
    const location = useLocation();
    const urlController = useUrlController();
    const adminModeController = useAdminModeController();

    // Keep track of the current mode using a ref to avoid adding it to the dependency array
    const currentModeRef = React.useRef(adminModeController.mode);
    currentModeRef.current = adminModeController.mode;

    // Stable ref for setMode so it doesn't trigger the effect
    const setModeRef = React.useRef(adminModeController.setMode);
    setModeRef.current = adminModeController.setMode;

    useEffect(() => {
        const path = location.pathname;
        const isContentRoute = urlController.isUrlCollectionPath(path) || path === modePath("cms", urlController.basePath);

        // Check both devViews slugs AND the studio home path (/s or basePath/s)
        const studioHomePath = modePath("studio", urlController.basePath);
        const isStudioRoute = path === studioHomePath || path.startsWith(studioHomePath + "/") || devViews?.some(view => {
            const viewPath = urlController.buildAppUrlPath(view.slug);
            return path.startsWith(`${viewPath}/`) || path === viewPath;
        });

        if (isStudioRoute && currentModeRef.current !== "studio") {
            setModeRef.current("studio");
        } else if (isContentRoute && currentModeRef.current !== "cms") {
            setModeRef.current("cms");
        }
    }, [location.pathname, urlController, devViews]);

    return null;
}

