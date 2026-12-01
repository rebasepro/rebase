
import {
    ArrowRightToLineIcon,
    CheckIcon,
    ChevronDownIcon,
    Chip,
    CircularProgress,
    cls,
    defaultBorderMixin,
    fieldBackgroundDisabledMixin,
    fieldBackgroundHoverMixin,
    fieldBackgroundInvisibleMixin,
    fieldBackgroundMixin,
    focusedDisabled,
    IconButton,
    iconSize,
    PlusIcon,
    PopoverPrimitive,
    SearchIcon,
    Separator,
    Tooltip,
    usePortalContainer,
    XIcon
} from "@corabase/ui";
import * as React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Command as CommandPrimitive } from "cmdk";
import { FilterValues } from "@corabase/types";
import { Relation, getCollectionDataPath, EntityRelation, normalizeToEntityRelation, Entity } from "@corabase/cms-types";
import { EntityPreviewBindingData } from "./EntityPreviewBinding";
import { PropertyPreview } from "../preview";
import { PickerTrigger } from "./PickerTrigger";
import { getEntityImagePreviewPropertyKey, getTitlePropertyKey, useData, usePermissions, useRelationSelector, useTranslation } from "@corabase/app";
import { getValueInPath } from "@corabase/utils";
import { useSidePanel } from "../hooks/useSidePanel";
import { findEntitiesByIds } from "../util/find_entities_by_ids";
import { entityOfRow } from "@corabase/app";

/** Whether an authored relation yields many rows. Derived from its kind. */
function relationCardinality(relation: { kind?: string; cardinality?: string } | undefined): "one" | "many" | undefined {
    if (!relation) return undefined;
    if (relation.kind === "via") return relation.cardinality as "one" | "many" | undefined;
    if (relation.kind === "hasMany" || relation.kind === "manyToMany") return "many";
    if (relation.kind === "belongsTo" || relation.kind === "hasOne") return "one";
    return relation.cardinality as "one" | "many" | undefined;
}


export interface RelationItem {
    id: string | number;
    label: string;
    description?: string;
    data?: Entity;
    relation: EntityRelation;
}

export interface RelationSelectorProps {
    className?: string;
    name?: string;
    id?: string;
    value?: EntityRelation | EntityRelation[] | null;
    /** Callback returning selected EntityRelation(s) */

    onValueChange?: (updatedValue: EntityRelation | EntityRelation[] | undefined) => void;
    placeholder?: React.ReactNode;
    /**
     * `large` is the form's size and is on the shared 28/32/40/48 control
     * scale, so a relation picker lines up with the text field beside it.
     *
     * `small` and `medium` predate that scale (42 and 56) and are kept as they
     * are because the filter row is built around them. A table cell passes
     * `triggerContent` instead, and has no size of its own.
     */
    size?: "small" | "medium" | "large";
    useChips?: boolean;
    disabled?: boolean;
    invisible?: boolean;

    relation: Relation;
    /**
     * Whether the selector picks many rows or one.
     *
     * Defaults to what the relation implies — a `hasMany` or `manyToMany`
     * picks many — which is right wherever the selector *edits* the relation,
     * because there the cardinality is the shape of the stored value.
     *
     * A filter is the case where it is not. `tags == <one tag>` asks a single
     * question about a to-many link, and the operator is what decides how many
     * values it takes. Deriving multiplicity from the relation there meant a
     * to-many relation could only ever emit a list, so the filter field had to
     * hide every single-value operator to avoid handing `==` an array.
     */
    multiple?: boolean;
    fixedFilter?: FilterValues<string>;
    pageSize?: number;
    emptyPlaceholder?: string;
    searchPlaceholder?: string;
    /** Shown in the open list when a search matched nothing. */
    noResultsText?: string;
    /**
     * Shown on the closed trigger when nothing is selected. Says only that the
     * field is empty — see the note by `resolvedPlaceholder` for why it cannot
     * say whether there is anything to pick.
     */
    emptyText?: string;
    /**
     * Shown in the open list when the target collection turned out to hold no
     * rows at all, as opposed to a search simply not matching. Defaults to a
     * sentence naming the target collection.
     */
    emptyCollectionText?: string;
    loadingText?: string;
    /**
     * Whether the list is open, for a caller that opens it from outside the
     * trigger — a table cell's opener. Every open and close the selector
     * makes itself is reported through `onOpenChange`, controlled or not.
     */
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    /**
     * Replaces everything the trigger draws — the value, the box, its padding
     * and the chevron — with this node. For a caller that frames the picker
     * itself: a table cell passes the preview it shows at rest, so the cell
     * looks the same whether the picker is mounted, closed or open.
     */
    triggerContent?: React.ReactNode;
    /**
     * Positions the list against this element instead of the trigger. A
     * table cell passes itself: the trigger inside it can be taller than the
     * cell that clips it, and the list belongs under what can be seen.
     */
    anchorRef?: React.RefObject<HTMLElement | null>;
    /**
     * Whether the open list offers to create a row in the target collection.
     * Defaults to `true`. The offer is shown only when the user could actually
     * insert into that collection — the same permission check the selection
     * dialog's "Add" button makes — so turning this off is for the cases where
     * creating is possible but not wanted, like a filter.
     */
    allowCreate?: boolean;
    /**
     * Compact ghost inspector rendering for narrow side rails (`FormRail`):
     * transparent trigger without permanent chevron, single-line preview for
     * single relations, and wrapping `Chip variant="dot"` pills for multi-relations.
     */
    inspector?: boolean;
}

export const RelationSelector = React.forwardRef<
    HTMLElement,
    RelationSelectorProps
