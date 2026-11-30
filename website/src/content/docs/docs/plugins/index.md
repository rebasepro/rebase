---
title: Plugin System
sidebar_label: Plugins
description: Extend Corabase with plugins — inject UI components, modify collections, add toolbar actions, and create custom field builders.
---

## Overview

**Plugins are an admin-panel concept.** They run in the browser, inside the
React admin, and are registered where you build it. Nothing in this page reaches
the backend: a plugin cannot add a route, a callback or a cron. For those, see
[Custom Functions](/docs/backend/custom-functions), [Entity
Callbacks](/docs/collections/callbacks) and [Cron Jobs](/docs/backend/cron-jobs).

Plugins are the primary extension mechanism in the panel. They can:

- Wrap the entire app with a **provider** (context, state management)
- Add **home page actions** and widgets
- Inject **collection view** components (toolbar, column headers)
- Add **form** components (field builders, additional panels)
- **Inject or modify collections** dynamically

## Plugin Interface

```typescript
interface CorabasePlugin {
    key: string;                    // Unique identifier
    loading?: boolean;              // Hold admin content until the plugin is ready

    // UI contributions — a flat array, each entry naming its slot.
    // This replaced the old per-area objects (homePage, collectionView, form).
    slots?: AnySlotContribution[];

    // HOC providers. `scope: "root"` wraps the whole admin below
    // CorabaseContext; `scope: "form"` wraps each entity form / edit view.
    providers?: PluginProvider[];

    // Behavioural (non-UI) hooks: collection modification and injection,
    // column reordering, navigation entries.
    hooks?: PluginHooks;

    // Custom field rendering (e.g. data enhancement).
    fieldBuilder?: FieldBuilderConfig;

    // Views added to the navigation automatically.
    views?: AppView[];

    // onMount, onAuthStateChange, onUnmount — see below.
    lifecycle?: PluginLifecycle;
}
```

Every one of these is optional except `key`. The full slot-name list lives on
the **[Slots](/docs/frontend/slots)** page.

### Lifecycle

- `onMount(context)` runs once, when auth first becomes ready: a user is signed
  in, or sign-in was skipped.
- `onAuthStateChange(user)` runs on every later change of user: the new user on
  a sign-in, `null` on sign-out. The plugin stays mounted across both.
- `onUnmount()` runs when `<Corabase>` unmounts.

`lifecycle.onCollectionChange` is deprecated. Nothing ever called it. A plugin that sets it still compiles, and `<Corabase>` warns once per
plugin. To follow a collection's rows, subscribe from `onMount` and
unsubscribe in `onUnmount`:

```tsx
import type { CorabasePlugin } from "@corabase/cms-types";

let stopListening: (() => void) | undefined;

const openOrdersPlugin: CorabasePlugin = {
    key: "open_orders",
    lifecycle: {
        onMount: (context) => {
            stopListening = context.data.orders.listen(
                { where: { status: ["==", "open"] } },
                ({ data }) => console.log(`${data.length} open orders`)
            );
        },
        onUnmount: () => stopListening?.()
    }
};
```

## Using Plugins

Plugins go on `<Corabase>`, next to the client. Everything below it — the
navigation, the collection views, the forms — reads them from there:

```tsx
import { Corabase, useCorabaseAuthController } from "@corabase/app";
import { CorabaseCMS, CorabaseShell } from "@corabase/cms";
import { useDataEnhancementPlugin } from "@corabase/plugin-ai";

export function App() {
    const authController = useCorabaseAuthController({ client });
    const dataEnhancementPlugin = useDataEnhancementPlugin();

    return (
        <Corabase
            client={client}
            authController={authController}
            plugins={[dataEnhancementPlugin]}
        >
            <CorabaseCMS tableCustomizations={tableCustomizations}/>
            <CorabaseShell title="My App"/>
        </Corabase>
    );
}
```

Plugins are usually built by a hook, so the array is rebuilt on every render;
that is fine, and it is why `plugins` is a prop rather than something you
memoize by hand. Two plugins with the same `key` are a mistake — `<Corabase>`
logs the duplicates rather than silently dropping one.

For a single contribution you do not need a plugin at all: `<Corabase slots>`
takes the same `SlotContribution` entries directly.

### Under manual composition

Only if you have replaced `<CorabaseShell>` with the layers underneath it does
the plugin list have to be threaded by hand, into the navigation controller:

```tsx
const navigationStateController = useBuildNavigationStateController({
    plugins,
    collections: () => collections,
    // These four are required — the controller resolves navigation against them.
    authController,
    data,
    collectionRegistryController,
    urlController
});
```

