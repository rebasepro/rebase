
"use client";
import { CheckIcon, ChevronDownIcon, XIcon } from "lucide-react";
import { iconSize } from "../icons/Icon";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import * as React from "react";
import { Children, useEffect, useState } from "react";
import { Command as CommandPrimitive } from "cmdk";
import { cls } from "../util";

import { Separator } from "./Separator";
import { Chip } from "./Chip";
import { SelectInputLabel } from "./common/SelectInputLabel";
import {
    defaultBorderMixin,
    fieldBackgroundDisabledMixin,
    fieldBackgroundHoverMixin,
    fieldBackgroundInvisibleMixin,
    fieldBackgroundMixin,
    focusedDisabled
} from "../styles";
import { useInjectStyles } from "../hooks";
import { usePortalContainer } from "../hooks/PortalContainerContext";

export type MultiSelectValue = string | number | boolean;

// Make the context properly generic
interface MultiSelectContextProps<T extends MultiSelectValue = string> {
    fieldValue?: T[];
    onItemClick: (v: T) => void;
}

// Create a proper generic context
export const MultiSelectContext = React.createContext<MultiSelectContextProps<MultiSelectValue>>(null! as MultiSelectContextProps<MultiSelectValue>);

/**
 * Props for MultiSelect component
 */
interface MultiSelectProps<T extends MultiSelectValue = string> {
    modalPopover?: boolean;
    className?: string;
    open?: boolean,
    /** Put on the trigger button, so a `<label htmlFor>` can name it. */
    id?: string,
    onOpenChange?: (open: boolean) => void,
    value?: T[],
    inputClassName?: string,
    onValueChange?: (updatedValue: T[]) => void,
    placeholder?: React.ReactNode,
    size?: "smallest" | "small" | "medium" | "large",
    useChips?: boolean,
    label?: React.ReactNode | string,
    disabled?: boolean,
    error?: boolean,
    includeSelectAll?: boolean,
    includeClear?: boolean,
    inputRef?: React.Ref<HTMLButtonElement>,
    invisible?: boolean,
    /**
     * Whether the trigger draws its own chevron. A table cell turns it off:
     * the cell draws one opener for every kind of editor, in the same place.
     */
    chevron?: boolean,
    /**
     * Positions the list against this element instead of the trigger. A
     * table cell passes itself: chips that wrap make the trigger taller than
     * the cell that clips it, and the list belongs under what can be seen.
     */
    anchorRef?: React.RefObject<HTMLElement | null>,
    /**
     * Replaces everything the trigger draws — the values, the box, its
     * padding, its height and the chevron — with this node. For a caller that
     * frames the select itself: a table cell passes the preview it shows at
     * rest, so selecting the cell moves nothing.
     */
    triggerContent?: React.ReactNode,
    children: React.ReactNode;
    renderValues?: (values: T[]) => React.ReactNode;
    portalContainer?: HTMLElement | null;
    /**
     * Accessible name for the trigger.
     *
     * Without it the name is whatever the button happens to contain — the
     * selected chips, or nothing at all when the field is empty — so an empty
     * multi-select announced itself as an unnamed button. `label` cannot serve:
     * an entity form passes an element there, because the label carries the
     * property's type icon.
     */
    "aria-label"?: string;
}

/**
 * The popover's trigger, or — given an anchor — a plain child beside a
 * `Popover.Anchor` on that element. Not both: Radix's trigger registers itself
 * as the anchor through a ref callback, which under StrictMode runs again
 * after the custom anchor's effect and wins, leaving the list anchored to a
 * trigger the custom anchor then unmounts. The button toggles the list itself.
 */
function MultiSelectTrigger({ anchorRef, children }: {
    anchorRef?: React.RefObject<HTMLElement | null>;
    children: React.ReactElement;
}) {
    if (!anchorRef)
        return <PopoverPrimitive.Trigger asChild>{children}</PopoverPrimitive.Trigger>;
    return <>
        <PopoverPrimitive.Anchor virtualRef={anchorRef}/>
        {children}
    </>;
}

// Use generic type for the forwarded ref
export const MultiSelect = React.forwardRef<
    HTMLButtonElement,
    MultiSelectProps
