/**
 * The view a server serves when its project has none of its own (no admin
 * frontend built with the Corabase Vite plugin): the admin panel with no
 * customizations, drawing the tables the server sent with the CMS's
 * zero-config defaults. A project that builds its admin gets a view of its
 * own instead, running its own app with its `customizeTable` customizations —
 * see `startMcpView` in `@corabase/cms/mcp-view`.
 */
import React from "react";
import { createRoot } from "react-dom/client";
import { Corabase } from "@corabase/app";
import { CorabaseCMS, CorabaseShell } from "@corabase/cms";
import { startMcpView, type ViewBridge } from "@corabase/cms/mcp-view";
import "../index.css";

function root(): HTMLElement {
    return document.getElementById("root") ?? document.body.appendChild(document.createElement("div"));
}

/** Start the view: on this window's host, or on `bridge` (a test's stand-in). */
export function startGenericView(bridge?: ViewBridge): ViewBridge {
    return startMcpView({
        ...(bridge && { bridge }),
        appInfo: { name: "corabase", version: "0.3.0" },
        // An admin with nothing of its own: the embed host fills in the data,
        // the person, and the tables the server sent.
        mountApp: () => createRoot(root()).render(
            <Corabase>
                <CorabaseCMS/>
                <CorabaseShell/>
            </Corabase>
        )
    });
}
