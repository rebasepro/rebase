import { useMemo } from "react";
;
import { getChildViewDeclaringProperties, getSubcollections, getDeclaredPrimaryKeys } from "@rebasepro/cms-types";
import { getAdminEntityChildViews } from "../../collections/collection_view_config";
import type { AdminCollection, Property, MapProperty, Properties, RelationProperty } from "@rebasepro/cms-types";
import { getPropertyInPath } from "../../collections/property-path";
import { isDisabled } from "../../collections/property_presentation";

export type PropertyColumnConfig = {
    key: string;
    disabled: boolean;
};

/**
 * The key of the table column `CollectionPanel`'s `rowActions` adds, as an
 * additional field. Always the last column, whatever order is saved: an order
 * saved before the panel had row actions does not hide them.
 *
 * @internal
 */
export const ROW_ACTIONS_COLUMN = "__row_actions";

export function getSubcollectionColumnId(collection: AdminCollection<any>) {
    return `subcollection:${collection.slug}`;
}

/**
 * The jump-to-tab columns a collection table does not need, because the relation
 * behind them already has a column of its own.
 *
 * Every child view gets a 200px button column that opens its tab. For a relation
 * declared in `relations` that button is the relation's only presence in the
 * table. For one declared as a property it is the second: the property's own
 * column is already there, hydrated by the list fetch's `include`
 * (`getRelationIncludeParams`), showing the child rows themselves — and carrying the *same heading*, because the tab
 * takes its name from the declaring property. Two columns called "Applications",
 * one of them a button, and nothing in the header to tell them apart.
 *
 * The property column wins: it shows what the children are, and each chip in it
 * opens one. The tab stays reachable by opening the record, which is what the
 * rest of the table's rows do anyway.
 *
 * Unless the author hid that column — `hideFromCollection` on the property, or a
 * `propertiesOrder` that omits it, is a statement about the column and not about
 * the relation, so the button comes back rather than the relation dropping out
 * of the table altogether.
 */
export function getRedundantChildViewColumnIds<M extends Record<string, any>>(collection: AdminCollection<M>): Set<string> {
    const redundant = new Set<string>();
    const properties = collection.properties ?? {};
    const order = collection.propertiesOrder as string[] | undefined;

    for (const [viewKey, propertyKey] of getChildViewDeclaringProperties(collection)) {
        const property = properties[propertyKey] as Property | undefined;
        if (!property || property.admin?.hideFromCollection) continue;
        if (order && !order.includes(propertyKey)) continue;
        redundant.add(`subcollection:${viewKey}`);
    }

    return redundant;
}

export function useColumnIds<M extends Record<string, any>>(collection: AdminCollection<M>, includeSubcollections: boolean): PropertyColumnConfig[] {
    return useMemo(() => {
        const columns = collection.propertiesOrder
            ? hideAndExpandKeys(collection, collection.propertiesOrder, includeSubcollections)
            : getDefaultColumnKeys(collection, includeSubcollections);
        const keyInIdColumn = getKeyShownInIdColumn(collection);
        const shown = columns.filter(column => column.key !== keyInIdColumn && column.key !== ROW_ACTIONS_COLUMN);
        return collection.additionalFields?.some(field => field.key === ROW_ACTIONS_COLUMN)
            ? [...shown, { key: ROW_ACTIONS_COLUMN, disabled: true }]
            : shown;
    }, [collection, includeSubcollections]);
}

/**
 * The property whose value a collection table's own ID column already shows.
 *
 * Every table opens with an ID column: the row's id, beside its checkbox and
 * menu. A single declared key *is* that id, so its property's column repeated
 * it — two columns headed "ID" with the same value, in the collection view and
 * in the relation picker alike. The record form treats that key the same way
 * (routed out of the fields and into the record block), and so does the CSV
 * export (its own `id` column, never the property's).
 *
 * A composite key is not the row's id — `entity.id` is a token built on top of
 * its columns, which are data — so its columns stay. Nor is an `id` property
 * no `isId` declares (see `getDeclaredPrimaryKeys`). With
 * `hideIdFromCollection` the ID column shows no id, and the property's column
 * is where it is read.
 */
function getKeyShownInIdColumn<M extends Record<string, any>>(collection: AdminCollection<M>): string | undefined {
    if (collection.hideIdFromCollection) return undefined;
    const keys = getDeclaredPrimaryKeys(collection);
    return keys.length === 1 ? keys[0].fieldName : undefined;
}