>(
    (
        {
            value,
            id,
            size = "large",
            label,
            error,
            onValueChange,
            invisible,
            chevron = true,
            anchorRef,
            triggerContent,
            disabled,
            placeholder,
            modalPopover = true,
            includeClear = true,
            includeSelectAll = true,
            useChips = true,
            className,
            inputClassName,
            inputRef,
            children,
            renderValues,
            open,
            onOpenChange,
            portalContainer,
            "aria-label": ariaLabel
        },
        ref
    ) => {
        const [isMounted, setIsMounted] = useState(false);
        const [isPopoverOpen, setIsPopoverOpen] = useState(open ?? false);
        const [selectedValues, setSelectedValues] = useState<string[]>(value ?? []);
        // Snapshot of selected values captured when the popover opens.
        // Selected items float to the top based on this snapshot so clicking
        // an item never jumps it away from the cursor mid-selection; ordering
        // updates only when the menu is closed and reopened.
        const [openSelectedSnapshot, setOpenSelectedSnapshot] = useState<string[]>(() => value ?? []);
        const searchInputRef = React.useRef<HTMLInputElement | null>(null);

        // Get the portal container from context
        const contextContainer = usePortalContainer();

        // Prioritize manual prop, fallback to context container
        const finalContainer = (portalContainer ?? contextContainer ?? undefined) as HTMLElement | undefined;

        useEffect(() => {
            setIsMounted(true);
        }, []);

        const onPopoverOpenChange = (nextOpen: boolean) => {
            if (nextOpen) {
                setOpenSelectedSnapshot([...selectedValues]);
            }
            setIsPopoverOpen(nextOpen);
            onOpenChange?.(nextOpen);
        }

        useEffect(() => {
            if (open) {
                setOpenSelectedSnapshot((prev) => (isPopoverOpen ? prev : [...selectedValues]));
            }
            setIsPopoverOpen(open ?? false);
            // eslint-disable-next-line react-hooks/exhaustive-deps -- follows the controlled `open` prop only; the selection is snapshotted at that moment on purpose, so a toggle during an open session does not re-run it
        }, [open]);

        // Reorder children stably: items that were selected when the popover
        // opened appear first, preserving original relative order within each
        // group. Toggling an item during an open session does NOT move it.
        const orderedChildren = React.useMemo(() => {
            if (openSelectedSnapshot.length === 0) return children;
            const snapshotSet = new Set(openSelectedSnapshot.map(String));
            const selectedNodes: React.ReactNode[] = [];
            const unselectedNodes: React.ReactNode[] = [];
            Children.forEach(children, (child) => {
                if (React.isValidElement<MultiSelectItemProps>(child)
                    && child.props.value !== undefined
                    && child.props.value !== null
                    && snapshotSet.has(String(child.props.value))) {
                    selectedNodes.push(child);
                } else {
                    unselectedNodes.push(child);
                }
            });
            return [...selectedNodes, ...unselectedNodes];
        }, [children, openSelectedSnapshot]);

        // Every option's value, as the strings an option click reports. Not
        // filtered through `Boolean`: an option whose value is "" is an option.
        const allValues = React.useMemo(() => {
            const values: string[] = [];
            Children.forEach(children, (child) => {
                if (React.isValidElement<MultiSelectItemProps>(child)
                    && child.props.value !== undefined && child.props.value !== null) {
                    values.push(String(child.props.value));
                }
            });
            return values;
        }, [children]);

        const allSelected = allValues.length > 0
            && allValues.every(v => selectedValues.some(s => String(s) === v));

        const optionsMap = React.useMemo(() => {
            const map = new Map<string, React.ReactNode>();
            Children.forEach(children, (child) => {
                if (React.isValidElement<MultiSelectItemProps>(child)) {
                    map.set(String(child.props.value), child.props.children);
                }
            });
            return map;
        }, [children]);

        React.useEffect(() => {
            setSelectedValues(value ?? []);
        }, [value]);

        // Every edit goes through here: the options, (Select All), Backspace in
        // the search box, and the chip and clear icons, which sit inside the
        // trigger and so are not stopped by the button's native `disabled`.
        const updateValues = React.useCallback((values: string[]) => {
            if (disabled) return;
            setSelectedValues(values);
            onValueChange?.(values);
        }, [onValueChange, disabled]);

        const onItemClick = React.useCallback((newValue: MultiSelectValue) => {
            let newSelectedValues: string[];
            if (selectedValues.some(v => String(v) === String(newValue))) {
                newSelectedValues = selectedValues.filter(v => String(v) !== String(newValue));
            } else {
                newSelectedValues = [...selectedValues, String(newValue)];
            }
            updateValues(newSelectedValues);
        }, [selectedValues, updateValues]);

        const handleInputKeyDown = (
            event: React.KeyboardEvent<HTMLInputElement>
        ) => {
            if (event.key === "Enter") {
                onPopoverOpenChange(true);
            } else if (event.key === "Backspace" && !event.currentTarget.value) {
                const newSelectedValues = [...selectedValues];
                newSelectedValues.pop();
                updateValues(newSelectedValues);
            }
        };

        const toggleOption = (value: string) => {
            const newSelectedValues = selectedValues.some(v => String(v) === String(value))
                ? selectedValues.filter(v => String(v) !== String(value))
                : [...selectedValues, value];
            updateValues(newSelectedValues);
        };

        const handleClear = () => {
            updateValues([]);
        };

        const handleTogglePopover = () => {
            onPopoverOpenChange(!isPopoverOpen);
        };

        const toggleAll = () => {
            if (allSelected) {
                handleClear();
            } else {
                updateValues(allValues);
            }
            onPopoverOpenChange(false);
        };

        // Scoped to this popover. Unscoped, it reached every other cmdk list on
        // the page — the relation and user selectors set their own height on
        // the list and got a second, competing scroll container inside it.
        useInjectStyles("MultiSelect", `
[data-multi-select-content] {
  transform-origin: var(--radix-popover-content-transform-origin);
  animation: multiSelectDirectionalIn 120ms cubic-bezier(0.16, 1, 0.3, 1);
  will-change: transform, opacity;
}
[data-multi-select-content] [cmdk-group] {
  max-height: 45vh;
  overflow-y: auto;
}
@keyframes multiSelectDirectionalIn {
  from {
    opacity: 0;
    transform: scale(0.96);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}
@media (prefers-reduced-motion: reduce) {
  [data-multi-select-content] {
    animation: none;
  }
} `)

        const contextValue = React.useMemo(() => ({
            fieldValue: selectedValues,
            onItemClick
        }), [selectedValues, onItemClick]);

        const bare = triggerContent !== undefined;

        return (
            <MultiSelectContext.Provider value={contextValue}>

                {typeof label === "string" ? <SelectInputLabel error={error}>{label}</SelectInputLabel> : label}

                <PopoverPrimitive.Root
                    open={isMounted && isPopoverOpen}
                    onOpenChange={onPopoverOpenChange}
                    modal={modalPopover}
                >
                    <MultiSelectTrigger anchorRef={anchorRef}>
                        <button
                            ref={inputRef ?? ref}
                            id={id}
                            disabled={disabled}
                            aria-invalid={error || undefined}
                            aria-label={ariaLabel ?? (typeof label === "string" ? label : undefined)}
                            onClick={handleTogglePopover}
                            className={bare
                                ? cls("relative flex items-center w-full text-start select-none outline-none focus:outline-none focus-visible:outline-none", className, inputClassName)
                                : cls(
                                // The control height, plus the 1px hairline on
                                // each side when the field has one. `TextField`,
                                // `Select` and `DateTimeField` set the height on
                                // an inner element and draw the border around
                                // it, so a bordered field is N + 2. This button
                                // is both the box and the border, and under
                                // border-box sizing the border ate into N: a
                                // multi-select stood 2px short of every field
                                // beside it. An invisible one has no border and
                                // stays N, like theirs.
                                invisible
                                    ? { smallest: "min-h-[28px]", small: "min-h-[32px]", medium: "min-h-[40px]", large: "min-h-[48px]" }[size]
                                    : { smallest: "min-h-[30px]", small: "min-h-[34px]", medium: "min-h-[42px]", large: "min-h-[50px]" }[size],
                                {
                                    // Kept tight so the min-height above governs:
                                    // py-2 plus a medium Chip overflowed it and made
                                    // smallest/small render at the same height.
                                    "py-0": size === "smallest",
                                    "py-0.5": size === "small",
                                    "py-1": size === "medium" || size === "large"
                                },
                                {
                                    "px-2": size === "small" || size === "smallest",
                                    "px-4": size === "medium" || size === "large"
                                },
                                "select-none rounded-lg text-sm",
                                // No `ring-0` here: it removed the only focus
                                // indicator the trigger had, so tabbing onto an
                                // enum-array field changed nothing on screen.
                                "outline-none focus:outline-none focus-visible:outline-none",
                                invisible ? fieldBackgroundInvisibleMixin : fieldBackgroundMixin,
                                // An invisible field has no hover fill of its own: whatever frames it (a table cell) carries the hover.
                disabled ? fieldBackgroundDisabledMixin : (invisible ? "" : fieldBackgroundHoverMixin),
                                "relative flex items-center",
                                className,
                                inputClassName
                            )}
                        >
                            {bare ? triggerContent : selectedValues.length > 0 ? (
                                <div className="flex justify-between items-center w-full">
                                    <div className="flex flex-wrap items-center gap-1.5 text-start">
                                        {renderValues && renderValues(selectedValues)}
                                        {!renderValues && selectedValues.map((value) => {

                                            const optionChildren = optionsMap.get(String(value));
                                            if (!useChips) {
                                                return optionChildren;
                                            }
                                            return (
                                                <Chip
                                                    size={size === "smallest" || size === "small" ? "smallest" : "small"}
                                                    key={String(value)}
                                                    className={cls("flex flex-row items-center p-1")}
                                                >
                                                    {optionChildren}
                                                    <XIcon
                                                        size={iconSize.smallest}
                                                        onClick={(event) => {
                                                            event.stopPropagation();
                                                            toggleOption(value);
                                                        }}
                                                    />
                                                </Chip>
                                            );
                                        })}
                                    </div>
                                    <div className="flex items-center justify-between">
                                        {includeClear && <XIcon
                                            className={"ml-4"}
                                            size={iconSize.small}
                                            onClick={(event) => {
                                                event.stopPropagation();
                                                handleClear();
                                            }}
                                        />}
                                        {chevron && <div className={cls("px-2 h-full flex items-center")}>
                                            <ChevronDownIcon size={size === "large" ? iconSize.medium : iconSize.small}
                                                className={cls("transition", isPopoverOpen ? "rotate-180" : "")}/>
                                        </div>}
                                    </div>
                                </div>
                            ) : (
                                <div className="flex items-center justify-between w-full mx-auto">
                                    <span className="text-sm">
                                        {placeholder}
                                    </span>
                                    {chevron && <div className={cls("px-2 h-full flex items-center")}>
                                        <ChevronDownIcon size={size === "large" ? iconSize.medium : iconSize.small}
                                            className={cls("transition", isPopoverOpen ? "rotate-180" : "")}/>
                                    </div>}
                                </div>
                            )}
                        </button>
                    </MultiSelectTrigger>
                    <PopoverPrimitive.Portal container={finalContainer}>
                        <PopoverPrimitive.Content
                            data-multi-select-content
                            className={cls("z-50 overflow-hidden border bg-surface-card rounded-lg w-[400px]", defaultBorderMixin)}
                            align="start"
                            sideOffset={8}
                            onOpenAutoFocus={(event) => {
                                if (searchInputRef.current) {
                                    event.preventDefault();
                                    searchInputRef.current.focus();
                                }
                            }}
                            onEscapeKeyDown={() => onPopoverOpenChange(false)}
                        >
                            <CommandPrimitive>
                                <div className={"flex flex-row items-center"}>
                                    <CommandPrimitive.Input
                                        ref={searchInputRef}
                                        className={cls(focusedDisabled, "bg-transparent outline-none flex-1 h-full w-full m-4 flex-grow text-surface-accent-900 dark:text-white")}
                                        placeholder="Search..."
                                        onKeyDown={handleInputKeyDown}
                                    />
                                    {selectedValues.length > 0 && (
                                        <div
                                            onClick={handleClear}
                                            className="text-sm justify-center cursor-pointer py-3 px-4 text-text-secondary dark:text-text-secondary-dark">
                                            Clear
                                        </div>
                                    )}
                                </div>
                                <Separator orientation={"horizontal"} className={"my-0"}/>
                                <CommandPrimitive.List>
                                    <CommandPrimitive.Empty className={"px-4 py-2 text-sm text-text-secondary dark:text-text-secondary-dark"}>
                                        No results found.
                                    </CommandPrimitive.Empty>
                                    <CommandPrimitive.Group>
                                        {includeSelectAll && <CommandPrimitive.Item
                                            key="all"
                                            onSelect={toggleAll}
                                            className={
                                                cls(
                                                    "flex flex-row items-center gap-1.5",
                                                    "cursor-pointer",
                                                    "m-1",
                                                    "ring-offset-transparent",
                                                    "p-1 rounded-md aria-[selected=true]:outline-none aria-[selected=true]:ring-2 aria-[selected=true]:ring-primary aria-[selected=true]:ring-primary/75 aria-[selected=true]:ring-offset-2",
                                                    "aria-[selected=true]:bg-surface-active",
                                                    "cursor-pointer p-2 rounded-md aria-[selected=true]:bg-surface-active"
                                                )
                                            }
                                        >
                                            <InnerCheckBox checked={allSelected}/>
                                            <span className={"text-sm text-text-secondary dark:text-text-secondary-dark"}>(Select All)</span>
                                        </CommandPrimitive.Item>}
                                        {orderedChildren}
                                    </CommandPrimitive.Group>
                                </CommandPrimitive.List>
                            </CommandPrimitive>
                        </PopoverPrimitive.Content>
                    </PopoverPrimitive.Portal>
                </PopoverPrimitive.Root>
            </MultiSelectContext.Provider>
        );
    }
);

