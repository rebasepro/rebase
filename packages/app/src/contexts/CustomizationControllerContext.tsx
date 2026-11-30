import type { CustomizationController } from "@corabase/cms-types";
import React from "react";

/** `null` outside `<Corabase>` — see {@link CorabaseDataContext}. */
export const CustomizationControllerContext = React.createContext<CustomizationController | null>(null);
