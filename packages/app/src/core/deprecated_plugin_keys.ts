import type { CorabasePlugin } from "@corabase/cms-types";
import { warnDeprecated } from "@corabase/common";

/**
 * Warn, once per plugin and key, about plugin keys that are declared on
 * `CorabasePlugin` but that nothing has ever called.
 *
 * A plugin that set one of these did nothing and said nothing about it. The
 * types mark them deprecated; this names them at runtime too, which also
 * reaches a plugin written in JavaScript.
 */
export function warnDeprecatedPluginKeys(plugins: readonly CorabasePlugin[]): void {
    for (const plugin of plugins) {
        if (plugin.hooks?.modifyCollectionAsync !== undefined) {
            warnDeprecated(
                `plugin:${plugin.key}:hooks.modifyCollectionAsync`,
                `Plugin "${plugin.key}" sets \`hooks.modifyCollectionAsync\`, which is deprecated: ` +
                "nothing has ever called it. Remove it: fetch what the change needs before rendering " +
                "`<Corabase>`, then build the plugin from that data and apply it in `hooks.modifyCollection`."
            );
        }
        if (plugin.lifecycle?.onCollectionChange !== undefined) {
            warnDeprecated(
                `plugin:${plugin.key}:lifecycle.onCollectionChange`,
                `Plugin "${plugin.key}" sets \`lifecycle.onCollectionChange\`, which is deprecated: ` +
                "nothing has ever called it. Remove it and subscribe to the rows yourself instead — " +
                "`context.data.table(slug).listen(...)` from `lifecycle.onMount`, unsubscribing in " +
                "`lifecycle.onUnmount`."
            );
        }
    }
}
