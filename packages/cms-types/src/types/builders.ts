import type { AuthController } from "../controllers/auth";
import type { CorabaseSdkData } from "@corabase/types";
import type { User } from "@corabase/types";

import type { AppView } from "../controllers/navigation";
import type { AdminCollection } from "@corabase/cms-types";

export type CollectionConfigsBuilder<EC extends AdminCollection = AdminCollection> = (params: {
    user: User | null,
    authController: AuthController,
    data: CorabaseSdkData
}) => EC[] | Promise<EC[]>;

export type AppViewsBuilder = (params: {
    user: User | null,
    authController: AuthController,
    data: CorabaseSdkData
}) => AppView[] | Promise<AppView[]>;
