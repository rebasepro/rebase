import React from "react";
import { AuthController } from "@corabase/cms-types";

/** `null` outside `<Corabase>` — see {@link CorabaseDataContext}. */
export const AuthControllerContext = React.createContext<AuthController<any, any> | null>(null);