`<CorabaseNavigation>` does exactly this call for you, reading `plugins` off the
customization controller `<Corabase>` provides. See
[Advanced: manual layout](/docs/frontend#advanced-manual-layout).

## Building a Plugin

Here's a minimal plugin that adds a toolbar action to every collection:

```tsx
import type { CorabasePlugin } from "@corabase/cms-types";

function useMyPlugin(): CorabasePlugin {
    return {
        key: "my_plugin",

        // `slots` is a flat array of contributions, each naming its slot.
        // See the Slots page for the full list of slot names.
        slots: [
            { slot: "collection.actions", Component: MyToolbarAction }
        ],

        // `fieldBuilder` is top-level and takes a `wrap` function that returns
        // a *component* (or null to leave the field as it is) — it is not
        // a render function and no longer lives under `form`.
        fieldBuilder: {
            wrap: ({ property }) =>
                property.propertyConfig === "my_custom_field" ? MyCustomField : null
        }
    };
}
```

### Field wrappers from several plugins

Wrappers from several plugins compose, in the order of the `plugins` array.
Each plugin's `wrap` receives, as `params.Field`, the field as the plugins
before it left it, so the first plugin's wrapper is innermost and the last
one's outermost. A plugin whose `wrap` returns `null`, or whose `enabled`
guard returns `false` for the field, passes it on unchanged. A wrapper that
renders `Field` therefore keeps every wrapper before it:

```tsx
import type { CorabasePlugin } from "@corabase/cms-types";
import { Typography } from "@corabase/ui";

const descriptionPlugin: CorabasePlugin = {
    key: "description_below",
    fieldBuilder: {
        // `Field` is the built-in field, or the earlier plugins' wrapper of it.
        wrap: ({ Field, property }) => property.description
            ? (props) => (
                <>
                    <Field {...props}/>
                    <Typography variant="caption" color="secondary">
                        {property.description}
                    </Typography>
                </>
            )
            : null
    }
};
```

## Built-in Plugins



### Data Enhancement Plugin

AI-powered field autocompletion:

```typescript
import { useDataEnhancementPlugin } from "@corabase/plugin-ai";

const enhancementPlugin = useDataEnhancementPlugin();
```

It adds an Autofill action to every form, and an **Autocomplete** slash command
to every markdown field, which continues the text from the cursor. Both appear
only where the plugin is enabled: the service reports itself available and
`getConfigForPath` (when you pass one) allows the collection. A field whose
`customProps.editorProps.aiController` names a controller of its own uses that
one. Another plugin can give markdown fields a controller the same way, with
`EditorAIControllerProvider` from `@corabase/cms` in a form-scoped provider.

![Data enhancement](/img/data_enhancement.png)

:::caution[This one sends data off your machine]
Autofill posts the entity's field values to a hosted service to generate a
suggestion: the values of declared properties only, never of a read-only,
disabled or hidden one, one with `dynamicProps`, or a column the collection does
not declare. By default that service is **`https://app.corabase.dev/api/functions/ai`**,
which Corabase runs — free to use, no configuration, and no credential attached:
the requests are anonymous, bounded by rate limit rather than by identity. Your
JWT is not sent. The editor's slash autocomplete posts text too: up to 8,000
characters on each side of the cursor, never the whole document.

Whether that is acceptable depends on what is in the fields. Point `endpoint` at
your own deployment to keep generation inside your infrastructure:

```typescript no-verify
const enhancementPlugin = useDataEnhancementPlugin({
    endpoint: "https://ai.internal.example.com"
});
```

The wire format is the whole contract — see `api.ts` in `@corabase/plugin-ai`,
with a reference implementation in the control plane's `functions/ai.ts`. The
plugin renders nothing until the host it points at reports itself available on
`GET /status`, so a wrong URL is a missing button rather than a failed request.

Every other built-in plugin is local to the browser and sends nothing anywhere.
:::

## Collection Injection

Plugins can dynamically add new collections:

```typescript
hooks: {
    // Receives the resolved collections and returns the full list to use.
    injectCollections: (collections) => [...collections, auditLogCollection]
}
```

## Collection Modification

Plugins can modify existing collections:

```typescript
hooks: {
    // Receives one collection, returns the modified one.
    modifyCollection: (collection) => ({
        ...collection,
        description: `${collection.description ?? ""} Managed by the ops team.`.trim()
    })
}
```

The collection a plugin receives is the panel's resolved view of a table, after
its `customizeTable` has been applied, so a plugin sees what the panel is about
to draw.

`modifyCollection` is synchronous, and the admin applies it when it resolves
its collections, not each time the plugin changes. When the change needs data
you have to fetch, fetch it before rendering `<Corabase>` and build the plugin
from what came back:

```tsx
import { useEffect, useMemo, useState } from "react";
import { Corabase, useCorabaseAuthController } from "@corabase/app";
import { CorabaseCMS, CorabaseShell } from "@corabase/cms";
import type { CorabasePlugin } from "@corabase/cms-types";
import { CircularProgressCenter } from "@corabase/ui";

export function App() {
    const authController = useCorabaseAuthController({ client });
    const [labels, setLabels] = useState<Record<string, string>>();

    useEffect(() => {
        fetch("/collection-labels.json")
            .then((response) => response.json())
            .then(setLabels);
    }, []);

    const labelsPlugin = useMemo<CorabasePlugin | undefined>(() => labels && {
        key: "collection_labels",
        hooks: {
            modifyCollection: (collection) => ({
                ...collection,
                name: labels[collection.slug] ?? collection.name
            })
        }
    }, [labels]);

    if (!labelsPlugin) return <CircularProgressCenter/>;

    return (
        <Corabase client={client} authController={authController} plugins={[labelsPlugin]}>
            <CorabaseCMS tableCustomizations={tableCustomizations}/>
            <CorabaseShell title="My App"/>
        </Corabase>
    );
}
```

`hooks.modifyCollectionAsync` is deprecated. Nothing ever called it. A plugin that sets it still compiles, and `<Corabase>` warns once per
plugin. Use `modifyCollection` as above.

## Next Steps

- **[Studio Tools](/docs/studio)** — SQL console, JS console, RLS editor
- **[Custom Fields](/docs/frontend/custom-fields)** — Building custom form fields
