import React, { useMemo } from "react";
import type { SearchMatch } from "@corabase/types";
import { Snippet, searchTerms, offSlotMatch, localRowMatch } from "./SearchHighlight";

/**
 * The one place a view asks "why is this row here?" and gets something to draw.
 *
 * List, cards and board all render the same title-and-subtitle slots over the
 * same machinery. An explanation that shows up in one of them and not the others
 * reads as randomness rather than as a feature, so the decision and the markup
 * live here and each view calls them.
 */

/**
 * Terms to mark inside values the row already shows, plus the single match
 * worth putting where the subtitle would go — or nothing, when the row is not
 * the product of a search or the hit is already visible.
 *
 * Prefers the server's `_matches`, which knows the stemming the index used, and
 * falls back to reading the row directly. That fallback is not belt-and-braces:
 * rows reach the panel over REST, the realtime socket and the offline cache,
 * and only one of those carries query metadata.
 */
export function useSearchExplanation(
    entity: { values?: Record<string, unknown>; searchMatches?: SearchMatch[] },
    properties: Record<string, unknown> | undefined,
    shownKeys: (string | undefined)[],
    searchString: string | undefined
): { terms: string[]; offSlot: SearchMatch | undefined } {
    const terms = useMemo(() => searchTerms(searchString), [searchString]);

    // Joined so the memo compares by value: the caller builds this array inline,
    // so its identity changes every render and would defeat the memo entirely.
    //
    // `|` is the separator because a property path is identifiers and dots — it
    // cannot contain one, so the round trip is lossless. (A NUL would also be
    // unambiguous and is what this first used; a raw control byte in a source
    // file makes grep treat the whole file as binary, and the repo rejects it.)
    const shownKey = shownKeys.map(k => k ?? "").join("|");

    const offSlot = useMemo(
        () => {
            if (terms.length === 0) return undefined;
            const shown = shownKey.split("|").map(k => k || undefined);
            return offSlotMatch(entity.searchMatches, shown)
                ?? localRowMatch(entity.values, properties, terms, shown);
        },
        [entity.searchMatches, entity.values, properties, shownKey, terms]
    );

    return { terms, offSlot };
}

/**
 * Which field the hit was in, and the text around it.
 *
 * Sits where the subtitle would have gone. Deliberately quiet — a small amber
 * caption and one line — because it is context for a result, not the result. It
 * has to survive a narrow column, so it truncates rather than wraps.
 */
export function MatchExplanation({ match, label }: { match: SearchMatch; label: string }) {
    return (
        <div className="mt-0.5 flex items-baseline gap-1.5 min-w-0">
            <span
                className="shrink-0 text-[10px] uppercase tracking-wide font-semibold text-amber-700 dark:text-amber-500/90"
                title={match.field}
            >
                {label}
            </span>
            <span className="truncate text-xs text-surface-500 dark:text-surface-400 min-w-0">
                <Snippet text={match.snippet}/>
            </span>
        </div>
    );
}

/**
 * What to call a matched field on screen.
 *
 * The path is what the config and the server speak — `questionnaire.
 * certifications` — and is unreadable in a list. Resolve it to the property's
 * declared `name`, walking into `map` properties for a dotted path, and fall
 * back to the last segment humanised, so an unnamed field still reads as words
 * rather than as a path.
 */
export function fieldLabel(properties: Record<string, unknown> | undefined, path: string): string {
    const segments = path.split(".");
    let node = properties;
    let named: string | undefined;

    for (const segment of segments) {
        const property = node?.[segment] as { name?: string; properties?: Record<string, unknown> } | undefined;
        // A path can run deeper than the schema describes — `content.value`,
        // where `content` is an array of blocks whose shape is not declared
        // property-by-property. Keep the last name that *was* declared rather
        // than discarding it: "Content" is the answer a reader wants, and
        // resetting to undefined here labelled that field "Value".
        if (!property) break;
        named = property.name ?? named;
        node = property.properties;
    }

    if (named) return named;
    const last = segments[segments.length - 1] ?? path;
    return last.replace(/[_-]+/g, " ").replace(/^./, c => c.toUpperCase());
}
