
import type { Property } from "@rebasepro/cms-types";
import React, { useCallback, useMemo, useState } from "react";
import { FilterValues, WhereFilterOp } from "@rebasepro/types";
import { Button, Chip, cls, defaultBorderMixin, Dialog, DialogActions, DialogContent, DialogTitle, Typography } from "@rebasepro/ui";
import { FilterIcon, VirtualTableWhereFilterOp } from "@rebasepro/ui";
import { isPropertyFilterable } from "@rebasepro/app";
import { useCollectionScope, useTranslation } from "@rebasepro/app";
import { FilterFieldBinding } from "../SelectableTable/filters/FilterFieldBinding";

/**
 * `WhereFilterOp` is declared twice: once in `@rebasepro/types` as the canonical
 * operator set every driver translates, and once in `@rebasepro/ui` for the
 * table's own props. That is deliberate — `ui` is a standalone design system and
 * depends on no Corabase package, so it cannot import the canonical one (and a
 * type-only import would not help: `ui` emits declarations with `tsc`, which
 * references external types rather than inlining them, so its published `.d.ts`
 * would demand `@rebasepro/types` from every consumer).
 *
 * This file is where the two meet and get cast into each other, so it is where
 * their agreement is checked. Adding an operator to one and not the other stops
 * this line compiling instead of silently producing a filter the table can build
 * and no driver can run — or one a driver supports and the table cannot offer.
 */
type MutuallyAssignable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
const _whereFilterOpDefinitionsAgree: MutuallyAssignable<WhereFilterOp, VirtualTableWhereFilterOp> = true;
void _whereFilterOpDefinitionsAgree;

/**
 * The properties the dialog lists, each with a filter field: every property
 * that can be filtered, bar the collection's fixed-filter fields.
 */
export function getFilterableProperties(
    properties: Record<string, Property>,
    fixedFilter?: FilterValues<string>,
    engine?: string
): [string, Property][] {
    return Object.entries(properties).filter(([key, property]) => {
        if (!property) return false;
        // Force filter properties should not be editable
        if (fixedFilter && key in fixedFilter) return false;
        // The table header asks the same question, so the two cannot list
        // different properties.
        return isPropertyFilterable(property, engine);
    });
}

export interface FiltersDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    properties: Record<string, Property>;
    filterValues: FilterValues<any> | undefined;
    setFilterValues: (filterValues?: FilterValues<any>) => void;
    fixedFilter?: FilterValues<any>;
}

/**
 * Dialog that displays all filterable properties from a collection
 * and allows setting filter values for each.
 */
