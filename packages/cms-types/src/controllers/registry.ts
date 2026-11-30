import { ReactNode } from "react";

import type { AppViewsBuilder } from "../types/builders";
import type { EntityCustomView } from "../types/entity_views";
import type { CollectionCustomView } from "../types/collection_views";
import type { EntityAction } from "../types/entity_actions";
import type { AppView, NavigationGroupMapping } from "./navigation";
import type { AdminCollection } from "../admin_collection";
import type { TableCustomization } from "../table_customization";
import type { TableDescriptor } from "@corabase/types";

/**
 * Options to enable the built-in collection editor.
 * When provided to `<CorabaseCMS>`, the editor is auto-wired as a native feature.
 */
export interface CollectionEditorOptions {
    /**
     * Function that returns an auth token for schema-editor API calls.
     * Falls back to `authController.getAuthToken` when omitted.
     */
    getAuthToken?: () => Promise<string | null>;
    /** Mark the editor as read-only (disable mutations). */
    readOnly?: boolean;
    /** Suggested base paths shown when creating new collections. */
    pathSuggestions?: string[];
}

/**
 * What `<CorabaseCMS>` registers. The panel has two inputs: the tables the
 * server serves (`GET /api/schema/tables`), with `tableCustomizations` folded
 * in, and `externalCollections`, whose rows live elsewhere.
 */
export interface CorabaseCMSConfig {
    /**
     * Presentation for the tables the server serves, one `customizeTable(...)`
     * result per table: labels, icons, view modes, field components, actions.
     *
     * Every table the signed-in user may see is shown with no configuration at
     * all (`GET /api/schema/tables`); a customization only states what differs
     * from those defaults. One for a table the user is not served is ignored,
     * with a warning in development. Two for the same table throw.
     *
     * @example
     * ```tsx
     * const postsCms = customizeTable<typeof posts>("posts", { icon: "FileText", group: "Content" });
     * <CorabaseCMS tableCustomizations={[postsCms]}/>
     * ```
     */
    tableCustomizations?: readonly TableCustomization[];

    /**
     * The workspace's UI preferences as the collection editor wrote them in
     * development: the contents of `frontend/src/cms/ui-config.json`, as
     * `{ tables: { <slug>: <preferences> } }`. Folded in after
     * `tableCustomizations` and before the preferences stored on the server
     * (the workspace's, then the signed-in user's).
     *
     * Read as data and validated: an entry that is not a table preference
     * (`UiTablePreferences`) is skipped with a warning in development.
     *
     * @example
     * ```tsx
     * import uiConfig from "./cms/ui-config.json";
     * <CorabaseCMS tableCustomizations={customizations} uiConfig={uiConfig}/>
     * ```
     */
    uiConfig?: { tables?: { [slug: string]: object } };

    /**
     * Collections whose rows live outside the Corabase backend — Firestore's,
     * from `defineFirestoreCollection` — shown beside the tables in the same
     * navigation, search and reference picker. Each is read through the data
     * source it names (`dataSource`, registered on `<Corabase dataSources>`), and
     * references between them and the tables resolve in both directions.
     *
     * A slug may name one collection only: an external collection with the slug
     * of a served table, or of another collection, throws, naming both.
     *
     * @example
     * ```tsx
     * const events = defineFirestoreCollection({ slug: "fs_events", path: "events", dataSource: "firestore", fields: { … } });
     * <CorabaseCMS externalCollections={[events]}/>
     * ```
     */
    externalCollections?: readonly AdminCollection[];

    /**
     * For embedding and tests: the tables to render instead of the ones the
     * server serves. Given, the panel asks the server for none and projects
     * these, with `tableCustomizations` folded in, exactly as it would the
     * served ones — build them with `compileTables` from `@corabase/common`.
     *
     * An app talking to its own backend leaves this out.
     *
     * @example
     * ```tsx
     * const tables = compileTables([posts, authors]);
     * <CorabaseCMS tables={tables} tableCustomizations={[postsCms]}/>
     * ```
     */
    tables?: readonly TableDescriptor[];

    /**
     * Custom top-level views added to the main navigation.
     * Accepts a static array of views or an async builder function
     * that receives the current user/auth context for role-based views.
     */
    views?: AppView[] | AppViewsBuilder;

    homePage?: ReactNode;
    entityViews?: EntityCustomView[];

