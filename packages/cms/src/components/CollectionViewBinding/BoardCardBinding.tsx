
import React, { memo, useCallback, useMemo } from "react";
import { Entity } from "@corabase/cms-types";
import { Checkbox, Chip, cls, defaultBorderMixin } from "@corabase/ui";
import { StorageMarkdown } from "../../preview/components/StorageMarkdown";
import { PropertyPreview } from "../../preview";
import { useAuthController, useCustomizationController, useTranslation } from "@corabase/app";
import { IconForView } from "@corabase/app";
import { BoardItemViewProps } from "@corabase/ui";
import { useCollectionSlotKeys, useEntitySlots, useImagePlace } from "./usePreviewSlots";
import { SlotValue, TagChips } from "./SlotValue";
import type { AdminCollection } from "@corabase/cms-types";

export type BoardCardBindingProps<M extends Record<string, unknown> = Record<string, unknown>> = BoardItemViewProps<Entity<M>> & {
    collection: AdminCollection<M>;
    onClick?: (entity: Entity<M>) => void;
    selected?: boolean;
    onSelectionChange?: (entity: Entity<M>, selected: boolean) => void;
    selectionEnabled?: boolean;
    /**
     * Draws the record's actions beside the card's title — the collection's
     * `entityActions` with Copy and Delete, placed as a table row places them.
     */
    renderActions?: (entity: Entity<M>) => React.ReactNode;
};

/**
 * Compact card component for displaying a entity in a Kanban board.
 * Uses the shared slot system for consistent preview rendering.
 *
 * Selection UX: The checkbox overlays on top of the image/icon thumbnail area,
 * revealed on card hover or when the card is selected. This keeps the card
 * layout clean while providing intuitive selection affordance.
 */
