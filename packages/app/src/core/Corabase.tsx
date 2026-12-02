"use client";
import type { CorabaseProps } from "./CorabaseProps";
import type { CustomizationController, CorabasePlugin, AnySlotContribution } from "@corabase/cms-types";
import type { ComponentOverrideMap } from "@corabase/cms-types";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { buildThemeStyleSheet, CenteredView, deriveCorabaseTheme, TooltipProvider, Typography } from "@corabase/ui";
import { AccessSimulation, User, DataDriver, DataSourceDefinition, DEFAULT_DATA_SOURCE_KEY, StorageSource, StorageSourceDefinition, DEFAULT_STORAGE_SOURCE_KEY } from "@corabase/types";
import { CorabaseContext, UNRENDERED_SLOTS, CollectionRegistryController, CollectionRegistry, collectionEntityDataOptions, buildCorabaseData, wrapAsEntityData, CorabaseData } from "@corabase/cms-types";
import { PluginProviderStack } from "./PluginProviderStack";
import { PluginLifecycleManager } from "./PluginLifecycleManager";
import { warnDeprecatedPluginKeys } from "./deprecated_plugin_keys";
import { AuthControllerContext, CollectionResolverRegistrationContext, CollectionResolver, CollectionResolverRegistration, DataPathResolver } from "../contexts";
import { useCustomizationController, useCorabaseContext, useAuthSubscription } from "../hooks";
import { ApiConfigProvider, useApiConfig } from "../hooks/ApiConfigContext";
import { ErrorView } from "../components";
import { StorageSourceContext } from "../contexts/StorageSourceContext";
import { UserConfigurationPersistenceContext } from "../contexts/UserConfigurationPersistenceContext";
import { CorabaseDataContext } from "../contexts/CorabaseDataContext";
import { SdkDataLayerContext, useBuildSdkDataLayer } from "../hooks/data/sdkData";
import { createDataChanges, DataChangesContext, withDataChanges } from "../hooks/data/dataChanges";
import { RlsSimulationContext, type RlsSimulationController, type RlsSimulationLabel } from "../contexts/RlsSimulationContext";
import { DataSourcesContext, DataSourcesContextValue } from "../contexts/DataSourcesContext";
import { StorageSourcesContext, StorageSourcesContextValue } from "../contexts/StorageSourcesContext";
import { DatabaseAdminContext } from "../contexts/DatabaseAdminContext";
import { ModeControllerProvider, AdminModeControllerProvider, SnackbarProvider } from "../contexts";
import { CorabaseI18nProvider } from "../i18n/CorabaseI18nProvider";
import { CorabaseRegistryProvider } from "../hooks/useCorabaseRegistry";
import { SchemaDriftProvider } from "../components/SchemaDriftBanner";
import { GlobalComponentOverrideProvider } from "../contexts/ComponentOverrideContext";
import { useBuildModeController } from "../hooks/useBuildModeController";
import type { ModeController } from "../hooks/useModeController";
import type { AuthController } from "@corabase/cms-types";
import { useCorabaseEmbedHost } from "./embed_host";
import { useBuildAdminModeController } from "../hooks/useBuildAdminModeController";
import { useBuildLocalConfigurationPersistence } from "../hooks/useBuildLocalConfigurationPersistence";
import { CorabaseClientInstanceContext } from "../contexts/CorabaseClientInstanceContext";
import { DialogsProvider } from "../contexts/DialogsProvider";
import { CustomizationControllerContext } from "../contexts/CustomizationControllerContext";
import { AnalyticsContext } from "../contexts/AnalyticsContext";

import { EffectiveRoleControllerContext } from "../contexts/EffectiveRoleController";
import { useEffectiveRoleState } from "./effective_role_state";

/**
 * If you are using independent components of the admin
 * you need to wrap them with this main component, so the internal hooks work.
 *
 * This is the main component of Corabase. It acts as the provider of all the
 * internal contexts and hooks.
 *
 * You only need to use this component if you are building a custom app.
 *
 * @group Core
 */