function hideAndExpandKeys<M extends Record<string, any>>(collection: AdminCollection<M>, keys: string[], includeSubcollections: boolean): PropertyColumnConfig[] {

    // First, figure out which spread map roots have individual child keys in the order
    // If so, we should NOT auto-expand them - just use the explicit child keys
    const rootsWithExplicitChildren = new Set<string>();
    for (const key of keys) {
        if (key.includes(".")) {
            const rootKey = key.split(".")[0];
            const rootProperty = collection.properties[rootKey];
            if (rootProperty && rootProperty.type === "map" && rootProperty.admin?.spreadChildren && rootProperty.properties) {
                rootsWithExplicitChildren.add(rootKey);
            }
        }
    }

    // Track processed keys to avoid duplicates
    const processedPropertyKeys = new Set<string>();

    // Both column paths funnel through here, including a `propertiesOrder` that
    // was saved back with the button column in it.
    const redundantChildViewColumns = getRedundantChildViewColumnIds(collection);

    const result = keys.flatMap((key) => {
        // Skip if already processed (handles duplicates in propertiesOrder)
        if (processedPropertyKeys.has(key)) return [null];
        if (redundantChildViewColumns.has(key)) return [null];

        // Check if it's a top-level property
        const property = collection.properties[key];
        if (property) {
            processedPropertyKeys.add(key);
            if (property.admin?.hideFromCollection)
                return [null];
            if (property.admin?.disabled && typeof property.admin?.disabled === "object" && property.admin?.disabled.hidden)
                return [null];

            if (property.type === "map" && property.admin?.spreadChildren && property.properties) {
                // Check if this spread map has explicit child keys in propertiesOrder
                if (rootsWithExplicitChildren.has(key)) {
                    // DON'T auto-expand - the children are explicitly listed elsewhere
                    return [null];
                }
                // Auto-expand all children
                const childConfigs = getColumnKeysForProperty(property, key);
                childConfigs.forEach(c => processedPropertyKeys.add(c.key));
                return childConfigs;
            }
            return [{
                key,
                disabled: isDisabled(property) || Boolean(property.admin?.readOnly)
            }];
        }

        // Check if it's a nested key like "data.mode" (for spread map properties)
        if (key.includes(".")) {
            const rootKey = key.split(".")[0];
            const rootProperty = collection.properties[rootKey];

            if (rootProperty && rootProperty.type === "map" && rootProperty.properties) {
                const nestedProperty = getPropertyInPath(collection.properties, key) as Property | undefined;
                if (nestedProperty) {
                    processedPropertyKeys.add(key);
                    // Mark root as seen
                    processedPropertyKeys.add(rootKey);

                    if (nestedProperty.admin?.hideFromCollection)
                        return [null];
                    if (nestedProperty.admin?.disabled && typeof nestedProperty.admin?.disabled === "object" && nestedProperty.admin?.disabled.hidden)
                        return [null];

                    return [{
                        key,
                        disabled: isDisabled(rootProperty) || Boolean(rootProperty.admin?.readOnly) ||
                            isDisabled(nestedProperty) || Boolean(nestedProperty.admin?.readOnly)
                    }];
                }
            }
        }

        // Check additional fields
        const additionalField = collection.additionalFields?.find(field => field.key === key);
        if (additionalField) {
            return [{
                key,
                disabled: true
            }];
        }

        // Check subcollections
        const subcollections = getSubcollections(collection);
        if (subcollections) {
            const subCollection = subcollections
                .find(subCol => getSubcollectionColumnId(subCol) === key);
            if (subCollection) {
                return [{
                    key,
                    disabled: true
                }];
            }
        }

        return [null];
    }).filter(Boolean) as PropertyColumnConfig[];

    // Add any missing properties that weren't in propertiesOrder
    // This ensures properties NEVER disappear
    for (const propKey of Object.keys(collection.properties)) {
        // Skip if already processed
        if (processedPropertyKeys.has(propKey)) continue;

        const property = collection.properties[propKey];
        if (!property) continue;
        if (property.admin?.hideFromCollection) continue;
        if (property.admin?.disabled && typeof property.admin?.disabled === "object" && property.admin?.disabled.hidden) continue;

        if (property.type === "map" && property.admin?.spreadChildren && property.properties) {
            // For spread maps, add all children that weren't already added
            const allChildConfigs = getColumnKeysForProperty(property as MapProperty, propKey);
            for (const childConfig of allChildConfigs) {
                if (!processedPropertyKeys.has(childConfig.key)) {
                    result.push(childConfig);
                    processedPropertyKeys.add(childConfig.key);
                }
            }
        } else {
            result.push({
                key: propKey,
                disabled: isDisabled(property) || Boolean(property.admin?.readOnly)
            });
            processedPropertyKeys.add(propKey);
        }
    }

    // Nor do additional fields and child views' columns: an order that names
    // only some of them — the one a column drag saved named none — draws the
    // rest after it, as `getDefaultColumnKeys` would.
    const shownKeys = new Set(result.map(column => column.key));
    for (const field of collection.additionalFields ?? []) {
        if (shownKeys.has(field.key) || processedPropertyKeys.has(field.key)) continue;
        result.push({ key: field.key, disabled: true });
        shownKeys.add(field.key);
    }
    if (includeSubcollections) {
        // A relation declared as a property shows its child rows in its own
        // column, and its button column would repeat that column's heading.
        const viewsWithOwnColumn = new Set<string>();
        for (const [viewKey, propertyKey] of getChildViewDeclaringProperties(collection)) {
            if (shownKeys.has(propertyKey)) viewsWithOwnColumn.add(`subcollection:${viewKey}`);
        }
        for (const subcollection of getSubcollections(collection) ?? []) {
            const key = getSubcollectionColumnId(subcollection);
            if (shownKeys.has(key) || redundantChildViewColumns.has(key) || viewsWithOwnColumn.has(key)) continue;
            result.push({ key, disabled: true });
            shownKeys.add(key);
        }
    }

    return result;
}

