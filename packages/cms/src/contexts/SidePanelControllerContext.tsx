import type { SidePanelController } from "@corabase/cms-types";
import React from "react";
;

export const SidePanelControllerContext = React.createContext<SidePanelController>({} as SidePanelController);