    /**
     * Custom collection view modes available to every collection by `key`.
     * A collection opts into one by naming that key in `admin.customViews`,
     * the same way `entityViews` works.
     */
    collectionViews?: CollectionCustomView[];

    entityActions?: EntityAction[];

    /**
     * Centralized configuration for how collections and views are grouped
     * in the navigation sidebar and home page.
     * Each mapping defines a named group and the collection/view slugs
     * that belong to it. The array order determines group display order.
     * Entry order within each group determines card order.
     */
    navigationGroupMappings?: NavigationGroupMapping[];

    /**
     * Enable the built-in visual collection/schema editor.
     * Pass `true` for zero-config, or an options object for fine-grained control.
     * When enabled, the editor slots, provider, and Studio schema view
     * are all auto-wired — no plugin or manual view injection needed.
     */
    collectionEditor?: boolean | CollectionEditorOptions;

    /**
     * URL path prefix the admin is mounted under, when it does not live at the
     * site root. Set this when the admin is rendered inside a path-prefixed
     * route (e.g. `<Route path="/admin/*">`) so URL⇄collection resolution
     * accounts for the prefix — otherwise the current path won't be recognized
     * as a collection path and views hang on a spinner with no data fetch.
     *
     * Do NOT set this when mounting via a react-router `basename` — react-router
     * already strips the prefix from the location, so the default (`/`) is correct.
     *
     * @default "/"
     */
    basePath?: string;
}

export interface CorabaseStudioConfig {
    /**
     * Which built-in tools to register. Omit for all of them; pass a shorter
     * list to hide the rest.
     *
     * `"users"` is the old name of `"roles"`, accepted and warned about once:
     * users are a collection now, edited in the content, and the tool kept
     * only the roles.
     */
    tools?: ("tables" | "sql" | "js" | "rls" | "storage" | "cron" | "schema-visualizer" | "branches" | "backups" | "database" | "api" | "webhooks" | "logs" | "roles" | "users" | "api-keys")[];

    /** Replaces the Studio landing page. */
    homePage?: ReactNode;

    /**
     * Your own tools, added beside the built-in ones.
     *
     * These are ordinary {@link AppView}s — the only thing that makes a view a
     * Studio tool rather than a CMS view is being registered here rather than
     * on `<CorabaseCMS views>`: the drawer shows CMS views in content mode and
     * these in Studio mode.
     *
     * @example
     * ```tsx
     * <CorabaseStudio devViews={[
     *     { slug: "queues", name: "Queues", group: "Compute", view: <QueuesView/> }
     * ]}/>
     * ```
     */
    devViews?: AppView[];
}

/**
 * Props of the `<CorabaseAuth>` front-end route — what the sign-in screen renders.
 *
 * Named `CorabaseAuthConfig` until it collided head-on with `CorabaseAuthConfig` in
 * `@corabase/server`, which is the *backend* auth configuration: JWT secrets,
 * OAuth providers, password hooks, the users collection. Two unrelated shapes
 * under one name, one of them exported from a package whose whole job is to be
 * imported alongside the other.
 */
export interface CorabaseAuthViewConfig {
    loginView?: ReactNode;
}

export interface CorabaseRegistryController {
    // Current state
    cmsConfig: CorabaseCMSConfig | null;
    studioConfig: CorabaseStudioConfig | null;
    authConfig: CorabaseAuthViewConfig | null;

    // Registration functions
    registerAdmin: (config: CorabaseCMSConfig) => void;
    unregisterAdmin: () => void;

    registerStudio: (config: CorabaseStudioConfig) => void;
    unregisterStudio: () => void;

    registerAuth: (config: CorabaseAuthViewConfig) => void;
    unregisterAuth: () => void;
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseCMSConfig` in 0.39. */
export type { CorabaseCMSConfig as RebaseCMSConfig };
/** @deprecated Renamed to `CorabaseStudioConfig` in 0.39. */
export type { CorabaseStudioConfig as RebaseStudioConfig };
/** @deprecated Renamed to `CorabaseAuthViewConfig` in 0.39. */
export type { CorabaseAuthViewConfig as RebaseAuthViewConfig };
/** @deprecated Renamed to `CorabaseRegistryController` in 0.39. */
export type { CorabaseRegistryController as RebaseRegistryController };
