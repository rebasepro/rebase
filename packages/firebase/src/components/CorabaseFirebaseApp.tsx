import React from "react";
import { GoogleAuthProvider } from "firebase/auth";

import {
    Corabase,
    ModeControllerProvider,
    SnackbarProvider,
    useBrowserTitleAndIcon,
    useBuildLocalConfigurationPersistence,
    useBuildModeController,
    useBuildAdminModeController,
    AdminModeControllerProvider,
    CorabaseRoutes
} from "@corabase/app";
import {
    AppBar,
    Drawer,
    Scaffold,
    SideDialogs,
    useBuildCollectionRegistryController,
    useBuildUrlController,
    useBuildNavigationStateController,
    CollectionRegistryContext,
    UrlContext,
    NavigationStateContext,
    SidePanelProvider,
    CorabaseRoute
} from "@corabase/cms";
import { DEFAULT_DATA_SOURCE_KEY } from "@corabase/types";
import { PropertyConfig, CorabaseContext, buildCorabaseData } from "@corabase/cms-types";
import { CenteredView, CircularProgressCenter } from "@corabase/ui";
import { buildSdkData } from "@corabase/common";
import { Route, Outlet, Navigate } from "react-router";

import { CorabaseFirebaseAppProps } from "./CorabaseFirebaseAppProps";
import { FirebaseLoginView } from "./FirebaseLoginView";
import {
    useAppCheck,
    useFirebaseAuthController,
    useFirebaseStorageSource,
    useFirestoreDataSource,
    useInitialiseFirebase,
    useBuildUserManagement,
    useFirebaseAccessGate
} from "../hooks";

import { FirebaseAuthController } from "../types";

const DEFAULT_SIGN_IN_OPTIONS = [
    GoogleAuthProvider.PROVIDER_ID
];

/**
 * This is the default implementation of a Corabase app using the Firebase services
 * as a backend.
 * You can use this component as a full app, by specifying collections and
 * entity collections.
 *
 * This component is in charge of initialising Firebase, with the given
 * configuration object.
 *
 * If you are building a larger app and need finer control, you can use
 * {@link Corabase}, {@link Scaffold}, {@link SideDialogs}
 * and {@link NavigationRoutes} instead.
 *
 * @param props

 * @category Firebase
 */