>(
    (
        {
            value,
            size = "medium",
            onValueChange,
            invisible,
            disabled,
            placeholder,
            useChips = true,
            className,
            relation,
            multiple: multipleOverride,
            fixedFilter,
            pageSize,
            emptyPlaceholder,
            searchPlaceholder = "Search...",
            noResultsText = "No matches.",
            emptyText = "Select…",
            emptyCollectionText,
            loadingText = "Loading...",
            allowCreate = true,
            inspector = false,
            open: openProp,
            onOpenChange,
            triggerContent,
            anchorRef
        },
        ref
    ) => {

        const collection = relation.target();
        const dataPath = getCollectionDataPath(collection);
        const dataClient = useData();
        const sidePanelController = useSidePanel();
        const { canCreate } = usePermissions();
        const { t } = useTranslation();
        const contextPortalContainer = usePortalContainer();
        const multiple = multipleOverride ?? relationCardinality(relation) === "many";

        const [isPopoverOpen, setIsPopoverOpenState] = useState(false);
        const isPopoverOpenRef = useRef(false);
        // The list is only worth fetching once the picker has been opened. A
        // table cell mounts one of these per row, and the selected value is
        // resolved by its own effect below, not from the list. Latches on the
        // first open so a closed popover keeps its results.
        const [listRequested, setListRequested] = useState(false);
        const [selectedItems, setSelectedItems] = useState<RelationItem[]>([]);
        const [isLoadingSelectedItems, setIsLoadingSelectedItems] = useState(false);
        const [searchString, setSearchString] = useState<string>("");

        // Track IDs that were set via local user interaction (onItemClick / handleClear / handleRemoveItem).
        // When an incoming value change matches these IDs exactly, we skip async re-resolution.
        const localSelectionIdsRef = useRef<string | null>(null);
        // Entity of selected IDs captured when the popover opens.
        // Used to sort the dropdown list so selected items appear at the top.
        // Stays stable for the entire popover session so items don't jump around.
        const pinnedIdsRef = useRef<Set<string> | null>(null);

        const selectedItemsForPinRef = useRef<RelationItem[]>([]);
        selectedItemsForPinRef.current = selectedItems;
        const onOpenChangeRef = useRef(onOpenChange);
        onOpenChangeRef.current = onOpenChange;

        // Every open and close goes through here. Opening pins the current
        // selection to the top of the list for as long as it stays open, and
        // is what first requests the list at all.
        const setPopoverOpen = useCallback((next: boolean, notify = true) => {
            if (next) {
                // From the value as well as the resolved items: a picker a
                // table cell mounts already open has not resolved them yet.
                pinnedIdsRef.current = new Set([
                    ...selectedItemsForPinRef.current.map(i => String(i.id)),
                    ...relationsArrayRef.current.map(rel =>
                        String(typeof rel === "string" || typeof rel === "number" ? rel : rel.id))
                ]);
                setListRequested(true);
            } else {
                pinnedIdsRef.current = null;
            }
            const changed = isPopoverOpenRef.current !== next;
            isPopoverOpenRef.current = next;
            setIsPopoverOpenState(next);
            if (changed && notify) onOpenChangeRef.current?.(next);
        }, []);

        useEffect(() => {
            if (openProp === undefined || openProp === isPopoverOpenRef.current) return;
            if (openProp && disabled) {
                onOpenChangeRef.current?.(false);
                return;
            }
            setPopoverOpen(openProp, false);
        }, [openProp, disabled, setPopoverOpen]);

        const {
            items: availableItems,
            isLoading,
            hasMore,
            search,
            loadMore,
            entityToRelationItem
        } = useRelationSelector({
            path: dataPath,
            collection,
            fixedFilter,
            pageSize,
            enabled: listRequested
        });

        const scrollContainerRef = useRef<HTMLDivElement>(null);
        const sentinelRef = useRef<HTMLDivElement>(null);
        const observerRef = useRef<IntersectionObserver | null>(null);
        const localTriggerRef = useRef<HTMLElement | null>(null);

        const handleButtonRef = useCallback((node: HTMLElement | null) => {
            localTriggerRef.current = node;
            if (typeof ref === "function") {
                ref(node);
            } else if (ref) {
                ref.current = node;
            }
        }, [ref]);
        const contentRef = useRef<HTMLDivElement | null>(null);
        const searchInputRef = useRef<HTMLInputElement | null>(null);

        // Keep stable refs for dependencies used in the value-resolution effect
        // so the effect only re-fires when the actual `value` identity changes.
        const dataClientRef = useRef(dataClient);
        dataClientRef.current = dataClient;
        const entityToRelationItemRef = useRef(entityToRelationItem);
        entityToRelationItemRef.current = entityToRelationItem;
        const collectionSlugRef = useRef(collection.slug);
        collectionSlugRef.current = collection.slug;
        const collectionRef = useRef(collection);
        collectionRef.current = collection;

        // Stable ref to track which IDs we've already resolved
        const resolvedIdsRef = useRef<string>("");
        // Track whether we have resolved items (used for skip guard without adding to deps)
        const hasResolvedItemsRef = useRef(false);

        const selectedItemsRef = useRef(selectedItems);
        selectedItemsRef.current = selectedItems;

        // Normalize incoming values — plain { __type: "relation" } objects
        // from the server are converted to proper EntityRelation instances.
        const rawArray = !value ? [] : Array.isArray(value) ? value : [value];
        const relationsArray = rawArray.map(rel => {
            if (typeof rel === "string" || typeof rel === "number") return rel;
            return normalizeToEntityRelation(rel) ?? rel;
        });

        // Build a fingerprint of the incoming value's IDs
        const incomingIds = relationsArray
            .map(rel => {
                const isPrimitive = typeof rel === "string" || typeof rel === "number";
                return String(isPrimitive ? rel : (rel as EntityRelation).id);
            })
            .sort()
            .join(",");

        // CheckIcon if every relation already has embedded data
        const allHaveData = relationsArray.length > 0 && relationsArray.every(rel => {
            if (typeof rel === "string" || typeof rel === "number") return false;
            return !!(rel as EntityRelation)?.data;
        });

        const relationsArrayRef = useRef(relationsArray);
        relationsArrayRef.current = relationsArray;

        useEffect(() => {
            let active = true;
            const currentRelationsArray = relationsArrayRef.current;

            // If the IDs haven't changed and we already resolved them, skip entirely
            if (incomingIds === resolvedIdsRef.current && (allHaveData || hasResolvedItemsRef.current)) {
                return;
            }

            // FAST PATH: If the incoming IDs match what we just set locally via user interaction,
            // our selectedItems already have the correct data — no re-resolution needed.
            //
            // The fingerprint answers for one echo only, and is dropped on the
            // first incoming value whether it matches or not. Kept, it also
            // matched a *later* return to the same ids — pick A, discard to B,
            // undo back to A — and the chip went on showing B.
            const localSelectionIds = localSelectionIdsRef.current;
            localSelectionIdsRef.current = null;
            if (localSelectionIds !== null && incomingIds === localSelectionIds) {
                resolvedIdsRef.current = incomingIds;
                hasResolvedItemsRef.current = true;
                // Do NOT call setSelectedItems or setIsLoadingSelectedItems — they are already correct.
                return;
            }

            const currentSelected = selectedItemsRef.current;
            const currentSelectedMap = new Map(currentSelected.map(item => [String(item.id), item]));

            let allCovered = true;
            const newResolvedItems: RelationItem[] = [];
            const toRelationItem = entityToRelationItemRef.current;
            const slug = collectionSlugRef.current;

            for (const rel of currentRelationsArray) {
                const isPrimitive = typeof rel === "string" || typeof rel === "number";
                const relId = String(isPrimitive ? rel : (rel as EntityRelation).id);
                const hasEmbeddedData = !isPrimitive && !!(rel as EntityRelation).data;

                if (hasEmbeddedData) {
                    const r = rel as EntityRelation;
                    // admin wire format embeds relation data as { id, path, values };
                    // `EntityRelation.data` is typed as the open record the wire sends.
                    newResolvedItems.push(toRelationItem(r.data as unknown as Entity, r));
                } else if (currentSelectedMap.has(relId)) {
                    // We already have it in currentSelected
                    const existingItem = currentSelectedMap.get(relId)!;
                    newResolvedItems.push(existingItem);
                } else {
                    allCovered = false;
                    break;
                }
            }

            // FAST PATH: We have all necessary data embedded or in local cache
            if (allCovered) {
                setSelectedItems(newResolvedItems);
                hasResolvedItemsRef.current = true;
                resolvedIdsRef.current = incomingIds;
                setIsLoadingSelectedItems(false);
                return;
            }

            // SLOW PATH: fetch missing data — but don't show loading if popover is open
            // (user is actively interacting; showing a spinner is disruptive)
            if (!isPopoverOpenRef.current) {
                setIsLoadingSelectedItems(true);
            }
            const client = dataClientRef.current;
            const target = collectionRef.current;

            // The ids nothing above resolves, by the path they are read at:
            // one request per path (per 1,000 ids), not one per id.
            const unresolved = new Map<string, (string | number)[]>();
            for (const rel of currentRelationsArray) {
                const isPrimitive = typeof rel === "string" || typeof rel === "number";
                const relId = isPrimitive ? rel : (rel as EntityRelation).id;
                if (!isPrimitive && (rel as EntityRelation).data) continue;
                if (currentSelectedMap.has(String(relId))) continue;
                const path = isPrimitive ? slug : (rel as EntityRelation).path;
                unresolved.set(path, [...(unresolved.get(path) ?? []), relId]);
            }

            Promise.all(
                [...unresolved].map(async ([path, ids]): Promise<[string, Map<string, Entity>]> => {
                    try {
                        return [path, await findEntitiesByIds(client.table(path), target, ids)];
                    } catch (e) {
                        console.warn("RelationSelector: could not fetch the entities for relations", path, ids, e);
                        return [path, new Map()];
                    }
                })
            ).then(read => {
                const readByPath = new Map(read);
                return currentRelationsArray.map((rel) => {
                    const isPrimitive = typeof rel === "string" || typeof rel === "number";
                    const relId = isPrimitive ? rel : (rel as EntityRelation).id;
                    const path = isPrimitive ? slug : (rel as EntityRelation).path;
                    const relation = isPrimitive ? new EntityRelation(relId, path) : rel as EntityRelation;

                    if (!isPrimitive && (rel as EntityRelation).data) {
                        // admin wire format embeds relation data as { id, path, values };
                        // `EntityRelation.data` is typed as the open record the wire sends.
                        return toRelationItem((rel as EntityRelation).data as unknown as Entity, relation);
                    }
                    if (currentSelectedMap.has(String(relId))) {
                        return currentSelectedMap.get(String(relId))!;
                    }
                    const entity = readByPath.get(path)?.get(String(relId));
                    if (entity) return toRelationItem(entity, relation);
                    return { id: relId,
label: String(relId),
relation } as RelationItem;
                });
            }).then(resolved => {
                if (active) {
                    setSelectedItems(resolved);
                    setIsLoadingSelectedItems(false);
                    hasResolvedItemsRef.current = true;
                    resolvedIdsRef.current = incomingIds;
                }
            });

            return () => {
                active = false;
            };
        }, [incomingIds, allHaveData]);

        const sentinelCallbackRef = useCallback((node: HTMLDivElement | null) => {
            if (observerRef.current) {
                observerRef.current.disconnect();
                observerRef.current = null;
            }
            if (sentinelRef.current !== node) {
                (sentinelRef as React.MutableRefObject<HTMLDivElement | null>).current = node;
            }
            if (!node || !hasMore || isLoading || !loadMore) return;
            const observer = new IntersectionObserver(
                (entries) => {
                    const entry = entries[0];
                    if (entry.isIntersecting && hasMore && !isLoading) loadMore();
                },
                {
                    root: scrollContainerRef.current,
                    rootMargin: "20px",
                    threshold: 0
                }
            );
            observer.observe(node);
            observerRef.current = observer;
        }, [hasMore, isLoading, loadMore]);

        useEffect(() => () => {
            if (observerRef.current) observerRef.current.disconnect();
        }, []);

        // Enhanced scroll event listener specifically for dialog contexts
        useEffect(() => {
            const scrollContainer = scrollContainerRef.current;
            if (!scrollContainer || !hasMore || isLoading || !isPopoverOpen) return;

            const handleScroll = () => {
                const { scrollTop, scrollHeight, clientHeight } = scrollContainer;
                const isNearBottom = scrollTop + clientHeight >= scrollHeight - 100;

                if (isNearBottom && hasMore && !isLoading) {
                    loadMore();
                }
            };

            // Add scroll listener directly to the container
            scrollContainer.addEventListener("scroll", handleScroll, { passive: true });

            return () => {
                scrollContainer.removeEventListener("scroll", handleScroll);
            };
        }, [hasMore, isLoading, loadMore, isPopoverOpen]);

        const handleSearchChange = useCallback((newSearchString: string) => {
            setSearchString(newSearchString);
            search(newSearchString);
        }, [search]);

        const emitValueChange = useCallback((selected: RelationItem[]) => {
            if (multiple) onValueChange?.(selected.length ? selected.map(i => i.relation) : undefined);
            else onValueChange?.(selected[0]?.relation);
        }, [onValueChange, multiple]);

        // The picker can hand its selection over long after the render that
        // built the callback — a row created in the side panel arrives whenever
        // the person saves it — so the emitter is read from a ref rather than
        // captured.
        const emitValueChangeRef = useRef(emitValueChange);
        emitValueChangeRef.current = emitValueChange;

        // Helper: compute the "IDs fingerprint" for a set of RelationItems
        // so we can mark it in localSelectionIdsRef and skip re-resolution.
        const computeSelectionFingerprint = useCallback((items: RelationItem[]): string => {
            return items.map(i => String(i.id)).sort().join(",");
        }, []);

        const onItemClick = useCallback((item: RelationItem) => {
            let newSelected: RelationItem[];
            if (multiple) {
                const isSelected = selectedItems.some(v => String(v.id) === String(item.id));
                newSelected = isSelected
                    ? selectedItems.filter(v => String(v.id) !== String(item.id))
                    : [...selectedItems, item];
            } else {
                newSelected = [item];
                setPopoverOpen(false);
            }
            setSelectedItems(newSelected);
            // Mark this fingerprint so the resolution effect skips async work
            // when the parent echoes the same IDs back via props.
            localSelectionIdsRef.current = computeSelectionFingerprint(newSelected);
            emitValueChange(newSelected);
        }, [multiple, selectedItems, emitValueChange, computeSelectionFingerprint, setPopoverOpen]);

        const handleClear = useCallback(() => {
            setSelectedItems([]);
            localSelectionIdsRef.current = "";
            onValueChange?.(undefined);
        }, [onValueChange]);

        const handleRemoveItem = useCallback((itemToRemove: RelationItem) => {
            const newSelected = selectedItems.filter(v => String(v.id) !== String(itemToRemove.id));
            setSelectedItems(newSelected);
            localSelectionIdsRef.current = computeSelectionFingerprint(newSelected);
            emitValueChange(newSelected);
        }, [selectedItems, emitValueChange, computeSelectionFingerprint]);

        const handleRootOpenChange = useCallback((next: boolean) => {
            if (disabled) return;
            // We control open manually; only allow opening attempts from Radix (e.g. trigger press)
            if (next) setPopoverOpen(true);
            // Ignore close attempts here; outside click/Escape handled manually; single select closes explicitly on selection.
        }, [disabled, setPopoverOpen]);

        // Outside click + Escape handling (simple and reliable)
        useEffect(() => {
            if (!isPopoverOpen) return;

            function handlePointerDown(ev: MouseEvent) {
                const target = ev.target as Node;
                const triggerEl = localTriggerRef.current;
                const contentEl = contentRef.current;
                if (triggerEl?.contains(target)) return;
                if (contentEl?.contains(target)) return;
                // Outside
                setPopoverOpen(false);
            }

            // A layer of its own, so capture phase — and it claims the Escape
            // it acts on, so the record view underneath leaves the record open.
            function handleKey(ev: KeyboardEvent) {
                if (ev.key !== "Escape") return;
                ev.preventDefault();
                setPopoverOpen(false);
            }

            document.addEventListener("mousedown", handlePointerDown, true);
            document.addEventListener("keydown", handleKey, true);
            return () => {
                document.removeEventListener("mousedown", handlePointerDown, true);
                document.removeEventListener("keydown", handleKey, true);
            };
        }, [isPopoverOpen, setPopoverOpen]);

        const closePopover = useCallback(() => setPopoverOpen(false), [setPopoverOpen]);

        const toggleOpen = useCallback(() => {
            if (disabled) return;
            setPopoverOpen(!isPopoverOpenRef.current);
        }, [disabled, setPopoverOpen]);

        // Pointing at a row that does not exist yet.
        //
        // Until now the only way out of that was to abandon the form, go to the
        // other collection, create the row, come back and start again — and on
        // a new record that meant losing everything typed so far. The side
        // panel already stacks (the selection dialog creates from inside itself
        // this way), so the picker can open a create form over the form it
        // belongs to and select what comes back.
        const canCreateTarget = allowCreate && canCreate(collection, dataPath);

        // A search that matched nothing is the name the person was looking for,
        // so it seeds the new row. Only when the title lands on a plain string
        // property: putting free text into an enum, a relation or a computed
        // property would be worse than not prefilling at all.
        const buildDefaultValues = useCallback((searchText: string): Record<string, unknown> | undefined => {
            const trimmed = searchText.trim();
            if (!trimmed) return undefined;
            const titleKey = getTitlePropertyKey(collection);
            if (!titleKey || titleKey.includes(".")) return undefined;
            const titleProperty = collection.properties?.[titleKey];
            // A property builder is a function, and it decides its own value.
            if (!titleProperty || typeof titleProperty === "function") return undefined;
            if (titleProperty.type !== "string" || titleProperty.enum) return undefined;
            return { [titleKey]: trimmed };
        }, [collection]);

        const handleCreateNew = useCallback(() => {
            const defaultValues = buildDefaultValues(searchString);
            closePopover();
            sidePanelController.open({
                path: dataPath,
                collection,
                // No URL. This panel is a detour inside the form you are
                // filling in, not somewhere you navigated to, and its address
                // would restore nothing anyway — a record that does not exist
                // yet has none.
                //
                // Pushing one made closing it a *pathname* change, which is
                // exactly what the unsaved-changes blocker watches
                // (`useUnsavedChangesDialog`). So saving the new row raced the
                // panel clearing its own dirty flag, and often enough lost:
                // "There are unsaved changes" over a record that had just been
                // saved, with the URL stranded on the target collection. Worst
                // of all in the case this feature exists for — the outer form
                // has content in it, which is the whole reason not to leave.
                updateUrl: false,
                // Saving is the whole point of the detour; the panel goes away
                // and the picker is left holding the row it made.
                closeOnSave: true,
                defaultValues,
                onSaved: ({ row, id }) => {
                    const entity = entityOfRow(row, id, dataPath, collection);
                    const item = entityToRelationItemRef.current(entity, new EntityRelation(entity.id, dataPath));
                    const current = selectedItemsRef.current;
                    const newSelected = multiple
                        ? [...current.filter(i => String(i.id) !== String(item.id)), item]
                        : [item];
                    setSelectedItems(newSelected);
                    // Same bookkeeping `onItemClick` does: mark the fingerprint
                    // so the resolution effect does not re-fetch the row we
                    // already hold when the form echoes the value back.
                    localSelectionIdsRef.current = newSelected.map(i => String(i.id)).sort().join(",");
                    emitValueChangeRef.current(newSelected);
                }
            });
        }, [buildDefaultValues, searchString, closePopover, sidePanelController, dataPath, collection, multiple]);

        // Text, not `EmptyValue`. That component draws a small grey rounded bar
        // with no text in it, which is the same shape the `Skeleton` component
        // uses while data is in flight — so a relation you simply had not filled
        // in was indistinguishable from one that was still loading, and an empty
        // Author or Tags field read as permanently stuck. It also left the trigger
        // button with no accessible name, since the bar contains no text at all.
        //
        // This says "not filled in" rather than "nothing to choose from": which of
        // those it is cannot be known here. The list is deliberately not fetched
        // until the picker is first opened (`enabled: listRequested`, guarded by
        // relation_cell_picker_gating.test.tsx, because a table renders one of
        // these per row), so before that `availableItems` is empty because nobody
        // asked, not because the target collection is. The genuine "nothing to
        // pick yet" state is reported inside the popover below, where the fetch
        // has actually happened.
        const resolvedPlaceholder = placeholder || emptyPlaceholder || emptyText;

        // Whatever dialog, side dialog or sheet we are inside offers as its
        // portal host, falling back to `document.body`. This is not cosmetic:
        // those are modal, and a modal locks scrolling everywhere outside its
        // own content — a list portaled to the body opens and then refuses to
        // scroll, because every wheel event over it is cancelled.
        const portalContainer = (contextPortalContainer ?? (typeof document !== "undefined" ? document.body : undefined)) ?? undefined;

        return (
            <>
                <PopoverPrimitive.Root open={isPopoverOpen} onOpenChange={handleRootOpenChange} modal={false}>
                    <PickerTrigger anchorRef={anchorRef}>
                        {triggerContent !== undefined
                            // Bare: the caller frames it. No box, no padding,
                            // no height of its own — the node it passed,
                            // exactly where it would be anyway. A `div`, not a
                            // `button`: what it wraps can hold buttons of its
                            // own (a record card's open button, at tall rows).
                            ? <div
                                ref={handleButtonRef}
                                role="button"
                                tabIndex={disabled ? -1 : 0}
                                aria-disabled={disabled || undefined}
                                aria-haspopup="listbox"
                                aria-expanded={isPopoverOpen}
                                data-relation-selector-trigger
                                onClick={toggleOpen}
                                // A record's title in the value opens that
                                // record, and the list has no business staying
                                // open over it.
                                onClickCapture={(event) => {
                                    const target = event.target;
                                    if (!(target instanceof Element) || !isPopoverOpenRef.current) return;
                                    const interactive = target.closest("a, button, [role=\"button\"]");
                                    if (interactive && interactive !== event.currentTarget) setPopoverOpen(false);
                                }}
                                onKeyDown={(event) => {
                                    if (event.key !== "Enter" && event.key !== " ") return;
                                    event.preventDefault();
                                    toggleOpen();
                                }}
                                className={cls("w-full select-none text-left text-sm relative flex items-center outline-none", className)}>
                                {triggerContent}
                            </div>
                            : <button
                                ref={handleButtonRef}
                                type="button"
                                aria-haspopup="listbox"
                                aria-expanded={isPopoverOpen}
                                data-relation-selector-trigger
                                disabled={disabled}
                                onClick={toggleOpen}
                                className={cls(
                                    inspector
                                        ? "group/rel min-h-[30px] py-0.5 px-2 -mx-2 rounded-md hover:bg-surface-hover focus-visible:outline-none focus-visible:bg-surface-active focus-visible:ring-1 focus-visible:ring-primary/50"
                                        : {
                                            "min-h-[42px] py-1 px-2": size === "small",
                                            "min-h-[56px] py-2 px-4": size === "medium",
                                            "min-h-[48px] py-1 px-4": size === "large"
                                        },
                                    // `rounded-lg` like every other field box —
                                    // `rounded-md` made this the one control in a
                                    // row with a different corner.
                                    inspector ? "w-full select-none text-xs relative flex items-center" : "w-full select-none rounded-lg text-sm relative flex items-center",
                                    invisible || inspector ? fieldBackgroundInvisibleMixin : fieldBackgroundMixin,
                                    disabled ? fieldBackgroundDisabledMixin : (inspector ? "" : fieldBackgroundHoverMixin),
                                    className
                                )}
                            >
                                <div className="flex justify-between items-center w-full min-w-0 gap-1">
                                    {isLoadingSelectedItems ? (
                                        <div className="flex items-center gap-2">
                                            <CircularProgress size="smallest"/>
                                            <span className="text-sm text-text-secondary dark:text-text-secondary-dark">{loadingText}</span>
                                        </div>
                                    ) : selectedItems.length > 0 ? (
                                        <div
                                            className={cls(
                                                "flex flex-wrap items-center text-start flex-1 min-w-0",
                                                inspector ? "gap-1" : "gap-1.5 mr-2"
                                            )}>
                                            {selectedItems.map((item) => {
                                                if (!useChips || !multiple) {
                                                    if (inspector) {
                                                        const imgKey = item.data ? getEntityImagePreviewPropertyKey(collection) : undefined;
                                                        const imgProp = imgKey ? collection.properties[imgKey] : undefined;
                                                        const ofProp = imgProp && "of" in imgProp ? imgProp.of : undefined;
                                                        const usedImgProp = ofProp ? (Array.isArray(ofProp) ? ofProp[0] : ofProp) : imgProp;
                                                        const rawImgVal = imgKey && item.data ? getValueInPath(item.data.values, imgKey) : undefined;
                                                        const usedImgVal = imgProp && "of" in imgProp
                                                            ? (Array.isArray(rawImgVal) && rawImgVal.length > 0 ? rawImgVal[0] : undefined)
                                                            : rawImgVal;
                                                        return (
                                                            <div key={String(item.id)}
                                                                className="flex flex-row items-center gap-2 min-w-0 truncate">
                                                                {usedImgProp && usedImgVal ? (
                                                                    <div className="w-5 h-5 rounded-md overflow-hidden shrink-0 flex items-center justify-center">
                                                                        <PropertyPreview
                                                                            property={usedImgProp}
                                                                            propertyKey={imgKey as string}
                                                                            size="small"
                                                                            value={usedImgVal}
                                                                        />
                                                                    </div>
                                                                ) : null}
                                                                <span className="text-xs font-medium text-text-primary dark:text-text-primary-dark truncate">
                                                                    {item.label}
                                                                </span>
                                                            </div>
                                                        );
                                                    }
                                                    return (
                                                        <div key={String(item.id)}
                                                            className="flex flex-row items-center gap-1.5 min-w-0 truncate">
                                                            {item.data ? (
                                                                <EntityPreviewBindingData
                                                                    size={"medium"}
                                                                    entity={item.data}
                                                                    includeEntityLink={false}
                                                                    includeId={false}
                                                                    onSidePanelClick={closePopover}
                                                                />
                                                            ) : (
                                                                <span className="text-sm truncate">{item.label}</span>
                                                            )}
                                                        </div>
                                                    );
                                                }
                                                if (inspector) {
                                                    return (
                                                        <Chip
                                                            size="smallest"
                                                            key={String(item.id)}
                                                            className="max-w-full text-text-primary dark:text-text-primary-dark"
                                                        >
                                                            <span className="truncate">{item.label}</span>
                                                            <XIcon
                                                                size={11}
                                                                className="opacity-50 hover:opacity-100 shrink-0"
                                                                onClick={(event) => {
                                                                    event.stopPropagation();
                                                                    handleRemoveItem(item);
                                                                }}
                                                            />
                                                        </Chip>
                                                    );
                                                }
                                                return (
                                                    <Chip
                                                        size={"small"}
                                                        key={String(item.id)}
                                                        className={cls("flex flex-row items-center gap-1 truncate")}
                                                    >
                                                        {item.data ? (
                                                            <EntityPreviewBindingData size={"smallest"} entity={item.data}
                                                                includeEntityLink={false}
                                                                includeId={false}/>
                                                        ) : (
                                                            <span className="text-sm truncate">{item.label}</span>
                                                        )}
                                                        <XIcon
                                                            size={iconSize.smallest}
                                                            onClick={(event) => {
                                                                event.stopPropagation();
                                                                handleRemoveItem(item);
                                                            }}
                                                        />
                                                    </Chip>
                                                );
                                            })}
                                        </div>
                                    ) :
                                        (
                                            <span className={cls(inspector ? "text-xs" : "text-sm", "text-text-secondary dark:text-text-secondary-dark")}>
                                                {resolvedPlaceholder}
                                            </span>
                                        )}

                                    <div className="flex items-center gap-0.5 flex-shrink-0">
                                        {!multiple && selectedItems.length === 1 && selectedItems[0]?.data && (
                                            <Tooltip title={t("relation_open_record", { label: selectedItems[0].label })}>
                                                <IconButton aria-label={t("relation_open_record", { label: selectedItems[0].label })}
                                                    component={"div"}
                                                    size={"smallest"}
                                                    className={inspector ? "opacity-0 group-hover/rel:opacity-60 group-focus-within/rel:opacity-60 [@media(hover:none)]:opacity-60 hover:!opacity-100 transition-opacity" : "opacity-60 hover:opacity-100"}
                                                    onClick={(e) => {
                                                        e.stopPropagation();
                                                        e.preventDefault();
                                                        const entity = selectedItems[0].data!;
                                                        setPopoverOpen(false);
                                                        sidePanelController.open({
                                                            id: entity.id,
                                                            path: entity.path,
                                                            collection,
                                                            updateUrl: true
                                                        });
                                                    }}>
                                                    <ArrowRightToLineIcon size={inspector ? 13 : iconSize.small}/>
                                                </IconButton>
                                            </Tooltip>
                                        )}
                                        <ChevronDownIcon
                                            size={inspector ? 14 : (size === "small" ? iconSize.small : iconSize.medium)}
                                            className={cls(
                                                "transition shrink-0",
                                                inspector && "text-text-disabled dark:text-text-disabled-dark",
                                                isPopoverOpen ? "rotate-180" : ""
                                            )}
                                        />
                                    </div>
                                </div>

                            </button>}
                    </PickerTrigger>
                    <PopoverPrimitive.Portal container={portalContainer}>
                        <PopoverPrimitive.Content
                            ref={contentRef}
                            data-relation-selector-content
                            className={cls("z-50 flex flex-col overflow-hidden border bg-surface-card rounded-lg min-w-72", defaultBorderMixin)}
                            align="start"
                            sideOffset={8}
                            side="bottom"
                            avoidCollisions={true}
                            collisionPadding={16}
                            // Allow default auto focus (we manually refocus anyway)
                            onOpenAutoFocus={(_e) => { /* leave default or custom manual focus */
                            }}
                            onCloseAutoFocus={(e) => {
                                e.preventDefault();
                            }}
                            // Capped to the room Radix measured on the side it opened
                            // towards, so a field low on the page (which flips the popover
                            // above it) can't push the search box off the top of the screen.
                            style={{
                                width: "var(--radix-popover-trigger-width)",
                                maxHeight: "var(--radix-popover-content-available-height)"
                            }}
                        >
                            <CommandPrimitive shouldFilter={false} className="flex flex-col min-h-0">
                                <div className="flex flex-row items-center">
                                    <div className="relative flex-1">
                                        <SearchIcon
                                            className="absolute left-3 top-1/2 transform -translate-y-1/2 text-text-secondary dark:text-text-secondary-dark"
                                            size={iconSize.smallest}/>
                                        <CommandPrimitive.Input
                                            ref={searchInputRef}
                                            className={cls(
                                                focusedDisabled,
                                                "bg-transparent outline-hidden flex-1 h-full w-full pl-9 pr-3 py-2.5 text-[13px] text-text-primary dark:text-text-primary-dark placeholder:text-text-secondary dark:placeholder:text-text-secondary-dark"
                                            )}
                                            placeholder={searchPlaceholder}
                                            value={searchString}
                                            onValueChange={handleSearchChange}
                                        />
                                    </div>
                                    {isLoading && (
                                        <div className="flex items-center justify-center px-3">
                                            <CircularProgress size="smallest"/>
                                        </div>
                                    )}
                                    {selectedItems.length > 0 && (
                                        <div
                                            onClick={handleClear}
                                            className="text-xs font-medium justify-center cursor-pointer py-2.5 px-3 text-text-secondary dark:text-text-secondary-dark hover:text-text-primary dark:hover:text-text-primary-dark"
                                        >
                                            Clear
                                        </div>
                                    )}
                                </div>
                                <Separator orientation="horizontal" className="my-0"/>
                                <CommandPrimitive.List
                                    ref={scrollContainerRef}
                                    className="min-h-0"
                                    style={{
                                        maxHeight: "40vh",
                                        overflowY: "auto"
                                    }}
                                >
                                    {isLoading && availableItems.length === 0 && (
                                        <div className="flex items-center justify-center py-6">
                                            <CircularProgress size="small"/>
                                            <span
                                                className="ml-2 text-sm text-text-secondary dark:text-text-secondary-dark">{loadingText}</span>
                                        </div>
                                    )}
                                    {/* Two different nothings, which used to share one
                                        message ("No relations found.") even though the
                                        fix for each is the opposite: clear the search, or
                                        go and create the first row. With the fetch done,
                                        the search string is what tells them apart. */}
                                    {!isLoading && availableItems.length === 0 && (
                                        <CommandPrimitive.Empty
                                            className="px-4 py-6 text-center text-text-secondary dark:text-text-secondary-dark">
                                            {searchString
                                                ? noResultsText
                                                : (emptyCollectionText ?? `No ${collection.name ?? "entries"} yet.`)}
                                        </CommandPrimitive.Empty>
                                    )}
                                    <CommandPrimitive.Group className="p-1">
                                        {(() => {
                                            // Sort items so that initially-selected (pinned) items appear first.
                                            // We use the entity taken when the popover opened so items don't
                                            // jump around as the user checks/unchecks.
                                            const pinned = pinnedIdsRef.current;
                                            const sortedItems = pinned && pinned.size > 0
                                                ? [...availableItems].sort((a, b) => {
                                                    const aP = pinned.has(String(a.id)) ? 0 : 1;
                                                    const bP = pinned.has(String(b.id)) ? 0 : 1;
                                                    return aP - bP;
                                                })
                                                : availableItems;
                                            return sortedItems;
                                        })().map((item) => {
                                            const isSelected = selectedItems.some(v => String(v.id) === String(item.id));
                                            return (
                                                <CommandPrimitive.Item
                                                    key={String(item.id)}
                                                    value={String(item.id)}
                                                    onMouseDown={(e) => {
                                                        e.preventDefault();
                                                        e.stopPropagation();
                                                    }}
                                                    onSelect={() => onItemClick(item)}
                                                    className={cls(
                                                        "group/opt flex flex-row items-center gap-2.5 my-0.5 px-2 py-1.5 rounded-md cursor-pointer ring-offset-transparent",
                                                        !multiple && isSelected && "bg-surface-active",
                                                        "hover:bg-surface-hover aria-selected:outline-hidden aria-selected:bg-surface-active"
                                                    )}
                                                >
                                                    {multiple && (<InnerCheckBox checked={isSelected}/>)}
                                                    {multiple ? (
                                                        <div className="flex flex-row items-center justify-between gap-2 min-w-0 w-full">
                                                            <span className="text-[13px] font-medium text-text-primary dark:text-text-primary-dark truncate">
                                                                {item.label}
                                                            </span>
                                                            {item.data && (
                                                                <Tooltip title={t("relation_open_record", { label: item.label })}>
                                                                    <IconButton
                                                                        aria-label={t("relation_open_record", { label: item.label })}
                                                                        component="div"
                                                                        size="smallest"
                                                                        className="opacity-0 group-hover/opt:opacity-60 group-aria-selected/opt:opacity-60 [@media(hover:none)]:opacity-60 hover:!opacity-100 transition-opacity shrink-0"
                                                                        onClick={(e) => {
                                                                            e.stopPropagation();
                                                                            e.preventDefault();
                                                                            setPopoverOpen(false);
                                                                            sidePanelController.open({
                                                                                id: item.data!.id,
                                                                                path: item.data!.path,
                                                                                collection,
                                                                                updateUrl: true
                                                                            });
                                                                        }}
                                                                    >
                                                                        <ArrowRightToLineIcon size={13}/>
                                                                    </IconButton>
                                                                </Tooltip>
                                                            )}
                                                        </div>
                                                    ) : item.data ? (
                                                        <div
                                                            className="flex flex-row items-center gap-2 min-w-0 w-full">
                                                            <EntityPreviewBindingData
                                                                size={"small"}
                                                                entity={item.data}
                                                                includeId={false}
                                                                includeEntityLink={false}
                                                            />
                                                        </div>
                                                    ) : (
                                                        <div className="min-w-0">
                                                            <div
                                                                className="text-[13px] font-medium text-text-primary dark:text-text-primary-dark truncate">{item.label}</div>
                                                            {item.description && (
                                                                <div
                                                                    className="text-xs text-text-secondary dark:text-text-secondary-dark truncate">{item.description}</div>
                                                            )}
                                                        </div>
                                                    )}
                                                </CommandPrimitive.Item>
                                            );
                                        })}
                                        {availableItems.length > 0 && hasMore && (
                                            <div ref={sentinelCallbackRef} className="h-1 w-full"
                                                style={{ visibility: "hidden" }}/>
                                        )}
                                        {isLoading && availableItems.length > 0 && (
                                            <div className="flex items-center justify-center py-4">
                                                <CircularProgress size="smallest"/>
                                                <span
                                                    className="ml-2 text-xs text-text-secondary dark:text-text-secondary-dark">Loading...</span>
                                            </div>
                                        )}
                                    </CommandPrimitive.Group>
                                </CommandPrimitive.List>
                                {canCreateTarget && <>
                                    <Separator orientation="horizontal" className="my-0"/>
                                    {/* Outside the scrolling list on purpose: it
                                        is most wanted exactly when the list is
                                        long and nothing in it matched. */}
                                    <button
                                        type="button"
                                        data-relation-selector-create
                                        onMouseDown={(e) => {
                                            e.preventDefault();
                                            e.stopPropagation();
                                        }}
                                        onClick={handleCreateNew}
                                        className={cls(
                                            "w-full flex flex-row items-center gap-2 px-3 py-2 text-[13px] text-left",
                                            "text-text-secondary dark:text-text-secondary-dark hover:text-text-primary dark:hover:text-text-primary-dark hover:bg-surface-hover"
                                        )}>
                                        <PlusIcon size={iconSize.smallest}/>
                                        <span className="truncate">
                                            {searchString.trim()
                                                ? t("add_named", { name: searchString.trim() })
                                                : t("add_specific", { name: collection.singularName ?? collection.name })}
                                        </span>
                                    </button>
                                </>}
                            </CommandPrimitive>
                        </PopoverPrimitive.Content>
                    </PopoverPrimitive.Portal>
                </PopoverPrimitive.Root>
            </>
        );
    }
);

RelationSelector.displayName = "RelationSelector";

function InnerCheckBox({ checked }: { checked: boolean }) {
    return (
        <div
            className={cls(
                "border relative transition-colors ease-in-out duration-150 w-4 h-4 rounded-xs flex items-center justify-center shrink-0",
                checked ? "bg-primary text-on-primary border-transparent" : "bg-surface-card border-hairline-strong"
            )}
        >
            {checked && <CheckIcon size={12} className="absolute"/>}
        </div>
    );
}
