# @rebasepro/ui

React component library and design system for the Corabase ecosystem. Built on Radix UI primitives, Tailwind CSS, and lucide-react icons.

## Installation

```bash
pnpm add @rebasepro/ui
```

ESM-only: `"type": "module"` with no CommonJS build, so it is loaded with
`import`. It needs Node `>=22.22.0` (its `engines` floor), where `require()`
of it resolves too: Node has supported `require(esm)` since 22.12.

### Peer Dependencies

- `react` ^19.2.7
- `react-dom` ^19.2.7

## What This Package Does

`@rebasepro/ui` provides all the shared UI primitives used across Corabase packages (`@rebasepro/studio`, `@rebasepro/cms`, etc.). It wraps Radix UI components with Corabase's design tokens and Tailwind styling, and re-exports lucide-react icons so other packages don't need direct icon dependencies.

Import the stylesheet in your app:

```typescript
import "@rebasepro/ui/index.css";
```

## Key Exports

### Components

| Component | Description |
|---|---|
| `Alert` | Status messages and notifications |
| `Autocomplete` | Text input with suggestions |
| `Avatar` | User avatar display |
| `Badge` | Small status indicator |
| `BooleanSwitch` / `BooleanSwitchWithLabel` | Toggle switch |
| `Button` / `IconButton` / `LoadingButton` | Action buttons |
| `Card` | Content container card |
| `CenteredView` | Horizontally/vertically centered layout |
| `Checkbox` | Checkbox input (Radix) |
| `Chip` / `FilterChip` | Tag-like chips |
| `CircularProgress` / `CircularProgressCenter` | Loading spinners |
| `Collapse` | Collapsible content (Radix) |
| `ColorPicker` | Color selection input |
| `Container` | Max-width content wrapper |
| `DateTimeField` | Date/time picker input |
| `DebouncedTextField` | Text field with debounced onChange |
| `Dialog` / `DialogTitle` / `DialogContent` / `DialogActions` | Modal dialogs (Radix) |
| `ErrorBoundary` | React error boundary |
| `ExpandablePanel` | Expandable/collapsible panel |
| `FileUpload` | Drag-and-drop file upload (react-dropzone) |
| `InputLabel` / `InfoLabel` / `Label` | Form labels |
| `Markdown` | Markdown renderer (markdown-it) |
| `Menu` / `Menubar` | Dropdown and menu bar (Radix) |
| `MultiSelect` | Multi-value select input |
| `Paper` | Elevated surface |
| `Popover` | Popover overlay (Radix) |
| `RadioGroup` | Radio button group (Radix) |
| `ResizablePanels` | Resizable split panes |
| `SearchBar` | Search input with icon |
| `Select` | Single-value select (Radix) |
| `Separator` | Visual divider (Radix) |
| `Sheet` | Slide-out panel |
| `Skeleton` | Loading placeholder |
| `Slider` | Range slider (Radix) |
| `Table` / `VirtualTable` | Data tables (VirtualTable uses react-window) |
| `Tabs` | Tab navigation (Radix) |
| `TextareaAutosize` | Auto-resizing textarea |
| `TextField` | Text input field |
| `ToggleButtonGroup` | Segmented toggle buttons |
| `Tooltip` | Hover tooltip (Radix) |
| `Typography` | Text with variant styling |

### Re-exported Radix Primitives

```typescript
import { Portal, PopoverPrimitive, Slot } from "@rebasepro/ui";
```

### Style Mixins

Tailwind class-string constants for consistent styling:

| Export | Description |
|---|---|
| `focusedClasses` | Ring styles for focused elements |
| `fieldBackgroundMixin` | Standard field background |
| `fieldBackgroundHoverMixin` | Hover state for fields |
| `defaultBorderMixin` | Default border color |
| `paperMixin` | Paper/card surface style |
| `cardMixin` / `cardClickableMixin` / `cardSelectedMixin` | Card variants |

### Utilities

| Export | Description |
|---|---|
| `cls(...)` | Class name merge utility (wraps `clsx`) |
| `debounce` | Debounce function |
| `CHIP_COLORS` | Color schemes for chips |

### Hooks

| Hook | Description |
|---|---|
| `useInjectStyles` | Inject CSS into the document head |
| `useOutsideAlerter` | Detect clicks outside a ref |
| `useDebouncedCallback` | Debounced callback hook |
| `useDebounceCallback` | Callback debounce variant |
| `useDebounceValue` | Debounced value hook |
| `PortalContainerProvider` / `usePortalContainer` | Set, and read, the container portals render into |

### Icons

Exports 139 icon components — 137 re-exported from lucide-react (e.g. `ArrowRightIcon`, `SearchIcon`, `PlusIcon`), plus `GitHubIcon` and `HandleIcon` — along with `iconKeys` and `coolIconKeys`.

To render an icon whose name is only known at runtime, use `<LucideIconByName name="ShoppingCart" />` (or `loadLucideIcons()` / `useLucideIcons()` for the map itself). The full `icons` map is still re-exported as `lucideIcons`, but reach for it last: it holds a reference to every icon in the library, so importing it pulls the whole 822 kB set into whatever chunk you import it from, and no tree-shaking helps. Nothing in this package imports it, so it costs nothing unless you ask for it.

## Quick Start

```tsx
import { Button, TextField, Typography, cls } from "@rebasepro/ui";
import { SearchIcon } from "@rebasepro/ui";
import "@rebasepro/ui/index.css";

function MyForm() {
    return (
        <div className={cls("flex flex-col gap-4 p-4")}>
            <Typography variant="h6">Search</Typography>
            <TextField placeholder="Type to search..." />
            <Button variant="filled">
                <SearchIcon size={16} />
                Search
            </Button>
        </div>
    );
}
```

## Related Packages

- `@rebasepro/studio` — Dev tools layer (depends on this package)
- `@rebasepro/cms` — CMS layer (depends on this package)
- `@rebasepro/app` — Core framework (uses this for shared UI)
