import React, { createContext, useCallback, useContext, useMemo, useRef, useState } from "react";
import type { TablePatch } from "@corabase/types";
import type {
    SidePanelController,
    UrlController,
    NavigationStateController,
    BreadcrumbEntry,
    BreadcrumbsController,
    CollectionRegistryController
} from "@corabase/cms-types";

export type { BreadcrumbEntry, BreadcrumbsController };

// ─── Breadcrumbs ──────────────────────────────────────────────────


// ─── Bridge interface ───────────────────────────────────────────────

/**
 * StudioBridge provides optional admin capabilities to Studio components.
 * When the admin is present, a bridge provider injects real implementations.
 * When the admin is absent, noop defaults ensure Studio works standalone.
 */
/**
 * Editing a collection's source through the admin's plan/apply flow.
 *
 * Studio has its own writers — the RLS editor saves a policy, the collection
 * editor saves a property — and until this existed they did not go to the same
 * place. Saving a policy on a mapped table POSTed the rules straight to
 * `/schema-editor/collection/save`: no plan, no dialog, no record of what SQL
 * the change would produce, while the identical edit made two tabs away in the
 * collection editor showed all three.
 *
 * `available` is false when there is no collection editor above this Studio —
 * the hosted console against somebody else's container, or a panel that never
 * enabled it — and the caller falls back to whatever it did before.
 */
export interface StudioSchemaEditing {
    available: boolean;
    /**
     * Send table edits (`TablePatch` operations, e.g. one `replaceRule`)
     * through plan → confirm → apply: the same dialog `useLiveSchemaEditing`
     * shows the collection editor, or the source-only editor when live
     * editing is off.
     *
     * Resolves once the change has been applied, or written source-only if
     * that is what was chosen. Rejects with `SchemaChangeCancelled` when the
     * dialog was closed — which is not an error to report, it is an answer.
     */
    applyTablePatches: (table: string, patches: TablePatch[]) => Promise<void>;
}

export interface StudioBridge {
    /**
     * The CMS's collections, for what only a CMS can do: open a row Studio
     * found (a SQL or script result) in the CMS's record editor. Not a schema
     * source — Studio renders every schema-aware view from the tables the
     * server serves (`useTableDescriptors`), with or without a CMS.
     */
    collectionRegistry: CollectionRegistryController;
    schemaEditing: StudioSchemaEditing;
    sidePanelController: SidePanelController;
    urlController: UrlController;
    navigationState: NavigationStateController;
    breadcrumbs: BreadcrumbsController;
    capabilities: StudioCapabilities;
}

/**
 * What the *host* of these tools can do, as opposed to what the backend can.
 *
 * Studio is mounted in two very different places. In a project's own admin
 * panel it runs next to the collection source files and can edit them through
 * the schema-editor routes. In the hosted console it runs against somebody
 * else's deployed container: there is no source to edit — the container is
 * rebuilt from the customer's repository on every deploy — and the routes that
 * would edit it are not mounted at all, because the framework switches the
 * schema editor off under `NODE_ENV=production`.
 *
 * Tools that would otherwise offer a write into the codebase read this to
 * decide whether that write is even meaningful.
 */
export interface StudioCapabilities {
    /**
     * Whether the host has the project's collection source at hand and can
     * write to it.
     *
     * Defaults to `true`, which is what an admin panel running beside its own
     * `collectionsDir` has always assumed.
     */
    codebase: boolean;
    /**
     * Set when every request the tools make runs as one fixed service
     * identity, whoever is looking at them.
     *
     * The hosted console is the case: it reaches a project through a proxy
     * that swaps the console's session for the project's service key, and
     * the tools hold no user session of their own. There, a request cannot
     * be sent without a credential (the proxy refuses it), cannot be run as
     * another user (the server refuses impersonation from a service key),
     * and there is no signed-in account to own personal keys. Tools read
     * this to stop offering those, and to say what a request runs as.
     *
     * Unset — an admin panel beside its own backend — requests run as the
     * signed-in user, who may send one with no credential or as another user.
     */
    requestIdentity?: StudioServiceIdentity;
}

/**
 * A fixed identity every Studio request runs as — see
 * {@link StudioCapabilities.requestIdentity}.
 */
