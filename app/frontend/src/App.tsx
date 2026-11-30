import React from "react";
import "@fontsource/jetbrains-mono";
import "@fontsource-variable/inter";
import "@fontsource-variable/instrument-sans";
import type { AnalyticsEvent } from "@corabase/cms-types";

// Global gtag function injected by the GA4 script in index.html, on demo.corabase.dev only
declare function gtag(...args: unknown[]): void;

import { useCorabaseAuthController } from "@corabase/app";
import { Corabase, CorabaseAuth } from "@corabase/app";
// The design reference renders every component in the kit. It is a hidden
// dev route, so it must not sit in the eager set the login screen waits on —
// the bundle budget refuses that. Lazy: the chunk downloads on first visit.
const UIReferenceView = React.lazy(() =>
    import("@corabase/app/debug").then((m) => ({ default: m.UIReferenceView }))
);
import { CorabaseCMS, CorabaseShell } from "@corabase/cms";
import type { CorabasePlugin } from "@corabase/cms-types";
import { useDataEnhancementPlugin } from "@corabase/plugin-ai";
import { insightSlots } from "./InsightSlots";
import { CorabaseStudio } from "@corabase/studio";
import { createCorabaseClient } from "@corabase/client";
import { tableCustomizations } from "./cms";
// The admin panel's shared layout for each table (labels, columns, views).
import uiConfig from "./cms/ui-config.json";
import { BlogEntryPreview } from "./BlogEntryPreview";
import { ProductPriceMapView } from "./ProductPriceMapView";
import { DemoLoginView } from "./DemoLoginView";

// Configuration from environment
const API_URL = import.meta.env.VITE_API_URL || (import.meta.env.DEV ? "http://localhost:3001" : undefined);
const GOOGLE_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID;

// One client for the page, created when this module loads. Inside a component,
// even in a `useMemo`, `<React.StrictMode>` builds a second one in development,
// and both restore the session and open their own connections.
const rebaseClient = createCorabaseClient({
    baseUrl: API_URL,
    // Local-first: reads populate an IndexedDB row database and fall back
    // to it when the network is gone, and writes made offline apply
    // immediately and replay when it returns.
    offline: true
});

export function App() {

    // Forward all Corabase analytics events to GA4
    const onAnalyticsEvent = React.useCallback((event: AnalyticsEvent, data?: object) => {
        if (typeof gtag === "function") {
            gtag("event", event, data);
        }
    }, []);

    const authController = useCorabaseAuthController({
        client: rebaseClient,
        googleClientId: GOOGLE_CLIENT_ID
    });


    const dataEnhancementPlugin = useDataEnhancementPlugin();

    const collectionEditor = React.useMemo(() => ({
        getAuthToken: authController.getAuthToken
    }), [authController.getAuthToken]);

    const plugins: CorabasePlugin[] = React.useMemo(
        () => [dataEnhancementPlugin],
        [dataEnhancementPlugin]
    );

    const entityViews = React.useMemo(() => [
        {
            key: "blog_preview",
            name: "Preview",
            Builder: BlogEntryPreview,
            position: "start" as const
        }
    ], []);

    // Custom collection view modes, referenced by key from a table's
    // `customViews` (frontend/src/cms). Products names "price-map".
    const collectionViews = React.useMemo(() => [
        {
            key: "price-map",
            name: "Price map",
            icon: "ChartScatter",
            Builder: ProductPriceMapView
        }
    ], []);

    const customViews = React.useMemo(() => [
        {
            slug: "debug/ui",
            name: "UI Reference / Debug",
            icon: "Plus",
            // Reachable at /debug/ui, but kept off the home page and the drawer:
            // this is the design reference, not something a demo visitor wants
            // sitting between the collections.
            hideFromNavigation: true,
            view: <React.Suspense fallback={null}><UIReferenceView /></React.Suspense>
        }
    ], []);

    return (
        <Corabase
            client={rebaseClient}
            authController={authController}
            plugins={plugins}
            slots={insightSlots}
            onAnalyticsEvent={onAnalyticsEvent}
        >
            <CorabaseAuth loginView={<DemoLoginView authController={authController} googleClientId={GOOGLE_CLIENT_ID}/>}/>
            {/* Every table the backend serves is in the panel on its own;
                these are only what this demo changes about how they look. */}
            <CorabaseCMS
                tableCustomizations={tableCustomizations}
                uiConfig={uiConfig}
                collectionEditor={collectionEditor}
                entityViews={entityViews}
                collectionViews={collectionViews}
                views={customViews}
            />
            <CorabaseStudio/>
            <CorabaseShell title="Corabase"/>
        </Corabase>
    );
}