function BoardCardBindingInner<M extends Record<string, unknown> = Record<string, unknown>>({
    item,
    isDragging,
    isGroupedOver,
    style,
    collection,
    onClick,
    selected,
    onSelectionChange,
    selectionEnabled = false,
    renderActions
}: BoardCardBindingProps<M>) {
    const { t } = useTranslation();
    const entity = item.data;
    const authController = useAuthController();
    const customizationController = useCustomizationController();

    const slotKeys = useCollectionSlotKeys(
        collection as AdminCollection<Record<string, unknown>>,
        authController,
        customizationController.propertyConfigs
    );

    const slots = useEntitySlots(
        entity as Entity<Record<string, unknown>>,
        collection as AdminCollection<Record<string, unknown>>,
        slotKeys
    );
    const imagePlace = useImagePlace(slotKeys.imageKey);

    const handleClick = useCallback((e: React.MouseEvent) => {
        // Cmd+click (Mac) or Ctrl+click (Windows) toggles selection
        if ((e.metaKey || e.ctrlKey) && selectionEnabled) {
            e.preventDefault();
            e.stopPropagation();
            onSelectionChange?.(entity, !selected);
            return;
        }
        if (onClick) {
            e.stopPropagation();
            onClick(entity);
        }
    }, [entity, onClick, onSelectionChange, selected, selectionEnabled]);

    const handleThumbnailClick = useCallback((e: React.MouseEvent) => {
        if (!selectionEnabled) return;
        e.stopPropagation();
        e.preventDefault();
        onSelectionChange?.(entity, !selected);
    }, [entity, onSelectionChange, selected, selectionEnabled]);

    const handleSelectionChange = useCallback((checked: boolean) => {
        onSelectionChange?.(entity, checked);
    }, [entity, onSelectionChange]);

    // Memoize className computations
    const backgroundColor = useMemo((): string => {
        if (isDragging) {
            return "bg-surface-raised";
        }
        if (isGroupedOver) {
            return "bg-surface-raised";
        }
        return "bg-surface-card hover:bg-surface-card-hover";
    }, [isDragging, isGroupedOver]);

    const borderColor = useMemo((): string =>
        isDragging ? "ring-1 ring-primary" : "", [isDragging]);

    // Memoize the card className — use CSS group for hover-reveal of checkbox
    const cardClassName = useMemo(() => cls(
        "group/card p-3 flex items-start border rounded-lg cursor-pointer transition-colors duration-150",
        defaultBorderMixin,
        borderColor,
        backgroundColor,
        selected
            ? "ring-1 ring-primary/75 border-primary/40 bg-surface-raised"
            : "hover:border-hairline-strong"
    ), [borderColor, backgroundColor, selected]);

    return (
        <div
            style={style}
            className="py-1"
            data-is-dragging={isDragging}
            data-testid={item.id}
            onClick={handleClick}
        >
            <div className={cardClassName}>
                {/* Thumbnail area with selection overlay. Where `fields` leaves
                    every image out it holds only the checkbox, and with no
                    selection it is not drawn. */}
                {(imagePlace || selectionEnabled) && <div
                    className="relative w-10 h-10 rounded-md shrink-0 mr-2"
                    onClick={handleThumbnailClick}
                >
                    {/* Image or fallback icon */}
                    {!imagePlace ? null : slots.image ? (
                        <div className={cls(
                            "w-10 h-10 rounded-md overflow-hidden transition-opacity duration-200",
                            selectionEnabled && "group-hover/card:opacity-30 [@media(hover:none)]:opacity-30",
                            selected && "opacity-0"
                        )}>
                            <SlotValue slot={slots.image} size="small" fill={true}/>
                        </div>
                    ) : (
                        <div className={cls(
                            "w-10 h-10 rounded-md bg-surface-raised flex items-center justify-center transition-opacity duration-200",
                            selectionEnabled && "group-hover/card:opacity-30 [@media(hover:none)]:opacity-30",
                            selected && "opacity-0"
                        )}>
                            <IconForView
                                collectionOrView={collection}
                                color="disabled"
                                size="small"
                            />
                        </div>
                    )}

                    {/* Selection checkbox overlay — always in the DOM, visibility controlled by CSS */}
                    <div className={cls(
                        "absolute inset-0 flex items-center justify-center rounded-md transition-[opacity,background-color] duration-200",
                        !selectionEnabled && "invisible pointer-events-none",
                        selectionEnabled && (selected
                            ? "opacity-100 bg-primary/10 dark:bg-primary/20"
                            // Shown where nothing can hover: there an invisible
                            // checkbox still takes the tap.
                            : "opacity-0 group-hover/card:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100")
                    )}>
                        <div className={cls(
                            "transition-transform duration-200",
                            selected
                                ? "scale-100"
                                : "scale-75 group-hover/card:scale-100 [@media(hover:none)]:scale-100"
                        )}>
                            <Checkbox
                                aria-label={t("select_row", { id: String(entity.id) })}
                                checked={selected ?? false}
                                onCheckedChange={handleSelectionChange}
                                size="small"
                                padding={false}
                            />
                        </div>
                    </div>
                </div>}

                {/* Content */}
                <div className="flex-1 min-w-0">
                    {/* Title slot, and the record's actions beside it */}
                    <div className="flex items-start gap-1">
                        <div className="flex-1 min-w-0 line-clamp-2 text-sm font-medium">
                            {slots.title ? (
                                <SlotValue slot={slots.title} size="small"/>
                            ) : (
                                <span className="text-surface-500">{entity.id}</span>
                            )}
                        </div>
                        <div className="opacity-0 group-hover/card:opacity-100 focus-within:opacity-100 has-[[data-state=open]]:opacity-100 [@media(hover:none)]:opacity-100 transition-opacity duration-150">
                            {renderActions?.(entity)}
                        </div>
                    </div>
                    {/* Subtitle / Description — omitted when empty (never falls back to raw UUID) */}
                    {slots.subtitle && (
                        <div className="text-xs text-text-secondary dark:text-text-secondary-dark mt-1 line-clamp-2 leading-relaxed">
                            {typeof slots.subtitle.value === "string" ? (
                                <StorageMarkdown source={slots.subtitle.value} size="small" />
                            ) : (
                                <SlotValue slot={slots.subtitle} size="small"/>
                            )}
                        </div>
                    )}
                    {/* Relation chips slot */}
                    {slots.relations.length > 0 && (
                        <div className="flex items-center gap-1 mt-1.5 overflow-hidden max-w-full flex-wrap">
                            {slots.relations.map((rel) => (
                                rel.items.map((item) => (
                                    <Chip
                                        key={`${rel.propertyKey}-${item.id}`}
                                        size="smallest"
                                        colorScheme={rel.colorScheme}
                                        className="shrink-0 max-w-[110px] truncate"
                                    >
                                        {item.displayName}
                                    </Chip>
                                ))
                            ))}
                            {slots.relations.some(r => r.totalCount > r.items.length) && (
                                <span className="text-[11px] text-text-disabled dark:text-text-disabled-dark shrink-0">
                                    +{slots.relations.reduce((acc, r) => acc + Math.max(0, r.totalCount - r.items.length), 0)}
                                </span>
                            )}
                        </div>
                    )}

                    {/* Tags slot */}
                    {slots.tags && (
                        <div className="flex items-center gap-1 mt-1.5 flex-wrap">
                            <TagChips slot={slots.tags} max={3}/>
                        </div>
                    )}

                    {/* Date slot — a board card is a list row without the image, and
                        the row shows it. The status is deliberately not repeated
                        here: on a board grouped by it, the column header is already
                        saying it. */}
                    {slots.date && (
                        <div className="text-[11px] text-text-disabled dark:text-text-disabled-dark tabular-nums mt-1.5">
                            {slots.date.formatted}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

// Memoized to prevent unnecessary re-renders when other cards in the board change
export const BoardCardBinding = memo(BoardCardBindingInner) as typeof BoardCardBindingInner;

/**
 * Wrapper component that adapts BoardCardBinding to BoardItemViewProps interface
 */
export function createBoardCardBindingComponent<M extends Record<string, unknown>>(
    collection: AdminCollection<M>,
    options: {
        onClick?: (entity: Entity<M>) => void;
        isEntitySelected?: (entity: Entity<M>) => boolean;
        onSelectionChange?: (entity: Entity<M>, selected: boolean) => void;
        selectionEnabled?: boolean;
        renderActions?: (entity: Entity<M>) => React.ReactNode;
    }
): React.ComponentType<BoardItemViewProps<Entity<M>>> {
    return function BoardCardBindingWrapper(props: BoardItemViewProps<Entity<M>>) {
        return (
            <BoardCardBinding
                {...props}
                collection={collection}
                onClick={options.onClick}
                selected={options.isEntitySelected?.(props.item.data)}
                onSelectionChange={options.onSelectionChange}
                selectionEnabled={options.selectionEnabled}
                renderActions={options.renderActions}
            />
        );
    };
}