export function CorabaseFirebaseApp({
    name,
    logo,
    logoDark,
    accessGate,
    collections,
    views,
    adminViews,
    textSearchControllerBuilder,
    allowSkipLogin,
    signInOptions = DEFAULT_SIGN_IN_OPTIONS,
    firebaseConfig,
    onFirebaseInit,
    appCheckOptions,
    dateTimeFormat,
    locale,
    basePath,
    baseCollectionPath,
    onAnalyticsEvent,
    propertyConfigs: propertyConfigsProp,
    plugins,
    autoOpenDrawer,
    firestoreIndexesBuilder,
    components,
    localTextSearchEnabled = false
}: CorabaseFirebaseAppProps) {

    /**
     * Update the browser title and icon
     */
    useBrowserTitleAndIcon(name, logo);

    const propertyConfigs: Record<string, PropertyConfig> = (propertyConfigsProp ?? [])
        .map(pc => ({
            [pc.key]: pc
        }))
        .reduce((a, b) => ({ ...a,
...b }), {});

    const {
        firebaseApp,
        firebaseConfigLoading,
        configError
    } = useInitialiseFirebase({
        onFirebaseInit,
        firebaseConfig
    });

    /**
     * Controller used to manage the dark or light color mode
     */
    const modeController = useBuildModeController();
    const adminModeController = useBuildAdminModeController();

    const {
        loading,
        appCheckVerified,
        error
    } = useAppCheck({
        firebaseApp,
        options: appCheckOptions
    });

    /**
     * Controller for managing authentication
     */
    const authController: FirebaseAuthController = useFirebaseAuthController({
        firebaseApp,
        signInOptions
    });

    /**
     * Controller for saving some user preferences locally.
     */
    const userConfigPersistence = useBuildLocalConfigurationPersistence();

    // Firestore is this app's default data source: collections that name no
    // `dataSource` are served by it.
    const firestoreSource = useFirestoreDataSource({
        key: DEFAULT_DATA_SOURCE_KEY,
        firebaseApp,
        textSearchControllerBuilder,
        firestoreIndexesBuilder,
        localTextSearchEnabled
    });
    const firestoreDelegate = firestoreSource.driver;

    /**
     * Controller used for saving and fetching files in storage
     */
    const storageSource = useFirebaseStorageSource({
        firebaseApp
    });

    /**
     * Validate access gate
     */
    const {
        authLoading,
        canAccessMainView,
        notAllowedError
    } = useFirebaseAccessGate({
        authController,
        accessGate,
        data: buildCorabaseData(firestoreDelegate),
        storageSource
    });

    const collectionRegistryController = useBuildCollectionRegistryController({
        userConfigPersistence
    });

    const urlController = useBuildUrlController({
        basePath: basePath ?? "/",
        baseCollectionPath: baseCollectionPath ?? "/c",
        collectionRegistryController
    });

    const defaultUserManagement = useBuildUserManagement({
        authController,
        dataSourceDelegate: firestoreDelegate
    });


    const navigationStateController = useBuildNavigationStateController({
        collections,
        views,
        adminViews,
        authController,
        data: buildSdkData(firestoreDelegate),
        plugins,
        collectionRegistryController,
        urlController,
        adminMode: adminModeController.mode
    });

    if (firebaseConfigLoading || !firebaseApp || loading) {
        return <>
            <CircularProgressCenter/>
        </>;
    }

    if (configError) {
        return <CenteredView>{configError}</CenteredView>;
    }

    return (
        <SnackbarProvider>
            <ModeControllerProvider value={modeController}>
                <AdminModeControllerProvider value={adminModeController}>

                    <CollectionRegistryContext.Provider value={collectionRegistryController}>
                        <UrlContext.Provider value={urlController}>
                            <NavigationStateContext.Provider value={navigationStateController}>
                                <Corabase
                                    authController={authController}
                                    modeController={modeController}
                                    userConfigPersistence={userConfigPersistence}
                        dateTimeFormat={dateTimeFormat}
                        dataSources={[firestoreSource]}
                        storageSource={storageSource}
                        entityLinkBuilder={({ id, path }) => `https://console.firebase.google.com/project/${firebaseApp.options.projectId}/firestore/data/${path}/${id}`}
                        locale={locale}
                        onAnalyticsEvent={onAnalyticsEvent}
                        plugins={plugins}
                        propertyConfigs={propertyConfigs}>
                        {({
                            context,
                            loading
                        }: { context: CorabaseContext, loading: boolean }) => {

                            let component;
                            if (loading || authLoading) {
                                component = <CircularProgressCenter size={"large"}/>;
                            } else {
                                const usedLogo = modeController.mode === "dark" && logoDark ? logoDark : logo;
                                if (!canAccessMainView) {
                                    const LoginViewUsed = components?.LoginView ?? FirebaseLoginView;
                                    component = (
                                        <LoginViewUsed
                                            logo={usedLogo}
                                            allowSkipLogin={allowSkipLogin}
                                            signInOptions={signInOptions ?? DEFAULT_SIGN_IN_OPTIONS}
                                            firebaseApp={firebaseApp}
                                            authController={authController}
                                            notAllowedError={notAllowedError instanceof Error ? notAllowedError : typeof notAllowedError === "string" ? notAllowedError : undefined}/>
                                    );
                                } else {
                                    const firstCollectionEntry = navigationStateController.topLevelNavigation?.navigationEntries.find(e => e.type === "collection");
                                    const fallbackRoute = firstCollectionEntry ? <Navigate to={urlController.buildUrlCollectionPath(firstCollectionEntry.id)} replace /> : <CenteredView>No home page or collections provided.</CenteredView>;

                                    component = (
                                        <SidePanelProvider>
                                            <CorabaseRoutes>
                                                <Route element={
                                                    <Scaffold
                                                        logo={usedLogo}
                                                        autoOpenDrawer={autoOpenDrawer}>
                                                        <AppBar title={name} logo={usedLogo}/>
                                                        <Drawer/>
                                                        <Outlet/>
                                                        <SideDialogs/>
                                                    </Scaffold>
                                                }>
                                                    <Route path="/" element={components?.HomePage ? <components.HomePage/> : fallbackRoute}/>
                                                    <Route path="/c/*" element={<CorabaseRoute/>}/>
                                                </Route>
                                            </CorabaseRoutes>
                                        </SidePanelProvider>
                                    );
                                }
                            }

                            return component;
                        }}
                                </Corabase>
                            </NavigationStateContext.Provider>
                        </UrlContext.Provider>
                    </CollectionRegistryContext.Provider>
                </AdminModeControllerProvider>
            </ModeControllerProvider>
        </SnackbarProvider>
    );
}

/** @deprecated Renamed to `CorabaseFirebaseApp`. */
export { CorabaseFirebaseApp as RebaseFirebaseApp };
