import { useMemo } from "react";
import { useCorabaseContext } from "@corabase/app";
import type {
    User
} from "@corabase/types";
import type {
    AuthController,
    CorabaseContext,
    SideDialogsController,
    SidePanelController
} from "@corabase/cms-types";
import type {
    NavigationStateController,
    UrlController,
    CollectionRegistryController
} from "@corabase/cms-types";
import { useSidePanel } from "./useSidePanel";
import { useSideDialogsController } from "./useSideDialogsController";
import {
    useUrlController,
    useNavigationStateController,
    useCollectionRegistryController
} from "./navigation/contexts";

/**
 * The admin context extends the core CorabaseContext with admin-specific
 * controllers that are only available inside the admin routing tree.
 *
 * Use {@link useAdminContext} to obtain an instance.
 * @group Hooks and utilities
 */
export type AdminContext<
    DB = Record<string, unknown>,
    USER extends User = User,
    AuthControllerType extends AuthController<USER> = AuthController<USER>
> = CorabaseContext<USER, AuthControllerType> & {
    sidePanelController: SidePanelController;
    sideDialogsController: SideDialogsController;
    urlController: UrlController;
    navigationStateController: NavigationStateController;
    collectionRegistryController: CollectionRegistryController<DB>;
};

/**
 * Hook that builds a fully-populated admin context by combining the
 * core {@link CorabaseContext} with admin-specific controllers.
 *
 * Use this instead of `useCorabaseContext()` in admin components that
 * need to pass context to entity action callbacks, plugin slots,
 * or any consumer that expects admin controllers on the context object.
 *
 * @group Hooks and utilities
 */
export function useAdminContext<
    DB = Record<string, unknown>,
    USER extends User = User,
    AuthControllerType extends AuthController<USER> = AuthController<USER>
>(): AdminContext<DB, USER, AuthControllerType> {
    const baseContext = useCorabaseContext<USER, AuthControllerType>();
    const sidePanelController = useSidePanel();
    const sideDialogsController = useSideDialogsController();
    const urlController = useUrlController();
    const navigationStateController = useNavigationStateController();
    const collectionRegistryController = useCollectionRegistryController<DB>();

    return useMemo(() => ({
        ...baseContext,
        sidePanelController,
        sideDialogsController,
        urlController,
        navigationStateController,
        collectionRegistryController
    }), [
        baseContext,
        sidePanelController,
        sideDialogsController,
        urlController,
        navigationStateController,
        collectionRegistryController
    ]);
}