MultiSelect.displayName = "MultiSelect";

export interface MultiSelectItemProps<T extends MultiSelectValue = string> {
    value: T;
    children?: React.ReactNode,
    className?: string;
}

export const MultiSelectItem = React.memo(function MultiSelectItem<T extends MultiSelectValue = string>({
    children,
    value,
    className
}: MultiSelectItemProps<T>) {
    const context = React.useContext(MultiSelectContext);
    if (!context) throw new Error("MultiSelectItem must be used inside a MultiSelect");
    const {
        fieldValue,
        onItemClick
    } = context;

    const isSelected = (fieldValue ?? []).some(v => String(v) === String(value));

    return <CommandPrimitive.Item
        onMouseDown={(e) => {
            e.preventDefault();
            e.stopPropagation();
        }}
        onSelect={(_) => {
            onItemClick(value);
        }}
        className={cls(
            "flex flex-row items-center gap-1.5",
            isSelected ? "bg-surface-active" : "",
            "cursor-pointer",
            "m-1",
            "ring-offset-transparent",
            "p-1 rounded-md aria-[selected=true]:outline-none aria-[selected=true]:ring-2 aria-[selected=true]:ring-primary aria-[selected=true]:ring-primary/75 aria-[selected=true]:ring-offset-2",
            "aria-[selected=true]:bg-surface-active",
            "cursor-pointer p-2 rounded-md aria-[selected=true]:bg-surface-active",
            "text-surface-accent-700 dark:text-surface-accent-300",
            className
        )}
    >
        <InnerCheckBox checked={isSelected}/>
        {children}
    </CommandPrimitive.Item>;
});

const InnerCheckBox = React.memo(function InnerCheckBox({ checked }: { checked: boolean }) {
    return <div className={cls(
        "p-2",
        "w-8 h-8",
        "inline-flex items-center justify-center text-sm font-medium focus:outline-none transition-colors ease-in-out duration-150"
    )}>
        <div
            className={cls(
                "border-2 relative transition-colors ease-in-out duration-150",
                "w-4 h-4 rounded-sm flex items-center justify-center",
                (checked ? "bg-primary" : "bg-surface-card"),
                (checked) ? "text-on-primary" : "",
                (checked ? "border-transparent" : "border-surface-accent-800 dark:border-surface-accent-200")
            )}>
            {checked && <CheckIcon size={iconSize.smallest} className={"absolute"}/>}
        </div>
    </div>
});
