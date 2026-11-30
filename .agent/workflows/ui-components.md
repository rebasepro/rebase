---
description: Rules for creating UI components in the Corabase codebase
---

## Visual Cohesion Rules

1. **Always use the `@rebasepro/ui` kit** for all UI components. Before creating any new component, check what is available in `packages/ui/src/components/`. Available components include:
   - `Card`, `Paper`, `Container`, `CenteredView`
   - `Typography`, `Markdown`
   - `Button`, `IconButton`, `LoadingButton`
   - `TextField`, `DebouncedTextField`, `TextareaAutosize`
   - `Select`, `MultiSelect`, `Autocomplete`
   - `Dialog`, `DialogTitle`, `DialogContent`, `DialogActions`
   - `Table`, `TableHeader`, `TableBody`, `TableRow`, `TableCell`
   - `Tabs`, `Chip`, `Badge`, `Label`, `InfoLabel`
   - `Checkbox`, `BooleanSwitch`, `RadioGroup`, `Slider`
   - `Menu`, `Menubar`, `MenuItem`, `Popover`, `Sheet`
   - `Tooltip`, `Skeleton`, `CircularProgress`, `Separator`
   - `Avatar`, `Alert`, `Collapse`, `ExpandablePanel`
   - `SearchBar`, `DateTimeField`, `ColorPicker`, `FileUpload`
   - Icons from `@rebasepro/ui`. These are Lucide names with an `Icon` suffix — `PlusIcon`, `Trash2Icon`, `ArrowRightIcon`, `SearchIcon` — not Material names. If you are unsure, grep `packages/ui/src/icons/` rather than guessing a name that reads plausibly.

2. **Never use `as any`** in TypeScript code. Use proper typing or explicit type narrowing instead.

3. **Follow existing patterns**: `UIReferenceView` (`packages/app/src/debug/UIReferenceView.tsx`, served at `/debug/ui`) is the design source of truth for the kit. For layout, read `ContentHomePage`, `StudioHomePage` or `NavigationCardBinding` and follow how they compose kit components. Every component exported from `packages/ui/src/components` is shown there with its states (`ui-reference/ComponentSections.tsx` holds the overlays, disclosure, extra form controls and data display); `packages/app/test/ui_reference_coverage.test.ts` fails when a new kit component is not. `Autocomplete` is pointer-only and not portalled — prefer `Select`/`MultiSelect`.

4. **Use `cls()` from `@rebasepro/ui`** for conditional class merging instead of template literals.

5. **Use `Typography`** for all text rendering — never use raw `<h1>`, `<p>`, `<span>` for visible UI text.

---

## Design Token Rules (MANDATORY — NO EXCEPTIONS)

1. **All borders MUST use `defaultBorderMixin`** from `@rebasepro/ui` — the package barrel, not a `@rebasepro/ui/styles` subpath, which is not in the package's `exports` map and would not resolve for an installed consumer. NEVER hardcode border colors. Import and apply via `cls()`.

