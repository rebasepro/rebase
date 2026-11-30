/**
 * Getting a bundle's resource declarations into the registry at boot.
 *
 * The graph could be read from the committed `rebase.resources.json`, and a
 * *host* does exactly that — it is the artifact that lets a console decide what
 * to provision without running anything. A running backend cannot, for one
 * reason: the file records that a subscription exists, and the backend needs
 * the *function*. Handlers only exist once the module declaring them has been
 * evaluated.
 *
 * So the runtime evaluates, and the file is for readers who do not. That the
 * two agree is what `corabase resources --check` gates.
 *
 * `backend/resources.ts` is imported directly, by the path the bundle names,
 * so a project gets its resources without having to re-export them anywhere.
 */
import { pathToFileURL } from "url";
import { buildResourceGraph, type ResourceGraph } from "@corabase/types";
import { logger } from "../utils/logger.js";
import type { LoadedBundle } from "./bundle.js";

/**
 * Evaluate a bundle's resource declarations (`backend/resources`) and return
 * the graph.
 *
 * A project with no resources module is normal and returns whatever was
 * already registered — which for most projects is nothing, and a single
 * default database is then synthesised downstream exactly as before.
 */
export async function loadBundleResourceGraph(bundle: LoadedBundle): Promise<ResourceGraph> {
    const entry = bundle.resourcesModule;
    if (entry) {
        try {
            await import(pathToFileURL(entry).href);
        } catch (err) {
            // Fatal: a resources module that fails to import costs the
            // project every database and bucket it declared, and the backend
            // would otherwise come up bound to nothing and report itself healthy.
            throw new Error(
                `Could not load resource declarations from ${entry}: ` +
                `${err instanceof Error ? err.message : String(err)}. ` +
                "Refusing to boot: every database, bucket and topic this project declares " +
                "lives in that module, and starting without them would answer requests " +
                "against resources nobody bound."
            );
        }
    }

    const graph = buildResourceGraph();
    if (graph.resources.length > 0) {
        logger.debug(
            `[resources] ${graph.resources.length} declared: ` +
            graph.resources.map(r => `${r.kind}:${r.key}`).join(", ")
        );
    }
    return graph;
}