export interface StudioServiceIdentity {
    /** Requests carry the project's service key. */
    kind: "service-key";
    /**
     * The project's public API origin, such as `https://my-app.example.com`.
     *
     * The tools' requests go to whatever `apiUrl` the client was built with,
     * which behind a proxy is the proxy's address. A URL or snippet shown to
     * be copied names this origin instead, so it works outside the host.
     * Unset, the URLs shown are the ones requested.
     */
    publicApiOrigin?: string;
}

/**
 * `url` with its origin swapped for the host's public API origin, when
 * {@link StudioCapabilities.requestIdentity} names one; otherwise `url` as is.
 *
 * For display only — the request itself still goes to `url`. `apiUrl` is the
 * base `url` was built from: only a `url` under it is rewritten.
 */
export function toPublicApiUrl(url: string, apiUrl: string, capabilities: StudioCapabilities): string {
    const origin = capabilities.requestIdentity?.publicApiOrigin;
    if (!origin) return url;
    const base = apiUrl.replace(/\/+$/, "");
    if (!url.startsWith(base)) return url;
    return origin.replace(/\/+$/, "") + url.slice(base.length);
}

// ─── Noop defaults ──────────────────────────────────────────────────

const NOOP_COLLECTION_REGISTRY: CollectionRegistryController = {
    getCollection: () => undefined,
    getRawCollection: () => undefined,
    resolveDataPath: (path) => path,
    resolveCollectionPath: (path) => path,
    getParentReferencesFromPath: () => [],
    getParentCollectionSlugs: () => [],
    getParentEntityIds: () => [],
    convertIdsToPaths: () => [],
    initialised: false
};

const NOOP_SCHEMA_EDITING: StudioSchemaEditing = {
    available: false,
    applyTablePatches: async () => {
        throw new Error("No collection editor is mounted — check `available` before calling this.");
    }
};

const NOOP_SIDE_PANEL: SidePanelController = {
    open: () => {},
    replace: () => {},
    close: () => {}
};

const NOOP_URL_CONTROLLER: UrlController = {
    basePath: "/",
    baseCollectionPath: "/c",
    urlPathToDataPath: () => "",
    homeUrl: "/",
    isUrlCollectionPath: () => false,
    buildUrlCollectionPath: () => "",
    buildAppUrlPath: () => "",
    resolveDatabasePathsFrom: () => "",
    navigate: () => {}
};

const NOOP_NAVIGATION_STATE: NavigationStateController = {
    loading: false,
    refreshNavigation: () => {}
};

const NOOP_BREADCRUMBS: BreadcrumbsController = {
    breadcrumbs: [],
    set: () => {}
};

const DEFAULT_CAPABILITIES: StudioCapabilities = {
    codebase: true
};

const NOOP_BRIDGE: StudioBridge = {
    collectionRegistry: NOOP_COLLECTION_REGISTRY,
    schemaEditing: NOOP_SCHEMA_EDITING,
    sidePanelController: NOOP_SIDE_PANEL,
    urlController: NOOP_URL_CONTROLLER,
    navigationState: NOOP_NAVIGATION_STATE,
    breadcrumbs: NOOP_BREADCRUMBS,
    capabilities: DEFAULT_CAPABILITIES
};

// ─── Context & Provider ─────────────────────────────────────────────

export const StudioBridgeContext = createContext<StudioBridge>(NOOP_BRIDGE);

/**
 * Provider that injects admin capabilities into Studio.
 * Accepts partial overrides — any field not provided falls back to noop.
 *
 * Usage (in app wiring, when the admin is present):
 * ```tsx
 * <StudioBridgeProvider value={{
 *     collectionRegistry: useCollectionRegistryController(),
 *     sidePanelController: useSidePanel(),
 *     urlController: useUrlController(),
 *     navigationState: useNavigationStateController(),
 *     breadcrumbs: useBreadcrumbsController(),
 * }}>
 *     <CorabaseStudio ... />
 * </StudioBridgeProvider>
 * ```
 */