2. **A surface is named by role, never by a numbered pair.** Backgrounds use the semantic surface tokens from `@rebasepro/ui/theme.css`: `bg-surface-frame` (drawer, rail, app bar), `bg-surface-sheet` (the content area), `bg-surface-card` (cards, dialogs, menus, rows), `bg-surface-raised` (neutral buttons, chips, tiles), `bg-surface-lifted` (the active segment on a track), `bg-surface-field` (inputs and other inset regions), and the alpha interaction fills `hover:bg-surface-hover` / `bg-surface-active` on transparent things, `hover:bg-surface-card-hover` / `hover:bg-surface-raised-hover` on solid ones. Borders are `border-hairline` (objects on a surface) or `border-hairline-strong` (floating surfaces). NEVER write `bg-white dark:bg-surface-900` or any other light/dark pair, and NEVER paint a background with `surface-accent-*` — the theme decides the value, the component says what the surface is. See `packages/ui/DESIGN.md` for the ladder and the two rules behind it.

   - **Hue is information, never decoration.** The chrome is monochrome. A colour may be a dot, an icon, a 1px outline, or a low-alpha tint behind hue-coloured text; it is never a filled control, except the ONE `color="primary"` filled `Button` a screen has for its main action. Every other button is `neutral`. `Chip` with a colour scheme is tinted by default (`variant="filled"` only for a swatch), `BooleanSwitch` is on = primary, and a list shows state as a dot before the word, not a badge. Button labels are sentence case at weight 500 (`typography-button`); never add `uppercase`, `font-semibold` or `tracking-wide` to a control label.

   - **Shape.** Use the radius utilities, never a pixel value: `rounded-md` (chip, tile, well, segment), `rounded-lg` (control, row highlight, menu, folder tab, segmented track), `rounded-xl` (card, sheet, dialog); their values live in `theme.css` (6 / 9 / 13) and sit between Tailwind's defaults and the reference on purpose. Only search fields, the switch and avatars are `rounded-full`. A list row has NO fill of its own — only the hovered, selected or open row takes an alpha highlight. Tabs on a record or an editor sidebar are `variant="boxy"` folder tabs; never add dividers, underlines or a coloured edge bar to mark a selected tab or row.

   - **Lines.** A hairline marks an object, never a region. Do not put a `border-b` under a toolbar, an identity bar or a header band that sits on the sheet, nor a `border-l`/`border-r` between two regions that already differ by a surface step (the form rail, the split list). The lines that stay hold something up: the sheet edge, the tab strip a folder tab sits on, a table or list header's rule.

   - **Fields.** A field is a filled box with no visible edge (the FireCMS field): `fieldBackgroundMixin` is `bg-surface-field` plus a *transparent* 1px border, which keeps every measured height and lets an error recolour the border without shifting the layout. Never add `border-hairline` to a field, and never override the fill.

   - **Form density.** Record-form fields are `size="large"` — the entity form passes it and the bindings default to it. The one-line controls (text, number, date, switch, single select, a one-line read-only value) carry their label INSIDE the box: 64px plus the 1px border, a 16px value. A multi-select, uploads, markdown, relations and custom editors keep a label above (`FieldBlock`: 13px medium, primary ink, 14px muted type icon) over a 48px box. `labelsInsideControl` in `packages/cms/src/form/label_placement.ts` decides; keep it in step with the bindings. Helper text is `caption` (11px), under the box. Outside the form the kit's `Select` also draws its `label` inside the box, at a labelled `TextField`'s height, at every size but `smallest` (`labelPlacement="above"` opts out); `MultiSelect` labels above.

3. **No gradients on icons or fallback placeholders** unless the design explicitly calls for it.

4. **Let text fill its container naturally**. Use `truncate` for overflow. Do NOT hardcode `max-w-[Npx]` on text elements.

5. **Interactive controls must always be visible**. Never hide checkboxes, toggles, or action buttons behind hover states. The one exception is a collection table cell's opener (`TableCellOpener`): the chevron, calendar or expand icon a cell reveals on hover and keeps shown while selected. The cell itself is the control there — it looks the same at rest and selected, and Enter opens its editor — and one opener per row per column would bury the values.

---

## Keyboard Ownership (MANDATORY)

One keystroke, several listeners: the split view closes the record on Escape, the inspector closes itself, every dropdown and dialog closes itself. The rule that decides who acts:

1. **A handler that acts on a key calls `event.preventDefault()`.** Every kit overlay (`Dialog`, `Sheet`, `Popover`, `Menu`, `Select`, `MultiSelect`) is a Radix layer and already does this for the Escape that closes it.
2. **A global key handler** (a `keydown` listener on `window` or `document`) **checks `isKeyHandled(event)` from `@rebasepro/ui` first, and returns if it is true.** It also covers an IME composition in progress.
3. **Global handlers listen in the bubble phase.** Radix layers listen on `document` in the capture phase, so they have run before any bubble listener — whatever mounted first. A capture listener added before a layer opened runs ahead of it and cannot see its claim. Only a layer of your own, sitting above everything while it is open, belongs in the capture phase, and it must call `preventDefault()` when it acts.
4. **Never ask the DOM whether an overlay is open** (`document.querySelector('[role="dialog"][data-state="open"]')`). A menu is `role="menu"`, a select list `role="listbox"`, and the list is never finished. For shortcuts other than Escape, ask where focus is: a key whose target is inside a dialog, menu or list belongs to that layer.

