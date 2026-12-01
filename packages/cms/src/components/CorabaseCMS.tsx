import React, { useLayoutEffect } from "react";
import { useCorabaseEmbedHost, useCorabaseRegistryDispatch } from "@corabase/app";
import type { CorabaseCMSConfig } from "@corabase/cms-types";

/**
 * The admin panel's content: every table the backend serves the signed-in
 * user, with no configuration at all, plus what you add.
 *
 * Renders nothing — it registers its configuration with `<Corabase>`, and
 * `<CorabaseShell>` draws the panel from it.
 *
 * - `tableCustomizations` — `customizeTable(...)` results: labels, icons, view
 *   modes, field components and actions for the served tables.
 * - `externalCollections` — collections whose rows live elsewhere
 *   (`defineFirestoreCollection`), side by side with the tables.
 * - `tables` — for embedding and tests only: the tables to render instead of
 *   the ones the server serves.
 *
 * When `collectionEditor` is provided, the built-in visual schema editor
 * is auto-wired as a native feature (slots, provider, Studio view) without
 * needing any external plugin.
 *
 * @example
 * ```tsx
 * <Corabase client={corabaseClient} dataSources={[firestoreSource]} authController={authController}>
 *     <CorabaseAuth/>
 *     <CorabaseCMS tableCustomizations={[postsCms]} externalCollections={[firestoreEvents]}/>
 *     <CorabaseShell title="Acme Ops"/>
 * </Corabase>
 * ```
 */
export function CorabaseCMS({
    tableCustomizations,
    uiConfig,
    externalCollections,
    tables,
    views,
    homePage,
    entityViews,
    collectionViews,
    entityActions,
    collectionEditor: collectionEditorProp,
    navigationGroupMappings,
    basePath
}: CorabaseCMSConfig) {
    const dispatch = useCorabaseRegistryDispatch();

    // In an embedding (an MCP App view, `embed_host.ts`) the schema editor,
    // which writes the project's files, is not offered. The collections are
    // narrowed there by the navigation, which composes them.
    const collectionEditor = useCorabaseEmbedHost() ? undefined : collectionEditorProp;

    useLayoutEffect(() => {
        dispatch.registerAdmin({
            tableCustomizations,
            uiConfig,
            externalCollections,
            tables,
            views,
            homePage,
            entityViews,
            collectionViews,
            entityActions,
            collectionEditor,
            navigationGroupMappings,
            basePath
        });
        return () => dispatch.unregisterAdmin();
    }, [dispatch, tableCustomizations, uiConfig, externalCollections, tables, views, homePage, entityViews, collectionViews, entityActions, collectionEditor, navigationGroupMappings, basePath]);

    return null;
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseCMS` in 0.39. */
export { CorabaseCMS as RebaseCMS };
