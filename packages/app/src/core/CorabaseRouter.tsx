import { createBrowserRouter } from "react-router"
import { RouterProvider } from "react-router/dom"
import { removeInitialAndTrailingSlashes } from "@corabase/app";

export function CorabaseRouter({
    children,
    basePath
}: {
    children: React.ReactNode,
    basePath?: string;
}) {
    return <RouterProvider router={createBrowserRouter([
        {
            path: basePath ? `${removeInitialAndTrailingSlashes(basePath)}/*` : "/*",
            element: children
        }
    ])}/>;
}

// The pre-Corabase names, kept so code written against them still compiles.
/** @deprecated Renamed to `CorabaseRouter` in 0.39. */
export { CorabaseRouter as RebaseRouter };