## Dialogs

- A `Dialog` or `Sheet` focuses its own container when it opens (pass `initialFocus` to focus a field instead) and returns focus to its opener when it closes. Do not add `autoFocus` to the first field to compensate.
- A click on the backdrop does **not** close a dialog by default: a record or form dialog holds work. A picker — a dialog whose only job is to choose something, where closing loses nothing — passes `dismissOnBackdrop`. Give every dialog an `onOpenChange` so Escape closes it.

---

## Responsive Layout Rules (MANDATORY)

1. **Container-aware, not viewport-aware**: Use `ResizeObserver` on the actual container, NOT media queries, for adaptive layout. This ensures correct behavior inside split panels, side panels, and nested layouts.

2. **Refs that observers depend on MUST render unconditionally**. If a component uses `ResizeObserver`, `IntersectionObserver`, or any ref-dependent effect, the element carrying the `ref` MUST NOT be inside a conditional return. Loading, empty, and error states go INSIDE the always-rendered container.

3. **One component, adaptive rendering**: Prefer a single component that adapts to its container width over separate "compact" and "full" variants. This prevents feature drift and keeps the codebase DRY.

---

## Mobile / Small Screen Rules (MANDATORY)

1. **Master-detail views on small screens**: When space is insufficient for side-by-side panels:
   - If an item IS selected, show the **detail/form view**.
   - If NO item is selected, show the **list**.
   - NEVER show only the list when the user has selected something.

2. **Back navigation**: Escape or a back action from the detail view should return to the list.

---

## View Mode Icon Conventions

Each collection view mode has a standard icon from Lucide. When building view switchers or navigation, use these mappings consistently:

| View Mode | Lucide Icon | Notes |
|-----------|-------------|-------|
| `table` | `Table` | Default tabular view |
| `cards` | `LayoutGrid` | Grid of cards |
| `kanban` | `Kanban` | Board with columns |
| `list` | `List` | Compact list view |

---

## Agent Enforcement Rules (MANDATORY)

1. **UI Kit First**: The `@rebasepro/ui` component library is the single source of truth for all UI elements. When writing new code, **always** use the UI kit component if one exists. Never introduce a raw HTML element (`<table>`, `<input>`, `<label>`, `<h1>`–`<h6>`, etc.) when a kit equivalent is available.

2. **Proactive Notification**: When performing **any** task (bug fix, feature, refactor), if you encounter an existing file that uses a raw HTML element or hand-rolled styled component where a `@rebasepro/ui` equivalent exists, **immediately tell the user**. Do NOT silently fix it — describe the violation and which kit component should replace it, then let the user decide.

3. **Common Replacements Reference**:
   | Raw / Legacy | UI Kit Replacement |
   |--------------|--------------------|
   | `<input type="radio">` | `RadioGroup` |
   | `<input type="checkbox">` | `Checkbox` |
   | `<label>` | `Label` / `InputLabel` |
   | `<table>`, `<tr>`, `<td>`, `<th>` | `Table`, `TableHeader`, `TableRow`, `TableCell` |
   | `<h1>`–`<h6>`, `<p>`, `<span>` (for text) | `Typography` |
   | Hand-rolled alert/banner div | `Alert` |
   | Hand-rolled badge/pill span | `Badge` / `Chip` |
   | Hardcoded `border-gray-*` | `defaultBorderMixin` |
   | Hardcoded `text-gray-*` / `text-slate-*` | `Typography`'s `color`, or the text tokens `text-text-primary dark:text-text-primary-dark` / `text-text-secondary dark:text-text-secondary-dark` |