export function StudioBridgeProvider({
    value,
    children
}: {
    value: Partial<StudioBridge>;
    children: React.ReactNode;
}) {
    // Keyed on the slices rather than on `value`: callers write the object
    // inline (`value={{ collectionRegistry }}`), so a `[value]` dependency
    // rebuilt the context on every render of the host and re-rendered every
    // Studio consumer with it.
    const merged = React.useMemo(
        () => ({ ...NOOP_BRIDGE,
...value }),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [
            value.collectionRegistry,
            value.schemaEditing,
            value.sidePanelController,
            value.urlController,
            value.navigationState,
            value.breadcrumbs,
            value.capabilities
        ]
    );
    return (
        <StudioBridgeContext.Provider value={merged}>
            {children}
        </StudioBridgeContext.Provider>
    );
}

// ─── Convenience hooks ──────────────────────────────────────────────

/**
 * Source editing through the admin's plan/apply dialog. `available` is false
 * when no collection editor is mounted.
 */
export function useStudioSchemaEditing(): StudioSchemaEditing {
    return useContext(StudioBridgeContext).schemaEditing;
}

/**
 * The CMS's collection registry, to open a row in the CMS's editor — a noop
 * (it resolves nothing) when no CMS is present. For the schema, read
 * `useTableDescriptors`.
 */
export function useStudioCollectionRegistry(): CollectionRegistryController {
    return useContext(StudioBridgeContext).collectionRegistry;
}

/** Side panel controller — returns noop if the admin is not present. */
export function useStudioSidePanelController(): SidePanelController {
    return useContext(StudioBridgeContext).sidePanelController;
}

/** URL controller — returns noop if the admin is not present. */
export function useStudioUrlController(): UrlController {
    return useContext(StudioBridgeContext).urlController;
}

/** Navigation state — returns noop if the admin is not present. */
export function useStudioNavigationState(): NavigationStateController {
    return useContext(StudioBridgeContext).navigationState;
}

/** Breadcrumbs controller — returns noop if the admin is not present. */
export function useStudioBreadcrumbs(): BreadcrumbsController {
    return useContext(StudioBridgeContext).breadcrumbs;
}

/** What the host can do — see {@link StudioCapabilities}. */
export function useStudioCapabilities(): StudioCapabilities {
    return useContext(StudioBridgeContext).capabilities;
}

// ─── Self-Assembling Bridge Registry ────────────────────────────────

/**
 * Registry that controllers use to self-register their implementations
 * into the Studio bridge. Each controller calls `register(key, value)`
 * on mount and `unregister(key)` on unmount.
 */
export interface StudioBridgeRegistry {
    register: <K extends keyof StudioBridge>(key: K, value: StudioBridge[K]) => void;
    unregister: (key: keyof StudioBridge) => void;
}

export const StudioBridgeRegistryContext = createContext<StudioBridgeRegistry | null>(null);

/**
 * Provider that creates a self-assembling bridge.
 *
 * Mount this above the controller providers. Each controller calls
 * `useBridgeRegistration(key, value)` to inject its implementation.
 * The bridge context value is automatically kept in sync.
 *
 * ```tsx
 * <StudioBridgeRegistryProvider>
 *     <CollectionRegistryProvider>   // auto-registers
 *     <SidePanelProvider>           // auto-registers
 *     <UrlProvider>                  // auto-registers
 *         <CorabaseStudio />           // consumes bridge
 *     </UrlProvider>
 *     </SidePanelProvider>
 *     </CollectionRegistryProvider>
 * </StudioBridgeRegistryProvider>
 * ```
 */
export function StudioBridgeRegistryProvider({ children }: { children: React.ReactNode }) {
    const [version, setVersion] = useState(0);
    const slicesRef = useRef<Partial<StudioBridge>>({});

    const register = useCallback(<K extends keyof StudioBridge>(key: K, value: StudioBridge[K]) => {
        slicesRef.current[key] = value;
        setVersion(v => v + 1);
    }, []);

    const unregister = useCallback((key: keyof StudioBridge) => {
        delete slicesRef.current[key];
        setVersion(v => v + 1);
    }, []);

    const registry = useMemo<StudioBridgeRegistry>(() => ({ register,
unregister }), [register, unregister]);

    const bridgeValue = useMemo<StudioBridge>(() => ({
        ...NOOP_BRIDGE,
        ...slicesRef.current
    }), [version]);

    return (
        <StudioBridgeRegistryContext.Provider value={registry}>
            <StudioBridgeContext.Provider value={bridgeValue}>
                {children}
            </StudioBridgeContext.Provider>
        </StudioBridgeRegistryContext.Provider>
    );
}