/**
 * Does this socket carry the admin surface?
 *
 * `CorabaseWebSocket` declares none of `DatabaseAdmin`'s methods — the SQL console
 * is served over the same socket only when the backend enables it — so the
 * question is genuinely a runtime one. It used to be asked as
 * `typeof ws.executeSql === "function"`, after a double cast of `ws` through `unknown`,
 * and then answered a second time, one line down, by asserting the whole socket
 * to `DatabaseAdmin`: a check and a claim, with nothing connecting them. A
 * predicate makes the check *be* the narrowing, so the five method reads below
 * are checked against the interface they came from.
 */
function canExecuteSql(ws: object): ws is import("@corabase/types").DatabaseAdmin {
    return typeof (ws as { executeSql?: unknown }).executeSql === "function";
}

/**
 * The `slots` default. A `[]` in the parameter list was a new array on every
 * render, which rebuilt the customization controller — and with it
 * `useCorabaseContext()` for every consumer — each time `<Corabase>` rendered.
 */
const EMPTY_SLOTS: AnySlotContribution[] = [];

export function Corabase<USER extends User, DB = unknown>(props: CorabaseProps<USER, DB>) {

    // Inside an embedding (an MCP App view), the host's data, auth and
    // storage stand in for the app's own client: see `embed_host.ts`.
    const embed = useCorabaseEmbedHost();
    const modeOfEmbed = embed?.mode;
    const embeddedMode = useMemo<ModeController | undefined>(
        () => modeOfEmbed ? { mode: modeOfEmbed, setMode: () => undefined } : undefined,
        [modeOfEmbed]);

    const {
        children,
        entityLinkBuilder,
        userConfigPersistence,
        dateTimeFormat,
        locale,
        client,
        authController: authControllerProp,
        storageSource: storageSourceProp,
        dataSources: dataSourcesProp,
        storageSources: storageSourcesProp,

        databaseAdmin,
        plugins: pluginsProp,
        slots: directSlots = EMPTY_SLOTS,
        onAnalyticsEvent,
        propertyConfigs,
        entityViews,
        collectionViews,
        entityActions,

        effectiveRoleController,
        simulateAccess = false,
        modeController: modeControllerProp,
        theme: themeConfig,
        apiUrl,
        translations,
        components: componentsProp
    } = embed ? {
        ...props,
        client: undefined,
        // The embedding signs in for the app: the person it holds the
        // connection for is the user the app runs as.
        authController: embed.authController as AuthController<USER>,
        storageSource: embed.storageSource,
        storageSources: undefined,
        dataSources: [{ key: DEFAULT_DATA_SOURCE_KEY, engine: "postgres", driver: embed.dataDriver }],
        modeController: embeddedMode
    } : props;

    const plugins = pluginsProp;

    // Validate plugin key uniqueness
    if (plugins) {
        const keys = plugins.map((p) => p.key);
        if (new Set(keys).size !== keys.length) {
            console.error("Duplicate plugin keys detected:", keys.filter((k, i) => keys.indexOf(k) !== i));
        }
    }

    // A plugin key nothing calls is a plugin doing nothing, silently.
    useEffect(() => {
        if (plugins) warnDeprecatedPluginKeys(plugins);
    }, [plugins]);

    // Per-user table preferences — a resized column, a reordered one, the view
    // mode a collection was left in — are local by nature, so the panel keeps
    // its own localStorage-backed store unless the host app supplies one.
    // Without a default here the context was `undefined` for every app that
    // did not pass `userConfigPersistence` (which is every app the CLI
    // scaffolds), and each of those preferences was written nowhere and lost
    // on the next render.
    const localUserConfigPersistence = useBuildLocalConfigurationPersistence();
    const resolvedUserConfigPersistence = userConfigPersistence ?? localUserConfigPersistence;

    // Merge direct slots with plugin slots.
    const resolvedSlots: AnySlotContribution[] = useMemo(() => [
        ...directSlots,
        ...((plugins ?? []).flatMap((p) => p.slots ?? []))
    ], [directSlots, plugins]);

    // A declared slot that is rendered nowhere has a props interface and a row
    // in the public slot reference, so registering for one looks exactly like
    // registering for one that works — and then nothing happens, with no way to
    // tell whether the fault is the plugin's. `UNRENDERED_SLOTS` is empty today
    // and `slot-render-sites.test.ts` keeps it honest in both directions, so
    // this loop warns about nothing until a slot is declared ahead of its
    // render site again.
    useEffect(() => {
        const dead = new Set<string>(UNRENDERED_SLOTS);
        const registered = new Set(resolvedSlots.map(s => s.slot).filter(slot => dead.has(slot)));
        for (const slot of registered) {
            console.warn(
                `[Corabase] A component is registered for the "${slot}" slot, which this ` +
                "build declares but renders nowhere — nothing will appear. This is a gap " +
                "in Corabase, not in your plugin."
            );
        }
    }, [resolvedSlots]);


    // Auth fallback logic
    const clientAuthController = useAuthSubscription(authControllerProp ? undefined : client?.auth);
    const authController = authControllerProp ?? clientAuthController;

    const normalizedDataSources = useMemo(() => {
        return dataSourcesProp ?? [];
    }, [dataSourcesProp]);

    // Rows arrive as columns only; their address is derived from the
    // collection's primary keys. A direct driver is handed the path a
    // collection declares for its store rather than its slug. The collections
    // live below us (in CorabaseCMS), so they register both resolvers here and we
    // read them lazily, per call. Headless apps register nothing and are
    // unaffected.
    //
    // More than one layer may own collections — the CMS navigation and any
    // standalone `CollectionsProvider` — each registered under its own owner.
    const resolversRef = useRef(new Map<string, { resolveCollection?: CollectionResolver, resolveDataPath?: DataPathResolver }>());
    const registerCollectionResolver = React.useCallback<CollectionResolverRegistration>((resolver, resolveDataPath, owner = "default") => {
        if (!resolver && !resolveDataPath) {
            resolversRef.current.delete(owner);
            return;
        }
        resolversRef.current.set(owner, { resolveCollection: resolver, resolveDataPath });
    }, []);
    const collectionResolvers = useMemo(() => ({
        resolveCollection: (slug: string) => {
            for (const { resolveCollection } of resolversRef.current.values()) {
                const collection = resolveCollection?.(slug);
                if (collection) return collection;
            }
            return undefined;
        },
        // The owner that knows the collection decides where it is stored; with
        // none that does, the first that answers (a registry hands an unknown
        // path back unchanged).
        resolveDataPath: (path: string) => {
            const registrations = [...resolversRef.current.values()];
            const owning = registrations.find(({ resolveCollection }) => resolveCollection?.(path) !== undefined);
            if (owning?.resolveDataPath) return owning.resolveDataPath(path);
            for (const { resolveDataPath } of registrations) {
                const dataPath = resolveDataPath?.(path);
                if (dataPath !== undefined) return dataPath;
            }
            return undefined;
        }
    }), []);
    // The data layer's hooks, built from those resolvers: rows addressed by
    // their collection's key and converted to its view model (`@corabase/cms-types`).
    const entityDataOptions = useMemo(
        () => collectionEntityDataOptions(collectionResolvers.resolveCollection, { resolveDataPath: collectionResolvers.resolveDataPath }),
        [collectionResolvers]
    );

    // What says a collection changed, to every view of it below: both data
    // layers emit on each write that succeeds, and so does a driver that
    // learns of changes made elsewhere. One per `<Corabase>`, so two on one
    // page do not refresh each other.
    const [dataChanges] = useState(() => createDataChanges(entityDataOptions.resolveDataPath));

    // Build the data-source context: the declared registry plus a CorabaseData
    // per direct/custom source (those carrying a client-side driver). Server-
    // mediated sources have no entry — they ride the default client.
    //
    // Shallow-compared against the previous build (key/engine/transport +
    // driver instances) so inline `dataSources` literals don't rebuild
    // CorabaseData instances every render and thrash data-fetch effects that
    // key off the data identity.
    const dataSourcesRef = useRef<{
        sig: { key: string; engine: string; transport?: string; driver?: DataDriver }[];
        value: DataSourcesContextValue;
    } | null>(null);
    const dataSourcesValue = useMemo<DataSourcesContextValue>(() => {
        const sig = normalizedDataSources.map((d) => ({ key: d.key, engine: d.engine, transport: d.transport, driver: d.driver }));
        const prev = dataSourcesRef.current;
        if (prev
            && prev.sig.length === sig.length
            && sig.every((s, i) => prev.sig[i].key === s.key
                && prev.sig[i].engine === s.engine
                && prev.sig[i].transport === s.transport
                && prev.sig[i].driver === s.driver)) {
            return prev.value;
        }
        const registry: Record<string, DataSourceDefinition> = {};
        const sources: Record<string, CorabaseData> = {};
        for (const ds of normalizedDataSources) {
            const { driver, ...definition } = ds;
            // Materialize the inferred transport so downstream consumers
            // (routing, editor capabilities) always see a concrete value.
            registry[ds.key] = {
                ...definition,
                transport: ds.transport ?? (driver ? "direct" : "server")
            };
            if (driver) sources[ds.key] = withDataChanges(buildCorabaseData(driver, entityDataOptions), dataChanges);
        }
        const value: DataSourcesContextValue = { registry, sources };
        dataSourcesRef.current = { sig, value };
        return value;
    }, [normalizedDataSources, entityDataOptions, dataChanges]);

    // A driver that hears of changes it did not make says so here, and the
    // views of those collections that cannot subscribe read them again.
    // Compared by instance, as `dataSourcesValue` is: inline `dataSources`
    // must not subscribe again on every render.
    const driversRef = useRef<DataDriver[]>([]);
    const drivers = useMemo(() => {
        const next = [...new Set(normalizedDataSources.flatMap((d) => d.driver ? [d.driver] : []))];
        const previous = driversRef.current;
        if (previous.length === next.length && previous.every((driver, i) => driver === next[i])) return previous;
        driversRef.current = next;
        return next;
    }, [normalizedDataSources]);
    useEffect(() => {
        const stops = drivers.flatMap((driver) => driver.subscribeToExternalChanges
            ? [driver.subscribeToExternalChanges((path) => dataChanges.emit(path))]
            : []);
        return () => stops.forEach((stop) => stop());
    }, [drivers, dataChanges]);

    // The RLS simulator. While a simulation is set the default data source is
    // a client derived with `client.simulate()`: the same server and token,
    // the simulation headers on every request, no socket and no offline
    // cache. The data identity changes with it, so every data view refetches
    // as the simulated identity. Dropped when the signed-in account changes.
    const [simulationState, setSimulationState] = useState<{
        simulation: AccessSimulation;
        label: RlsSimulationLabel | null;
        uid: string | undefined;
    } | null>(null);
    const signedInUid = authController.user?.uid;
    const activeSimulation = simulationState && simulationState.uid === signedInUid ? simulationState : null;
    // Opt-in (`simulateAccess`): without it no control is offered and no
    // data view rides a simulated client, wherever a control is placed.
    const simulationAvailable = simulateAccess && Boolean(client?.simulate) && !dataSourcesValue.sources[DEFAULT_DATA_SOURCE_KEY];
    const simulatedClient = useMemo(
        () => (activeSimulation && simulationAvailable && client?.simulate ? client.simulate(activeSimulation.simulation) : undefined),
        [activeSimulation, simulationAvailable, client]
    );
    // Every view below remounts when the simulated identity changes. A data
    // view keeps the rows it last loaded when a read fails, so switching in
    // place would leave the administrator's rows on screen under an identity
    // that cannot read them — the one thing a simulator must never show.
    const simulationResetKey = activeSimulation ? JSON.stringify(activeSimulation.simulation) : "self";
    const rlsSimulationController = useMemo<RlsSimulationController>(() => ({
        available: simulationAvailable,
        simulation: activeSimulation?.simulation ?? null,
        label: activeSimulation?.label ?? null,
        setSimulation: (simulation, label) => setSimulationState(simulation
            ? { simulation, label: label ?? null, uid: signedInUid }
            : null)
    }), [simulationAvailable, activeSimulation, signedInUid]);

    // Default data source — serves every collection not routed to a
    // registered direct/custom source. Resolution:
    //   1. A "(default)"-keyed data source with a driver.
    //   2. `client.data`.
    //   3. The sole registered source, when it is the only candidate.
    const resolvedData = useMemo(() => {
        const registeredDefault = dataSourcesValue.sources[DEFAULT_DATA_SOURCE_KEY];
        if (registeredDefault) return registeredDefault;
        // admin boundary: the SDK client returns flat rows; wrap them into the
        // Entity view-model the admin (`useData()`) renders.
        if (simulatedClient) return withDataChanges(wrapAsEntityData(simulatedClient.data, entityDataOptions), dataChanges);
        if (client?.data) return withDataChanges(wrapAsEntityData(client.data, entityDataOptions), dataChanges);
        const built = Object.values(dataSourcesValue.sources);
        if (built.length === 1) return built[0];
        if (built.length > 1) {
            throw new Error(
                "[Corabase] Several data sources are registered but none is the default. " +
                "Pass a `client`, or key one `dataSources` entry \"(default)\"."
            );
        }
        throw new Error("Corabase requires either `client` or a `dataSources` entry with a driver to be provided");
    }, [client, simulatedClient, dataSourcesValue, entityDataOptions, dataChanges]);

    // The flat rows the row hooks (`useRows`, …) read: the same default
    // source, without the admin's view model — or the driver an embedding
    // gives the row hooks alone.
    const sdkDataLayer = useBuildSdkDataLayer({
        client: simulatedClient ?? client,
        dataSources: normalizedDataSources,
        rowHooksDriver: embed?.rowHooksDriver,
        resolveDataPath: collectionResolvers.resolveDataPath,
        resolveCollection: collectionResolvers.resolveCollection,
        changes: dataChanges
    });

    // Storage fallback logic
    const resolvedStorage = storageSourceProp ?? client?.storage;

    // ── Storage sources (mirrors the dataSources pattern) ────────────
    // Storage-source definitions discovered from the backend via
    // `GET /api/storage/sources`. The backend is the single source of truth;
    // server-transport sources are auto-wired on the client, `direct` sources
    // are completed by the `storageSources` prop (which holds live instances).
    const [remoteStorageSources, setRemoteStorageSources] = useState<StorageSourceDefinition[]>([]);
    // Who is signed in, not the user object: a token refresh or a profile edit
    // hands over a new object for the same person, and the listing does not
    // depend on anything but being allowed to ask.
    const authUid = authController.user?.uid;
    const loginSkipped = authController.loginSkipped;
    // Not asked when `GET /auth/config` says the backend has no storage: the
    // answer is already known, and asking would cost a request on every page
    // load. While that config is still in flight (`null`), wait for it.
    const storageEnabled = authController.storageEnabled;
    useEffect(() => {
        if (!client?.fetchStorageSources) return;
        if (storageEnabled === false || storageEnabled === null) return;
        let cancelled = false;
        client.fetchStorageSources()
            .then((defs) => { if (!cancelled) setRemoteStorageSources(defs); })
            .catch((e) => {
                // A 401 before auth is expected; the effect re-runs once the
                // user logs in (authUid/loginSkipped change) and retries.
                //
                // Guarded on `cancelled` like the success path: once this
                // provider is gone (or the effect re-ran) the outcome of the
                // request describes nothing that still exists, and the request
                // outlives the provider by however long the network takes to
                // give up — so an unguarded write here lands at an arbitrary
                // later moment. In a test worker that moment is after the file
                // finished, which closes the run's console channel mid-write
                // and fails an otherwise green suite.
                if (!cancelled) console.debug("[Corabase] Could not load storage sources", e);
            });
        return () => { cancelled = true; };
    }, [client, authUid, loginSkipped, storageEnabled]);

    // Normalize the prop + discovered definitions into a registry + sources map.
    const storageSourcesRef = useRef<{
        propList: { key: string; source?: StorageSource; transport?: string }[];
        remote: StorageSourceDefinition[];
        resolvedStorage?: StorageSource;
        client?: typeof client;
        value: StorageSourcesContextValue;
    } | null>(null);
    const storageSourcesValue = useMemo<StorageSourcesContextValue>(() => {
        const list = storageSourcesProp ?? [];
        const prev = storageSourcesRef.current;
        // Stable identity unless an input actually changed (the prop may be a
        // fresh array literal on every render; sources are compared by identity).
        if (prev
            && prev.remote === remoteStorageSources
            && prev.resolvedStorage === resolvedStorage
            && prev.client === client
            && prev.propList.length === list.length
            && list.every((s, i) => prev.propList[i].key === s.key
                && prev.propList[i].source === s.source
                && prev.propList[i].transport === s.transport)) {
            return prev.value;
        }
        const registry: Record<string, StorageSourceDefinition> = {};
        const sources: Record<string, StorageSource> = {};

        // 1. Definitions discovered from the backend (labels, engine, transport).
        for (const def of remoteStorageSources) {
            registry[def.key] = def;
        }

        // 2. Server-backed named sources wired on the client registry: the
        //    default, `createCorabaseClient({ storageSources })`, and any
        //    server-transport sources auto-registered by `fetchStorageSources`.
        if (client?.storageRegistry) {
            for (const key of client.storageRegistry.list()) {
                const source = client.storageRegistry.get(key);
                if (source) sources[key] = source;
            }
        }

        // 3. App-provided definitions: `direct` live sources and overrides.
        for (const ss of list) {
            const { source, ...definition } = ss;
            registry[ss.key] = definition;
            if (source) {
                // `direct` transport: app-provided live source (e.g. Firebase).
                sources[ss.key] = source;
            } else if (!sources[ss.key]
                && ss.transport === "server"
                && ss.key !== DEFAULT_STORAGE_SOURCE_KEY
                && client?.createStorageSource) {
                // `server` transport declared only on the prop: build a
                // backend-routed source so requests carry `?storageId=key`.
                sources[ss.key] = client.createStorageSource(ss.key);
            }
        }
        // 4. Default/server storage from the client.
        if (resolvedStorage && !sources[DEFAULT_STORAGE_SOURCE_KEY]) {
            sources[DEFAULT_STORAGE_SOURCE_KEY] = resolvedStorage;
        }
        // A key no source above answers — `/storage/sources` has not loaded,
        // or failed — is still routed to the server under its own name, never
        // to the default source. One instance per key.
        const buildSource = client?.createStorageSource;
        const built = new Map<string, StorageSource>();
        const createSource = buildSource
            ? (key: string): StorageSource => {
                const existing = built.get(key);
                if (existing) return existing;
                const source = buildSource(key);
                built.set(key, source);
                return source;
            }
            : undefined;
        const value: StorageSourcesContextValue = { registry, sources, createSource };
        storageSourcesRef.current = {
            propList: list.map((s) => ({ key: s.key, source: s.source, transport: s.transport })),
            remote: remoteStorageSources,
            resolvedStorage,
            client,
            value
        };
        return value;
    }, [storageSourcesProp, remoteStorageSources, resolvedStorage, client]);

    // Database admin — use explicit prop, or derive from client.ws / driver when available.
    const resolvedDatabaseAdmin = useMemo(() => {
        if (databaseAdmin) return databaseAdmin;

        // 1. The default source's DataDriver exposes `.admin` capability object
        const defaultDriver = normalizedDataSources.find((d) => d.key === DEFAULT_DATA_SOURCE_KEY && d.driver)?.driver
            ?? (!client && normalizedDataSources.length === 1 ? normalizedDataSources[0].driver : undefined);
        if (defaultDriver?.admin) {
            return defaultDriver.admin;
        }

        // 2. Auto-derive from the client's WebSocket connection (Corabase backend)
        const ws = client?.ws;
        if (ws && canExecuteSql(ws)) {
            const wsAdmin = ws;
            return {
                executeSql: wsAdmin.executeSql!.bind(wsAdmin),
                runSqlScript: wsAdmin.runSqlScript?.bind(wsAdmin),
                fetchAvailableDatabases: wsAdmin.fetchAvailableDatabases?.bind(wsAdmin),
                fetchAvailableRoles: wsAdmin.fetchAvailableRoles?.bind(wsAdmin),
                fetchApplicationRoles: wsAdmin.fetchApplicationRoles?.bind(wsAdmin),
                fetchCurrentDatabase: wsAdmin.fetchCurrentDatabase?.bind(wsAdmin),
                fetchUnmappedTables: wsAdmin.fetchUnmappedTables?.bind(wsAdmin),
                fetchTableMetadata: wsAdmin.fetchTableMetadata?.bind(wsAdmin),
                // Branch admin capabilities
                ...(typeof wsAdmin.createBranch === "function" ? {
                    createBranch: wsAdmin.createBranch.bind(wsAdmin),
                    deleteBranch: wsAdmin.deleteBranch!.bind(wsAdmin),
                    listBranches: wsAdmin.listBranches!.bind(wsAdmin)
                } : {})
            };
        }

        return undefined;
    }, [databaseAdmin, client, normalizedDataSources]);

    if (!resolvedStorage && typeof console !== "undefined") {
        console.warn(
            "[Corabase] No storageSource provided. File upload features will not work. " +
            "Provide storageSource via props or through a CorabaseClient."
        );
    }

    const pluginsLoading = plugins?.some((p) => p.loading) ?? false;

    const loading = authController.initialLoading || pluginsLoading;

    const customizationController: CustomizationController = useMemo(() => ({
        dateTimeFormat,
        locale,
        entityLinkBuilder,
        plugins,
        resolvedSlots,
        entityViews: entityViews ?? [],
        collectionViews: collectionViews ?? [],
        entityActions: entityActions ?? [],
        propertyConfigs: propertyConfigs ?? {},
        components: componentsProp
    }), [dateTimeFormat, locale, entityLinkBuilder, plugins, resolvedSlots, entityViews, collectionViews, entityActions, propertyConfigs, componentsProp]);

    // Keyed on the handler: an inline one — gated on consent, say — closes over
    // that render's state, and the first one frozen kept its consent forever.
    const analyticsController = useMemo(() => ({
        onAnalyticsEvent
    }), [onAnalyticsEvent]);

    const fallbackEffectiveRoleController = useEffectiveRoleState();
    const activeEffectiveRoleController = effectiveRoleController ?? fallbackEffectiveRoleController;

    // Built either way (a hook cannot be skipped), but switched off — no class
    // on <html>, no media query, no storage — when the host owns the theme.
    const ownModeController = useBuildModeController({ enabled: !modeControllerProp });
    const modeController = modeControllerProp ?? ownModeController;
    const adminModeController = useBuildAdminModeController();

    // Theme hooks run before the auth-error early return: a hook below a
    // conditional return changes the hook order when authError flips.
    const themeCss = useMemo(() => {
        if (!themeConfig || (!themeConfig.accent && !themeConfig.background && !themeConfig.contrast)) {
            return null;
        }
        return buildThemeStyleSheet(deriveCorabaseTheme(themeConfig));
    }, [themeConfig]);

    useEffect(() => {
        if (!themeCss || typeof document === "undefined") return;
        const styleEl = document.createElement("style");
        styleEl.setAttribute("data-corabase-theme", "true");
        styleEl.textContent = themeCss;
        document.head.appendChild(styleEl);
        return () => {
            styleEl.remove();
        };
    }, [themeCss]);

    if (authController.authError) {
        return (
            <CenteredView maxWidth={"md"}>
                <ErrorView
                    title={"Error loading auth"}
                    error={authController.authError as Error | string}/>
            </CenteredView>
        );
    }

    // One tooltip provider for the whole admin: a tooltip under it uses it
    // instead of mounting its own, and neighbouring tooltips share the skip
    // delay (moving along a row of icons does not wait on each).
    const content = (
        <TooltipProvider>
        <CorabaseI18nProvider locale={locale} translations={translations}>
        <GlobalComponentOverrideProvider overrides={componentsProp}>
        <SnackbarProvider>
        <ModeControllerProvider value={modeController}>
        <AdminModeControllerProvider value={adminModeController}>
        <CorabaseClientInstanceContext.Provider value={client}>
        <AnalyticsContext.Provider value={analyticsController}>
            <CustomizationControllerContext.Provider value={customizationController}>
                <UserConfigurationPersistenceContext.Provider
                    value={resolvedUserConfigPersistence}>
                    <StorageSourcesContext.Provider
                        value={storageSourcesValue}>
                    <StorageSourceContext.Provider
                        value={resolvedStorage}>
                        <CollectionResolverRegistrationContext.Provider
                            value={registerCollectionResolver}>
                        <DataSourcesContext.Provider
                            value={dataSourcesValue}>
                        <RlsSimulationContext.Provider
                            value={rlsSimulationController}>
                        <CorabaseDataContext.Provider
                            value={resolvedData}>
                        <SdkDataLayerContext.Provider
                            value={sdkDataLayer}>
                        <DataChangesContext.Provider
                            value={dataChanges}>
                            <DatabaseAdminContext.Provider
                                value={resolvedDatabaseAdmin}>
                                <AuthControllerContext.Provider
                                    value={authController}>
                                        <EffectiveRoleControllerContext.Provider value={activeEffectiveRoleController}>
                                            <DialogsProvider>
                                                <SchemaDriftProvider>
                                                <CorabaseRegistryProvider>
                                                    <CorabaseInternal
                                                        loading={loading}
                                                        resetKey={simulationResetKey}>
                                                        {children}
                                                    </CorabaseInternal>
                                                </CorabaseRegistryProvider>
                                                </SchemaDriftProvider>
                                            </DialogsProvider>
                                        </EffectiveRoleControllerContext.Provider>
                                </AuthControllerContext.Provider>
                            </DatabaseAdminContext.Provider>
                        </DataChangesContext.Provider>
                        </SdkDataLayerContext.Provider>
                        </CorabaseDataContext.Provider>
                        </RlsSimulationContext.Provider>
                        </DataSourcesContext.Provider>
                        </CollectionResolverRegistrationContext.Provider>
                    </StorageSourceContext.Provider>
                    </StorageSourcesContext.Provider>
                </UserConfigurationPersistenceContext.Provider>
            </CustomizationControllerContext.Provider>
        </AnalyticsContext.Provider>
        </CorabaseClientInstanceContext.Provider>
        </AdminModeControllerProvider>
        </ModeControllerProvider>
        </SnackbarProvider>
        </GlobalComponentOverrideProvider>
        </CorabaseI18nProvider>
        </TooltipProvider>
    );

    const resolvedApiUrl = apiUrl || client?.baseUrl || (typeof window !== "undefined" ? window.location.origin : "");

    if (resolvedApiUrl) {
        return (
            <ApiConfigProvider
                apiUrl={resolvedApiUrl}
                apiPath={client?.apiPath}
                getAuthToken={authController.getAuthToken}
            >
                {content}
            </ApiConfigProvider>
        );
    }

    return content;

}

function CorabaseInternal({
    loading,
    resetKey,
    children
}: {
    loading: boolean;
    /** Remounts the app below when it changes — see `simulationResetKey`. */
    resetKey: string;
    children: React.ReactNode | ((props: { context: CorabaseContext; loading: boolean; }) => React.ReactNode);
}) {

    const context = useCorabaseContext();
    const customizationController = useCustomizationController();

    const childrenResult = (
        <React.Fragment key={resetKey}>
            {typeof children === "function" ? children({ context, loading }) : children}
        </React.Fragment>
    );

    const plugins = customizationController.plugins;
    const authController = context.authController;
    const authReady = !loading
        && !authController.authLoading
        && (Boolean(authController.user) || authController.loginSkipped);

    if (plugins && plugins.length > 0) {
        return (
            <PluginProviderStack
                plugins={plugins}
                scope="root"
                scopeProps={{ context }}>
                <PluginLifecycleManager plugins={plugins} context={context} authReady={authReady}/>
                {childrenResult}
            </PluginProviderStack>
        );
    }

    return childrenResult;
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `Corabase` in 0.39. */
export { Corabase as Rebase };
