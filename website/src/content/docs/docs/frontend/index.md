---
title: Frontend Overview
sidebar_label: Frontend
description: "Build and customize the panel — Corabase CMS and Corabase Studio — with React: controllers, scaffold, routing, and views."
---

## Overview

The Corabase frontend is a **React framework** that renders your admin panel. It
reads the tables the backend serves and generates the navigation, tables,
forms and routes from them, with no configuration (see
[Tables in the CMS](/docs/collections/)). What you add is what differs.

In the default scaffold, the admin panel **is** the frontend: it's served at the root of your deployed URL. If you build your own product app instead, you can mount the admin under a prefix like `/admin` in the same deployment — see [Changing the Base URL](/docs/getting-started/deployment#changing-the-base-url).

This is a `frontend/src/App.tsx` without its font imports, error boundary and
Google client id — the whole admin panel, four declarations inside one
provider:

```tsx
import React from "react";
import { Corabase, CorabaseAuth, useCorabaseAuthController } from "@corabase/app";
import { CorabaseCMS, CorabaseShell } from "@corabase/cms";
import { CorabaseStudio } from "@corabase/studio";
import { createCorabaseClient } from "@corabase/client";
import { tableCustomizations } from "./cms";

const client = createCorabaseClient({
    baseUrl: import.meta.env.VITE_API_URL,
    auth: { authFlowMode: "cookie" }
});

export function App() {
    const authController = useCorabaseAuthController({ client });

    return (
        <Corabase client={client} authController={authController}>
            {/* Sign-in screen. Pass `loginView` to replace it. */}
            <CorabaseAuth/>
            {/* Every table the backend serves, plus your customizations. */}
            <CorabaseCMS tableCustomizations={tableCustomizations}/>
            <CorabaseStudio/>
            <CorabaseShell title="My App"/>
        </Corabase>
    );
}
```

The first three render nothing: they *register* configuration into the
provider. `<CorabaseShell>` is what draws — it reads that registry and builds the
navigation, routes and layout from it. So the order they appear in does not
matter, and adding a feature means adding a component, not rewiring a tree.

| Component | Package | Registers |
|---|---|---|
| `<CorabaseAuth>` | `@corabase/app` | the sign-in screen (`loginView`) |
| `<CorabaseCMS>` | `@corabase/cms` | the served tables with their customizations, external collections, custom views, the home page |
| `<CorabaseStudio>` | `@corabase/studio` | the developer tools (SQL, RLS, logs, backups…) |
| `<CorabaseShell>` | `@corabase/cms` | nothing — it renders the admin from everything above |