export function FiltersDialog({
    open,
    onOpenChange,
    properties,
    filterValues,
    setFilterValues,
    fixedFilter
}: FiltersDialogProps) {
    const { t } = useTranslation();
    // Engine of the collection this dialog filters — read from the
    // surrounding CollectionScopeProvider mounted by the collection view.
    const engine = useCollectionScope()?.engine;
    // Local state for filters being edited
    const [localFilters, setLocalFilters] = useState<FilterValues<any>>(filterValues ?? {});

    // Track hidden state for reference fields (when reference dialog is open)
    const [hiddenFields, setHiddenFields] = useState<Record<string, boolean>>({});

    /**
     * Bumped by "Clear all", and part of each field's key, so every field
     * starts again from no value. A field keeps what it shows in its own
     * state — an operator picked before any value is not a filter yet — and
     * seeds it from `value` once, so emptying the filters alone left every
     * field showing the value it had.
     */
    const [fieldsGeneration, setFieldsGeneration] = useState(0);

    // Reset local state when dialog opens
    React.useEffect(() => {
        if (open) {
            setLocalFilters(filterValues ?? {});
        }
    }, [open, filterValues]);

    // Get list of filterable properties
    const filterableProperties = useMemo(
        () => getFilterableProperties(properties, fixedFilter, engine),
        [properties, fixedFilter, engine]);

    const handleFilterChange = useCallback((propertyKey: string, value?: [VirtualTableWhereFilterOp, any]) => {
        setLocalFilters(prev => {
            const newFilters = { ...prev };
            if (value) {
                newFilters[propertyKey] = value as [WhereFilterOp, any];
            } else {
                delete newFilters[propertyKey];
            }
            return newFilters;
        });
    }, []);

    const handleApply = useCallback(() => {
        const hasFilters = Object.keys(localFilters).length > 0;
        setFilterValues(hasFilters ? { ...localFilters,
...fixedFilter } : (fixedFilter || undefined));
        onOpenChange(false);
    }, [localFilters, setFilterValues, fixedFilter, onOpenChange]);

    const handleClearAll = useCallback(() => {
        setLocalFilters({});
        setFieldsGeneration(generation => generation + 1);
    }, []);

    const setHiddenForField = useCallback((propertyKey: string, hidden: boolean) => {
        setHiddenFields(prev => ({
            ...prev,
            [propertyKey]: hidden
        }));
    }, []);

    // Check if any reference field's dialog is currently open (should hide this dialog)
    const isAnyFieldHidden = Object.values(hiddenFields).some(hidden => hidden);
    const activeFilterCount = Object.keys(localFilters).length;

    const renderFilterField = useCallback((propertyKey: string, property: Property) => {
        const filterValue = localFilters[propertyKey] as [WhereFilterOp, any] | undefined;
        const setValue = (value?: [WhereFilterOp, any]) => handleFilterChange(propertyKey, value as [VirtualTableWhereFilterOp, any] | undefined);

        return (
            <FilterFieldBinding
                key={`${propertyKey}:${fieldsGeneration}`}
                propertyKey={propertyKey}
                property={property}
                engine={engine}
                value={filterValue}
                setValue={setValue}
                hidden={hiddenFields[propertyKey] ?? false}
                setHidden={(hidden) => setHiddenForField(propertyKey, hidden)}
            />
        );
    }, [localFilters, handleFilterChange, hiddenFields, setHiddenForField, engine, fieldsGeneration]);

    return (
        <Dialog
            open={open}
            onOpenChange={onOpenChange}
            maxWidth="3xl"
            fullWidth
            containerClassName={isAnyFieldHidden ? "hidden" : undefined}
        >
            <DialogTitle className="flex items-center gap-2" variant="h6">
                {t("filters")}
                {activeFilterCount > 0 && (
                    <Chip size="small">
                        {activeFilterCount}
                    </Chip>
                )}
            </DialogTitle>

            <DialogContent>
                {filterableProperties.length === 0 ? (
                    <Typography color="secondary" className="py-8 text-center">
                        {t("no_filterable_properties")}
                    </Typography>
                ) : (
                    <div className="grid grid-cols-[160px_minmax(0,1fr)] items-start">
                        {filterableProperties.map(([propertyKey, property], index) => {
                            const hasFilter = propertyKey in localFilters;
                            const rowBorder = index > 0 && cls("border-t", defaultBorderMixin);
                            return (
                                <React.Fragment key={propertyKey}>
                                    {/* Property name on the left — top-aligned so tall/wrapping
                                        filter controls never push the label off-baseline. */}
                                    <div className={cls("py-3 pr-4 pt-4 self-stretch flex items-start gap-1.5 min-w-0", rowBorder)}>
                                        {hasFilter && (
                                            <span
                                                aria-hidden="true"
                                                className="w-1.5 h-1.5 rounded-full bg-primary shrink-0 mt-1.5"
                                            />
                                        )}
                                        <Typography
                                            variant="body2"
                                            className={cls(
                                                "truncate",
                                                hasFilter
                                                    ? "font-semibold text-text-primary dark:text-text-primary-dark"
                                                    : "font-medium text-text-secondary dark:text-text-secondary-dark"
                                            )}
                                        >
                                            {property.name || propertyKey}
                                        </Typography>
                                    </div>

                                    {/* The filter field on the right */}
                                    <div className={cls("py-3", rowBorder)}>
                                        {renderFilterField(propertyKey, property)}
                                    </div>
                                </React.Fragment>
                            );
                        })}
                    </div>
                )}
            </DialogContent>

            <DialogActions>
                <Button
                    variant="text"
                    onClick={handleClearAll}
                    disabled={activeFilterCount === 0}
                >
                    {t("clear_all")}
                </Button>
                <div className="flex-grow"/>
                <Button
                    variant="text"
                    onClick={() => onOpenChange(false)}
                >
                    {t("cancel")}
                </Button>
                <Button
                    variant="filled"
                    color="primary"
                    onClick={handleApply}
                >
                    {t("apply_filters")}
                </Button>
            </DialogActions>
        </Dialog>
    );
}
