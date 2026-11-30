import React from "react";
import { AnalyticsController } from "@corabase/cms-types";

export const AnalyticsContext = React.createContext<AnalyticsController>({} as AnalyticsController);
