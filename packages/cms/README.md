# @corabase/cms

CMS frontend — content management views, forms, routing, and data import/export for [Corabase](https://corabase.dev), the open-source Postgres BaaS.

## Installation

```bash
pnpm add @corabase/cms
```

ESM-only: `"type": "module"` with no CommonJS build, so it is loaded with
`import`. It needs Node `>=22.22.0` (its `engines` floor), where `require()`
of it resolves too: Node has supported `require(esm)` since 22.12.

**Peer dependencies:** `react ^19.2.7`, `react-dom ^19.2.7`, `react-router ^8.3.0`

## What This Package Does

`@corabase/cms` is the complete CMS layer of Corabase. It renders every table the backend serves at `GET /api/schema/tables` with no configuration, changed per table by `customizeTable` (in a project's `frontend/src/cms/`), and Firestore collections passed as `externalCollections`. It provides the admin panel UI — table/card views, entity editing forms, side-panel navigation, data import/export (CSV, JSON, Excel), and the app shell with auth gating, routing, and drawer layout. It sits on top of `@corabase/app` (runtime hooks/providers) and `@corabase/ui` (design system components).

## Key Exports

### App Shell & Layout

| Export | Description |
|---|---|
| `CorabaseCMS` | Declares the CMS into the registry: `tableCustomizations`, `externalCollections`, `tables` (embedding and tests), `views`, `homePage`, `entityViews`, `collectionViews`, `entityActions`, `collectionEditor`, `navigationGroupMappings`, `basePath`. Renders nothing; it sits inside `<Corabase>` |
| `CorabaseShell` | Composes `CorabaseAuthGate`, `CorabaseNavigation`, `CorabaseRouteDefs` and `CorabaseLayout` with sensible defaults |
| `CorabaseAuthGate` | Auth-gated wrapper — shows login or the CMS based on session state |
| `CorabaseNavigation` | Renders the sidebar navigation from resolved collections/views |
| `CorabaseLayout` | Main content layout (header + body area) |
| `CorabaseRouteDefs` | Route definitions for react-router integration |
| `Scaffold` | Page-level layout wrapper (header, content, footer) |
| `AppBar` | Top application bar |
| `Drawer` / `DefaultDrawer` | Sidebar drawer components |
| `DrawerFooterActions` | Footer action buttons inside the drawer |
| `SideDialogs` | Stacked side-panel dialog system |
| `AdminModeSyncer` | Syncs the admin mode (`"cms"` \| `"studio"`) with the current route |
| `CollectionPanel` | Standalone collection browser panel — a served table by its slug (`collection="posts"`), or an external collection as a value, anywhere under `<Corabase>` and a router |
| `RecordForm` | One record's form, loaded by `id` (or new without one) and saved through `<Corabase>`'s data layer, with `onSaved` and `onClose` |
| `CollectionsProvider` | The minimal scope for those two in a page of your own app: a registry of the served tables (with your `tableCustomizations`) and your `externalCollections`, and the side panels records open in. No `CorabaseCMS`, `CorabaseNavigation` or `CorabaseShell` needed; any React Router router |

### Entity & Collection Views

| Export | Description |
|---|---|
| `EntityViewBinding` | Full entity detail/edit view |
| `CollectionViewBinding` | Primary collection list view (table + toolbar) |
| `CollectionTableBinding` | Virtualized spreadsheet table for a collection |
| `CollectionCardViewBinding` | Card/grid layout for a collection |
| `EntityCardBinding` | Individual entity card |
| `CollectionViewActions` | Toolbar actions (filters, search, create) |
| `CollectionRowActions` | Per-row action buttons |
| `SelectionTableBinding` | Table for multi-entity selection dialogs |
| `SelectableTable` | Generic selectable table component |
| `EntityPreviewBinding` | Compact entity preview widget |
| `VirtualTableInput` | Inline-edit input rendered inside the virtual table |
| `ArrayContainer` | Renders array/repeated property fields |
| `ReferenceWidget` | Reference (foreign key) picker widget |

### Entity Actions

| Export | Description |
|---|---|
| `editEntityAction` | Built-in action to open an entity for editing |
| `copyEntityAction` | Built-in action to duplicate an entity |
| `deleteEntityAction` | Built-in action to delete an entity |
| `resetPasswordAction` | Action to reset a user's password |

### Hooks

| Export | Description |
|---|---|
| `useApp` | Access the app-level context (navigation, mode, config) |
| `useSidePanel` | Open/close entity side panels programmatically |
| `useSelectionDialog` | Open a dialog that picks rows from a collection, handing them back as the server sends them |
| `useSelectionController` | A selection of a collection's rows you hold, by id, for `admin.selectionController` |
| `useHistory` | Entity change history and version revert |
| `useBreadcrumbsController` | Breadcrumb navigation state |
| `useAdminContext` | Access the admin-level context |
| `useResolvedNavigationFrom` | Resolve navigation tree from collection configs |

### Data Import/Export

All exports from `./data_import` and `./data_export` — utilities for importing CSV/JSON/Excel data with field mapping, and exporting collection data in multiple formats.

### Schema editing

All exports from `./collection_editor` — the controller the Studio's RLS editor saves through: an edit is split into `TablePatch` edits, which the server's schema editor writes into `backend/schema` after a plan → confirm → apply step, and UI preferences, which go to `/api/admin/ui-config`. The plan/apply dialog is its own entry point, so it stays out of the eager bundle:

```ts
import { SchemaChangeDialog } from "@corabase/cms/collection_editor_ui";
```

The visual collection editor (the Studio's "Collections" tool) was removed: a table's schema lives in `backend/schema`.

### Rich Text Editor (`RichTextEditor`)

A full-featured WYSIWYG editor built on ProseMirror with support for **Markdown**, **JSON** (ProseMirror document tree), and **HTML** output formats. Includes slash commands, bubble menus, image uploads, tables, AI completions, and a raw Markdown toggle.

Type exports only from the main entry point (`RichTextEditorProps`, `JSONContent`, `EditorAIController`). The full ProseMirror editor is a heavy import (~300 KB) and available as a separate entry point:

```ts
import { RichTextEditor } from "@corabase/cms/editor";
```

### Utilities

| Export | Description |
|---|---|
| `getFieldConfig` / `getDefaultFieldConfig` | Resolve field config for a property type |
| `getIconForWidget` / `getIconForProperty` | Get the display icon for a property or widget |
| `getPropertyInPath` / `getResolvedPropertyInPath` | Navigate nested property paths |
| `getPropertiesWithPropertiesOrder` | Apply display ordering to properties |
| `getEntityPreviewKeys` / `getEntityTitlePropertyKey` | Determine preview/title fields |
| `isReferenceProperty` / `isRelationProperty` | Property type guards |
| `mergeEntityActions` / `resolveEntityAction` / `resolveEntityView` | Action & view resolution |
| Path helpers | `addInitialSlash`, `removeInitialSlash`, `removeTrailingSlash`, etc. |

## Quick Start

`<CorabaseCMS>` renders nothing on its own: it declares the CMS to the `<Corabase>`
it sits inside, and `<CorabaseShell>` renders it.

```tsx
import { Corabase, CorabaseAuth } from "@corabase/app";
import { CorabaseCMS, CorabaseShell } from "@corabase/cms";

function App() {
    return (
        <Corabase client={client} authController={authController}>
            <CorabaseAuth />
            <CorabaseCMS tableCustomizations={[/* customizeTable(...) results */]} />
            <CorabaseShell title="Corabase" />
        </Corabase>
    );
}
```

## Related Packages

- [`@corabase/app`](../app) — Runtime hooks, providers, auth components, and context
- [`@corabase/ui`](../ui) — Design system components (buttons, dialogs, inputs, etc.)
- [`@corabase/common`](../common) — Shared utilities, the schema compiler, query builder
- [`@corabase/types`](../types) — TypeScript type definitions
- [`@corabase/forms`](../forms) — Form state management
- [`@corabase/inference`](../inference) — Infer fields from sample data (the "create from a file" import)
