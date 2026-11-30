# @corabase/studio

Developer tools layer for [Corabase](https://corabase.dev), the open-source Postgres BaaS — provides 11 lazy-loaded tools (SQL Console, JS Console, RLS Editor, Storage, Cron Jobs, Schema Visualizer, Branches, Backups, API Explorer, Logs Explorer, API Keys) plus a customizable home page.

## Installation

```bash
pnpm add @corabase/studio
```

ESM-only: `"type": "module"` with no CommonJS build, so it is loaded with
`import`. It needs Node `>=22.22.0` (its `engines` floor), where `require()`
of it resolves too: Node has supported `require(esm)` since 22.12.

### Peer Dependencies

- `react` ^19.2.7
- `react-dom` ^19.2.7
- `react-router` ^8.3.0
- `@corabase/cms` (optional)

## What This Package Does

`@corabase/studio` registers a set of developer tools into the Corabase CMS. The `<CorabaseStudio>` component renders nothing visible — it declaratively registers tool views into the Corabase registry. Each tool (Monaco-based editors, xyflow graph, etc.) is lazy-loaded so it stays out of the initial bundle.

## Available Tools

| Slug | Name | Group | Description |
|---|---|---|---|
| `sql` | SQL Console | Database | Execute raw SQL queries |
| `js` | JS Console | Compute | Run JavaScript in a live sandbox |
| `rls` | RLS Policies | Database | Configure Row Level Security |
| `storage` | Storage | Storage | Browse and manage files |
| `cron` | Cron Jobs | Compute | Monitor scheduled tasks |
| `schema-visualizer` | Schema Visualizer | Database | Interactive database ERD |
| `branches` | Branches | Database | Create and manage database branches |
| `backups` | Backups | Database | Download database backups |
| `api` | API Explorer | API | Interactive API docs and testing |
| `logs` | Logs Explorer | Database | Real-time system and query logs |
| `api-keys` | API Keys | Access Control | Create and manage scoped API keys |

All 11 tools are enabled by default. A table declared with `defineTable` in `backend/schema/` is edited in code; in development, the RLS editor saves the table's policies into that file.

## Key Exports

| Export | Type | Description |
|---|---|---|
| `CorabaseStudio` | Component | Main entry point — registers tools into the Corabase registry |
| `StudioHomePage` | Component | Default home page with tool cards and SDK quick-start snippet |
| `StudioBridgeProvider` | Component | Re-exported from `@corabase/app` |
| `StudioBridgeContext` | Context | Re-exported from `@corabase/app` |
| `useStudioCollectionRegistry` | Hook | Access the collection registry |
| `useStudioSidePanelController` | Hook | Control the side entity panel |
| `useStudioUrlController` | Hook | URL state management |
| `useStudioNavigationState` | Hook | Navigation state |
| `useStudioBreadcrumbs` | Hook | Breadcrumb management |
| `StudioBridge` | Type | Bridge interface type |
| `BreadcrumbEntry` | Type | Single breadcrumb item |
| `BreadcrumbsController` | Type | Breadcrumb controller interface |

Individual tools (e.g. `SQLEditor`, `SchemaVisualizer`) are **not** exported —
not from the barrel, and not by path either. `@corabase/studio` exports `.`
and nothing else, so a deep import fails at resolution with
`ERR_PACKAGE_PATH_NOT_EXPORTED`.

That is the point: `CorabaseStudio` registers a route per tool and fetches its
chunk when the route is opened, and an importable `SQLEditor` would put Monaco
in the initial bundle of anyone who reached for it. To add a tool of your own
beside them, pass an `AppView` to `<CorabaseStudio devViews>`.

## Quick Start

```tsx
import { CorabaseStudio } from "@corabase/studio";

// Inside your Corabase app — enable all 11 tools (default)
<CorabaseStudio />

// Or pick specific tools
<CorabaseStudio tools={["sql", "rls", "storage", "api"]} />

// Custom home page
<CorabaseStudio homePage={<MyCustomHomePage />} />
```

### StudioHomePage Props

| Prop | Type | Description |
|---|---|---|
| `additionalActions` | `ReactNode` | Extra actions in the top-right area |
| `additionalChildrenStart` | `ReactNode` | Content before the tool grid |
| `additionalChildrenEnd` | `ReactNode` | Content after the tool grid |
| `sections` | `HomePageSection[]` | Extra sections appended to the page |
| `hiddenGroups` | `string[]` | Groups to hide from the home page |

## Related Packages

- `@corabase/app` — Bridge, registry, and navigation primitives
- `@corabase/ui` — Component library used by Studio tools
- `@corabase/cms` — The CMS layer (optional peer dep)
- `@corabase/types` — Shared type definitions