function getDefaultColumnKeys<M extends Record<string, any> = any>(collection: AdminCollection<M>, includeSubCollections: boolean) {
    const propertyKeys = Object.keys(collection.properties);

    const additionalFields = collection.additionalFields ?? [];
    const subCollections: AdminCollection[] = getSubcollections(collection) ?? [];

    const columnIds: string[] = [
        ...propertyKeys,
        // Filter out additional fields whose key already exists in propertyKeys to avoid duplicate column keys
        ...additionalFields.filter((field) => !propertyKeys.includes(field.key)).map((field) => field.key)
    ];

    if (includeSubCollections) {
        const subCollectionIds = subCollections
            .map((collection) => getSubcollectionColumnId(collection));
        columnIds.push(...subCollectionIds.filter((subColId) => !columnIds.includes(subColId)));
    }

    return hideAndExpandKeys(collection, columnIds, includeSubCollections);
}

export function getColumnKeysForProperty(property: Property, key: string, disabled?: boolean): PropertyColumnConfig[] {
    // A key with no property behind it describes no column. Callers walk whole
    // property maps here to build a table's columns, so reading `.type` off a
    // hole threw away every other column with it.
    if (!property) return [];
    if (property.type === "map" && property.admin?.spreadChildren && property.properties) {
        return Object.entries(property.properties)
            .flatMap(([childKey, childProperty]) => getColumnKeysForProperty(
                childProperty as Readonly<Property>,
                `${key}.${childKey}`,
                disabled || isDisabled(property) || Boolean(property.admin?.readOnly))
            );
    }
    return [{
        key,
        disabled: disabled || isDisabled(property) || Boolean(property.admin?.readOnly)
    }];
}

/**
 * The keys a record's form and its read-only view lay out, in order.
 *
 * An `additionalFields` entry is a computed column of the collection views,
 * and the record already shows the values it is computed from, so it is laid
 * out here only where it is asked for: named in the form's `sections` or
 * `sidebar`, or in `named` — the `fields` a `RecordForm` or `RecordDetail` is
 * given. A custom layout places one with `<FormField name>`.
 */
export function getFormFieldKeys(collection: AdminCollection, named?: readonly string[]): string[] {
    const properties = collection.properties ?? {};
    // A many-relation the entity view already lists as a tab is not an input:
    // the tab is the treatment, and rendering the same declaration again as a
    // picker asked the author to select a collection's own children from a
    // dropdown. `renderInForm` is how a project that wants the picker asks for
    // it back — opt in, because the tab is the default.
    //
    // Only a tab that is drawn: a target marked `hideFromEntityViews` gets
    // none, so its picker is the relation's one surface — without it a post's
    // tags could be edited nowhere.
    const hiddenTabs = new Set(getAdminEntityChildViews(collection)
        .filter(view => view.collection.hideFromEntityViews)
        .map(view => view.key));
    const consumedByChildView = new Set([...getChildViewDeclaringProperties(collection)]
        .filter(([viewKey]) => !hiddenTabs.has(viewKey))
        .map(([, propertyKey]) => propertyKey));
    const propertyKeys = Object.keys(properties).filter(key => {
        if (!consumedByChildView.has(key)) return true;
        return (properties[key] as RelationProperty).admin?.renderInForm === true;
    });
    const askedFor = new Set<string>([
        ...(collection.form?.sidebar ?? []) as string[],
        ...(collection.form?.sections ?? []).flatMap(section => section.properties as string[]),
        ...(named ?? [])
    ]);
    const additionalFields = (collection.additionalFields ?? []).filter(field => askedFor.has(field.key));
    const allKeys = [
        ...propertyKeys,
        ...additionalFields.map((field) => field.key)
    ];

    if (collection.propertiesOrder) {
        return collection.propertiesOrder.filter(key => allKeys.includes(key));
    }
    return allKeys;
}
