import React from "react";
import { useTranslation } from "@corabase/app";
import { cls, IconButton, iconSize, XIcon } from "@corabase/ui";

/**
 * The clear control a clearable field keeps when it sits in the form rail.
 *
 * A rail row is a quiet label and a ghost control, so the field's own clear
 * button — a full-size adornment inside the box — has no room there. This one
 * is compact and sits after the control. It stays in the tab order, shows
 * while the row is hovered or anything in it has focus, and is always shown on
 * a screen that cannot hover, where it would otherwise be an invisible target.
 *
 * Wrap the control and this button in an element carrying `group/clear`.
 */
export function InspectorClearButton({ onClear, className }: {
    onClear: () => void;
    className?: string;
}) {
    const { t } = useTranslation();
    return (
        <IconButton
            aria-label={t("clear")}
            size="smallest"
            className={cls(
                "shrink-0 text-text-secondary dark:text-text-secondary-dark transition-opacity duration-150",
                "opacity-0 group-hover/clear:opacity-100 group-focus-within/clear:opacity-100 focus-visible:opacity-100",
                "[@media(hover:none)]:opacity-100",
                className
            )}
            onClick={(event: React.MouseEvent) => {
                event.stopPropagation();
                event.preventDefault();
                onClear();
            }}>
            <XIcon size={iconSize.smallest}/>
        </IconButton>
    );
}