Drop `<CorabaseStudio>` and you have a content-only CMS; drop `<CorabaseCMS>` and
you have the developer tools alone. To lay the shell out by hand instead, see
[Advanced: manual layout](#advanced-manual-layout).

## Where the CMS files live

```text
frontend/src/
├── App.tsx
└── cms/
    ├── index.ts      # export const tableCustomizations = [postsCms, …]
    ├── posts.tsx     # customizeTable("posts", { … })
    └── events.ts     # defineFirestoreCollection({ … })
```

`frontend/src/cms/` holds what the panel cannot derive: one
[`customizeTable`](/docs/frontend/customize-table/) per table you want to
present differently, and the [Firestore collections](/docs/frontend/firebase/)
the browser reads directly. These files run only in the browser, so a custom
field is a component you import by value.

The frontend imports a table's **type** from `backend/schema`, never a value:
`import type { posts } from "../../../backend/schema/posts"`. A type import is
erased from the bundle, so the backend's hooks and server code never reach the
browser. The backend imports nothing from the frontend.

## CorabaseCMS props

<!-- corabase-cms-props:start -->
| Prop | Description |
|------|-------------|
| `tableCustomizations` | `customizeTable(...)` results, one per table at most. Two for the same table throw; one for a table the caller is not served is ignored, with a warning in development |
| `externalCollections` | Collections whose rows live on another data source, such as `defineFirestoreCollection` results, shown beside the tables in the same navigation, search and reference pickers |
| `uiConfig` | The workspace's UI preferences as written in development: `import uiConfig from "./cms/ui-config.json"`. Folded over `tableCustomizations`, under each user's own preferences |
| `tables` | For embedding and tests: the tables to render instead of the ones the server serves (`compileTables([...])`). Given, the server is asked for none |
| `views` | Top-level pages in the navigation, or a builder of them — see [Custom Views](#custom-views) |
| `homePage` | Replaces the content home page |
| `entityViews` | Record tabs any table can name by `key` in its `entityViews` |
| `collectionViews` | View modes any table can name by `key` in its `customViews` |
| `entityActions` | Record actions any table can name by `key` in its `entityActions` |
| `collectionEditor` | Options for the schema controller the Studio's RLS editor saves through (`readOnly`, `getAuthToken`) |
| `navigationGroupMappings` | Named groups and the collections and views in each, in order |
| `basePath` | The URL prefix the admin is mounted under, when the router has no `basename` |
<!-- corabase-cms-props:end -->

The panel's collections are composed in this order, which is also the
navigation's: every served table (with its customization, then the workspace's
and the user's UI preferences, applied), then the `externalCollections`. A slug
names one collection only:

| Collision | What happens |
|---|---|
| two `customizeTable` results for one slug | throws: merge them into one |
| an external collection and a served table, or another external collection | the panel shows a loading error naming both; give one another slug |

How the panel waits for the tables, and what it shows when they cannot be
loaded, is on [Tables in the CMS](/docs/collections/#loading-and-errors).

## The Corabase Provider

`<Corabase>` is the root provider that makes all Corabase functionality available to child components via context. It accepts:

All twenty-three of them, in full — the table used to list ten, and two of those
were props the component never read:

<!-- corabase-props:start -->
| Prop | Description |
|------|-------------|
| `children` | The admin's root components — `<CorabaseCMS>`, `<CorabaseStudio>`, `<CorabaseShell>`. A render function is the manual-layout escape hatch. |
| `apiUrl` | Base URL of the backend API, made available to every hook via `useApiConfig()` |
| `dateTimeFormat` | How dates are printed. Defaults to `MMMM dd, yyyy, HH:mm:ss` |
| `locale` | Initial language of the admin, and the locale dates are formatted in — see [Translations](/docs/frontend/i18n) |
| `client` | `CorabaseClient` instance: the default source for data, auth and storage |
| `dataSources` | Extra data sources, for collections that name one — see [Multiple sources](/docs/backend/multiple-sources) |
| `authController` | Authentication state and methods. Replaces the `client.auth` subscription outright |
| `storageSource` | The default storage source, overriding `client.storage` |
| `storageSources` | Named storage sources beyond the default |
| `databaseAdmin` | Administrative database operations (SQL, schema discovery). Only Studio needs it |
| `userConfigPersistence` | Local UI preferences — column widths, collapsed groups |
| `onAnalyticsEvent` | Called for every analytics event the admin emits |
| `entityLinkBuilder` | `({ row, id, path }) => string`: the URL for the "open in your app" button on a record, from the record as the server sends the row |
| `plugins` | Plugin instances — see [Plugins](/docs/plugins) |
| `slots` | Slot contributions declared directly, without a plugin |
| `propertyConfigs` | Custom field widgets, keyed by the name a field names in `propertyConfig` |
| `entityViews` | Custom entity view tabs, available to any table that names their `key` in its `entityViews` |
| `collectionViews` | Custom collection view modes, available to any collection by `key` |
| `entityActions` | Entity actions, available to any table that names their `key` in its `entityActions` |
| `effectiveRoleController` | Simulate a different role while dev mode is on |
| `simulateAccess` | Show "Simulate access", the administrator's control that runs every data view as a role, a user or a service key, read-only, against the real row-level security policies. Off unless `true` |
| `modeController` | Hand Corabase the host app's light/dark mode; Corabase then never touches `<html>`, `prefers-color-scheme` or localStorage — see [Styling](#styling) |
| `theme` | Theme the admin from three values: `accent`, `background` and `contrast`; the rest of the palette is derived — see [Theming](/docs/frontend/theming/#from-three-values-the-theme-prop) |
| `translations` | Override or extend any UI string, keyed by locale — see [Translations](/docs/frontend/i18n) |
| `components` | Replace built-in components — see [Component Overrides](/docs/frontend/component-overrides) |
<!-- corabase-props:end -->

The navigation, URL and collection-registry controllers are **not** `<Corabase>`
props — they are built by the hooks below and consumed inside the admin tree
(`<CorabaseShell>` wires them for you in the default scaffold).

Neither is the URL prefix. When the admin is mounted under a path, that belongs
on `<CorabaseCMS basePath="/admin">`, which is what resolves URLs to collections —
and only when the router has no `basename` of its own. See
[Changing the Base URL](/docs/getting-started/deployment#changing-the-base-url).

## One data shape

Your code gets rows as the server sends them, wherever it asks: `client.data`,
`context.data` (in a backend callback and in the browser alike), `useRows`,
`useRow` and `useRowWrites`, the collection and view builders' `data`, and what
a table's `browserCallbacks` are handed. A row is a flat object: `row.title`,
a date as its ISO string, a belongsTo as its foreign-key column.

```tsx
// Anywhere, including outside React.
const { data: posts } = await client.data.posts.find();
posts[0].title;

// Inside the <Corabase> tree: the same rows, kept current after every write.
const { rows } = useRows("posts");
rows[0].title;
```

The admin itself renders an `Entity` view model — the `id` / `path` / `values`
wrapper its collection views and forms draw from, with dates as `Date`s and a
relation as an `EntityRelation` (the value classes `EntityRelation`, `EntityReference`,
`GeoPoint` and `Vector` come from `@corabase/cms-types`). Before every write and
every filter the admin converts it to wire values in the browser — relations as
keys, vectors as number lists, points as `{ latitude, longitude }`, dates as ISO
text — so the server sees what any other client sends. That layer is the admin's own and is not part of
the public surface: an entity action, a display resolver, a view mode
`Builder`'s `tableController.rows`, a collection action's selection and a slot
are all handed rows, with each record's id beside its row. You meet `Entity` only in a copy of one of the admin's own
parts (`Collection.Table`, a card), which is handed the record as the admin
draws it. A form's values are the editor's: `Date`s and relations, as a field
edits them.

## One collection or one record in a page of your own

You do not need the whole admin to show one table. `<CollectionPanel>`,
`<RecordForm>`, `<RecordDetail>` and `<FieldValue>` work anywhere under
`<Corabase>` and a React Router router, with no `<CorabaseCMS>`,
`<CorabaseNavigation>` or `<CorabaseShell>`: a collection with the columns and
toolbar you choose, one record's form with only some fields or your own
layout, one record read-only, or one value drawn as the admin draws it. See
[Panels in a page of your own](/docs/frontend/panels).

## Advanced: manual layout

Everything below replaces `<CorabaseShell>`. You need it only when the stock
layout is in the way — a different chrome around the admin, a route tree of
your own, an app where the admin is one page among many. If you are not
replacing the layout, stop at [Custom Views](#custom-views).

`<CorabaseShell>` is sugar for four layers, and you can take them one at a time:

```tsx
<Corabase client={client} authController={authController}>
    <CorabaseCMS tableCustomizations={tableCustomizations}/>
    <CorabaseStudio/>

    {/* login screen until there is a user */}
    <CorabaseAuthGate>
        {/* builds the navigation, URL and collection-registry controllers */}
        <CorabaseNavigation>
            {/* the admin's routes, drawn inside the layout you pass */}
            <CorabaseRouteDefs layout={<CorabaseLayout title="My App"/>}/>
        </CorabaseNavigation>
    </CorabaseAuthGate>
</Corabase>
```

The order is fixed: `CorabaseAuthGate → CorabaseNavigation → CorabaseRouteDefs →
CorabaseLayout`. `CorabaseAuthGate` shows the login view until there is a user, so
nothing below it renders for a signed-out visitor; `CorabaseNavigation` builds
the navigation, URL and collection-registry controllers that `CorabaseRouteDefs`
and every collection view read, so `CorabaseRouteDefs` outside it throws.
To embed a
collection view or a record form in a page of your own, without the
admin's routes, the lighter `CollectionsProvider` builds those controllers
instead — see
[Panels in a page of your own](/docs/frontend/panels).

Each layer is usable on its own. `<CorabaseAuthGate>` alone gates your own app
behind Corabase's login. Swap `<CorabaseLayout>` for your own component to keep the
routing and lose the chrome; drop `<CorabaseRouteDefs>` too and you are building
the routes yourself out of the components in
[Scaffold Components](#scaffold-components).

Below that floor `<Corabase>` also accepts a **render prop** instead of children,
which hands you the context and the loading flag and leaves the entire tree to
you:

```tsx
<Corabase client={corabaseClient} authController={authController}>
    {({ context, loading }) => (
        <Scaffold>
            <AppBar/>
            <Drawer title="My App"/>
            <Outlet/>
            <SideDialogs/>
        </Scaffold>
    )}
</Corabase>
```

At that point nothing is wired for you: you build the controllers below by
hand and render the routes yourself.

### Controllers

Controllers are React hooks that configure specific aspects of the framework.
`<CorabaseNavigation>` calls all of them for you — reach for these only inside a
render prop.

#### `useBuildNavigationStateController`

The main controller that wires everything together:

Its `data` is what the collection and view builders are handed: the flat
`context.data` of the enclosing `<Corabase>` (see [One data shape](#one-data-shape)),
so this hook must be called inside the `<Corabase>` tree.

```typescript
const { data } = useCorabaseContext();

const navigationStateController = useBuildNavigationStateController({
    collections: () => [...collections],  // Collection definitions
    views: customViews,                   // Custom navigation views
    plugins,                              // Plugin instances
    authController,
    data,
    collectionRegistryController,
    urlController,
    adminMode: adminModeController.mode
});
```

#### `useBuildCollectionRegistryController`

Manages how collections are resolved from URL paths:

```typescript
const collectionRegistryController = useBuildCollectionRegistryController({
    userConfigPersistence
});
```

#### `useBuildUrlController`

Configures URL generation:

```typescript
const urlController = useBuildUrlController({
    basePath: "/",
    baseCollectionPath: "/c",
    collectionRegistryController
});
```

#### `useBuildModeController`

Manages the light/dark theme. While enabled it owns the page's theme: it puts
the `dark` class on `<html>`, follows `prefers-color-scheme` until the user
picks a mode, and remembers that pick in localStorage.

```typescript
const modeController = useBuildModeController();

modeController.mode;             // "light" | "dark"
modeController.setMode("dark");  // "light" | "dark" | "system" — "system" follows the OS again
```

`<Corabase>` builds one of these itself.

When the
component using it unmounts, it removes the `dark` class it added; a `dark`
class the page already had stays. Build your own
above `<Corabase>` only when components outside it need the mode too, and hand
it over with the [`modeController` prop](#styling), so there is one controller
and not two. `useBuildModeController({ enabled: false })` builds an inert
controller: it keeps `mode` in React state and touches no class, media query
or localStorage. When your app already owns the theme you do not need this
hook at all: pass your own controller as `modeController`.

#### `useBuildAdminModeController`

Toggles between Studio and Content modes:

```typescript
const adminModeController = useBuildAdminModeController();
// Provides: adminModeController.mode ("cms" | "studio")
```

### Scaffold Components

| Component | Description |
|-----------|-------------|
| `<Scaffold>` | Main layout container with responsive sidebar |
| `<AppBar>` | Top navigation bar with search, mode toggle, user menu |
| `<Drawer>` | Side navigation with collection list and view links |
| `<SideDialogs>` | Container for side panel entity editors |
| `<CorabaseRoutes>` | Route container that integrates with React Router |
| `<CorabaseRoute>` | Handles collection routes (`/c/*`) |
| `<ContentHomePage>` | Default home page showing collection cards |
| `<StudioHomePage>` | Studio mode home page with developer tools |

## Custom Views

Add top-level navigation views for dashboards, tools, or custom pages. An
`AppView` is a flat object — everything below sits at the top level, there is no
nested `admin` block:

```tsx
import type { AppView } from "@corabase/cms-types";

const views: AppView[] = [
    {
        slug: "dashboard",
        name: "Dashboard",
        icon: "LayoutDashboard",
        view: <MyDashboard/>
    },
    {
        slug: "settings",
        name: "App Settings",
        icon: "Settings",
        group: "Admin",
        // Register `settings/*` too, so the view can route inside itself.
        nestedRoutes: true,
        // Reachable by URL, but not listed in the drawer.
        hideFromNavigation: true,
        view: <AppSettings/>
    }
];
```

Hand them to `<CorabaseCMS>`, next to your customizations — that is the
component that registers navigation:

```tsx
<CorabaseCMS tableCustomizations={tableCustomizations} views={views}/>
```

| Field | |
|---|---|
| `slug` | the path it is reached at, under the admin root |
| `name` | the label in the drawer and on the home page |
| `view` | the element to render, or a `ComponentType` to render it lazily |
| `icon` | a [Lucide](https://lucide.dev/icons/) icon name, e.g. `"ShoppingCart"` — or any node |
| `group` | groups views together in the drawer; `"Admin"` and `"Settings"` sink to the bottom |
| `pinToBottom` | sinks the group to the bottom under any name — prefer it over the two magic strings |
| `nestedRoutes` | also registers `slug/*`, for a view with routes of its own |
| `hideFromNavigation` | keeps the route, drops the nav entry |
| `roles` | only users holding one of these roles see the view, or can reach it |
| `description` | Markdown, shown on the home-page card |

To put a view under **Studio** instead of the CMS, pass it to
[`<CorabaseStudio devViews>`](/docs/studio#adding-your-own-tool).

## Styling

Corabase uses **Tailwind CSS v4** and supports light/dark modes. Customize via:

- **CSS custom properties** — Override design tokens
- **`<Corabase modeController>`** — Hand Corabase your app's light/dark mode
- **Tailwind config** — Standard Tailwind customization

```css
/* Override design tokens */
:root {
    --font-sans: "Instrument Sans", sans-serif;
    --font-headers: "Instrument Sans", sans-serif;
    --font-mono: "JetBrains Mono", monospace;
}
```

### Light and dark mode

By default `<Corabase>` owns the page's theme: it puts the `dark` class on
`<html>`, follows `prefers-color-scheme` until the user picks a mode in the
admin, and remembers that pick in localStorage.

When `<Corabase>`
unmounts, it removes the `dark` class it added; a class the page already had
stays.

When your app
already has a theme, pass it as `modeController`. Corabase reads `mode` from it,
calls its `setMode` from its own theme toggle, and never touches `<html>`,
`prefers-color-scheme` or localStorage:

```tsx
import { useEffect, useMemo, useState } from "react";
import { Corabase, type ModeController } from "@corabase/app";

export function App() {
    const [mode, setMode] = useState<"light" | "dark">("light");
    const modeController = useMemo<ModeController>(() => ({
        mode,
        setMode: (next) => setMode(next === "dark" ? "dark" : "light")
    }), [mode]);

    // Your app applies the mode, as it does for the rest of the page.
    useEffect(() => {
        document.documentElement.classList.toggle("dark", mode === "dark");
    }, [mode]);

    return (
        <Corabase client={client} modeController={modeController}>
            <MyAdmin/>
        </Corabase>
    );
}
```

The scaffold's CSS styles dark mode under any element with the `dark` class
(`@custom-variant dark (&:where(.dark, .dark *))`). Side panels, dialogs and
menus render in a portal on `<body>`, so put the class on `<html>` or `<body>`
rather than on a wrapper around `<Corabase>`.

Wrapping `<Corabase>` in a `ModeControllerProvider` does not do this:
`<Corabase>` provides a controller of its own inside it.

## Next Steps

- **[customizeTable](/docs/frontend/customize-table)** — Every option of a table's collection
- **[Custom Fields](/docs/frontend/custom-fields)** — Build custom form fields
- **[Entity Views](/docs/frontend/entity-views)** — Add tabs to entity editors
- **[View Modes](/docs/frontend/view-modes)** — List, Table, Cards, Kanban
- **[Translations](/docs/frontend/i18n)** — Change any string, or add a language
- **[Plugins](/docs/plugins)** — Extend the framework
