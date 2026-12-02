import React, { useEffect, useState } from "react";
import { Markdown, type MarkdownProps } from "@corabase/ui";
import { containsStorageReference, resolveStorageReferences } from "@corabase/types";
import { useStorageReferenceResolver } from "../../hooks/useStorageReferenceResolver";

/**
 * Removes every storage reference from the text, for the moment before their
 * URLs arrive: an image whose `src` is a reference is a request the browser
 * would send to nowhere.
 */
const withoutReferences = (source: string) =>
    source.replace(/\((?:rebase|corabase)-storage:[^)\s]*/g, "(");

/**
 * Markdown whose images may be stored as `rebase-storage:` references — what
 * the markdown editor writes for an uploaded image — rendered with a freshly
 * signed URL for each. Text saved before references holds the download URLs
 * themselves, their tokens expired; those are renewed the same way.
 *
 * @internal
 */
export function StorageMarkdown({ source, ...props }: MarkdownProps) {
    const resolve = useStorageReferenceResolver();
    const text = typeof source === "string" ? source : "";
    // A private file's download URL saved before references is renewed too.
    const hasReferences = containsStorageReference(text) || text.includes("/storage/file/");
    const [resolved, setResolved] = useState<string | undefined>(undefined);

    useEffect(() => {
        if (!hasReferences) return;
        let live = true;
        setResolved(undefined);
        resolveStorageReferences(text, resolve).then((value) => {
            if (live) setResolved(value);
        });
        return () => {
            live = false;
        };
    }, [text, hasReferences, resolve]);

    const shown = !hasReferences ? text : resolved ?? withoutReferences(text);
    return <Markdown source={shown} {...props}/>;
}
