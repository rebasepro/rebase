import type { AnalyticsController } from "./controllers/analytics_controller";
import type { AuthController } from "./controllers/auth";
import type { UserConfigurationPersistence } from "./controllers/local_config_persistence";
import type { DatabaseAdmin } from "@corabase/types";
import type { CorabaseCallContext, CorabaseClient } from "@corabase/types";
import type { User } from "@corabase/types";

/**
 * Context that includes the internal controllers and contexts used by the app.
 * Some controllers and context included in this context can be accessed
 * directly from their respective hooks.
 * @group Hooks and utilities
 * @see useCorabaseContext
 */
export type CorabaseContext<USER extends User = User, AuthControllerType extends AuthController<USER> = AuthController<USER>> = CorabaseCallContext<USER> & {

    /**
     * The app's Corabase client, `data` included. Wider than the callback
     * context's `client`, which leaves `data` off because a server-side
     * callback's client has none — a collection callback's queries go through
     * `context.data` on both sides.
     */
    client: CorabaseClient;

    authController: AuthControllerType;

    /**
     * Controller mapping strings to collections
     */
    collectionRegistryController?: import("./controllers/collection_registry").CollectionRegistryController;

    /**
     * Controller for navigation state
     */
    navigationStateController?: import("./controllers/navigation").NavigationStateController;

    /**
     * Controller for side dialogs (side sheets)
     */
    sideDialogsController?: import("./controllers/side_dialogs_controller").SideDialogsController;

    /**
     * Controller to open the side panel displaying entity forms
     */
    sidePanelController?: import("./controllers/side_panel_controller").SidePanelController;

    /**
     * Controller resolving URLs in the admin
     */
    urlController?: import("./controllers/navigation").UrlController;

    /**
     * Controller to handle simple confirmation and alert dialogs
     */
    dialogsController?: import("./controllers/dialogs_controller").DialogsController;

    /**
     * Controller for admin customization
     */
    customizationController?: import("./controllers/customization_controller").CustomizationController;

    /**
     * Controller for effective role
     */
    effectiveRoleController?: { effectiveRole: string | null, setEffectiveRole: (role: string | null) => void };

    /**
     * Use this controller to access data stored in the browser for the user
     */
    userConfigPersistence?: UserConfigurationPersistence;

    /**
     * Callback to send analytics events
     */
    analyticsController?: AnalyticsController;


    /**
     * Administrative database operations (SQL, schema discovery).
     * Only available in developer/admin contexts.
     */
    databaseAdmin?: DatabaseAdmin;

    /**
     * Controller for snackbars
     */
    snackbarController?: import("./controllers/snackbar").SnackbarController;

};

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseContext` in 0.39. */
export type { CorabaseContext as RebaseContext };
