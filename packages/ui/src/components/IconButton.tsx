"use client";
import React from "react";
import { cls } from "../util";

type IconButtonOwnProps<C extends React.ElementType> = {
    size?: "medium" | "small" | "smallest" | "large";
    variant?: "ghost" | "filled",
    shape?: "circular" | "square",
    disabled?: boolean;
    toggled?: boolean;
    component?: C;
    onClick?: React.MouseEventHandler<HTMLElement>;
    className?: string;
    children?: React.ReactNode;
    "aria-label"?: string;
};

/**
 * The kit's own props, plus those of the element it renders (`button`, or
 * `component`). Typed against that element rather than `any`: a misspelt or
 * invented prop is a compile error, not an attribute on the DOM. `color` is
 * left out — it is an obsolete HTML attribute that does nothing, and callers
 * wrote `color="primary"` expecting the accent icon `Button`'s `color` gives.
 */
export type IconButtonProps<C extends React.ElementType = "button"> =
    IconButtonOwnProps<C> & Omit<React.ComponentPropsWithoutRef<C>, keyof IconButtonOwnProps<C> | "color">;

const buttonClasses = "motion-safe:hover:scale-[1.04] motion-safe:active:scale-95 transition-transform";
// `[&>svg]:shrink-0` is load-bearing: without it flex compresses the icon to
// whatever width is left after padding, so an 18px icon in a 28px button
// rendered 12x18 — visibly squashed rather than merely small.
const baseClasses = "inline-flex items-center justify-center text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-primary/50 transition-colors ease-in-out duration-150 [&>svg]:shrink-0";
const colorClasses = "text-surface-accent-500 visited:text-surface-accent-500 dark:text-surface-accent-300 dark:visited:text-surface-accent-300";
// Padding stays a flat p-2 (as it always was). Callers pass their own icon
// sizes, so tightening it here shrinks the content box under an icon that was
// sized for the old one and makes the icon overflow. `shrink-0` above is what
// actually fixes the squashing — the icon keeps its own dimensions and simply
// eats into the padding.
const sizeClasses = {
    medium: "w-10 !h-10 min-w-10 min-h-10 p-2",
    small: "w-8 !h-8 min-w-8 min-h-8 p-2",
    smallest: "w-7 !h-7 min-w-7 min-h-7 p-2",
    large: "w-12 !h-12 min-w-12 min-h-12 p-2"
}
const shapeClasses = {
    circular: "rounded-full",
    // Continuous corners only on the square shape: on `rounded-full` a
    // squircle would replace the circle (see index.css).
    square: "rounded-md continuous-corners"
}

/** Icon size used when the caller doesn't set one on the child. */
const defaultIconSize = {
    smallest: 16,
    small: 18,
    medium: 20,
    large: 24
} as const;

const IconButtonInner = <C extends React.ElementType = "button">({
                                                                     children,
                                                                     className,
                                                                     size = "medium",
                                                                     variant = "ghost",
                                                                     shape = "circular",
                                                                     disabled,
                                                                     toggled,
                                                                     component,
                                                                     onClick,
                                                                     ...props
                                                                 }: IconButtonProps<C>, ref: React.ForwardedRef<HTMLButtonElement>) => {

    const bgClasses = variant === "ghost" ? "bg-transparent hover:bg-surface-hover" : "bg-surface-raised hover:bg-surface-raised-hover";
    const Component: React.ElementType = component || "button";
    const isNativeButton = Component === "button";

    // Give the icon a size that matches the button when the caller didn't pick
    // one. Without this a bare <IconButton size="smallest"><PencilIcon/></…>
    // renders lucide's 24px default inside a 28px button, so icon size ended up
    // depending on whether each call site happened to pass one — which is what
    // made a row of icon buttons look randomly sized. An explicit `size` on the
    // child always wins.
    const sizedChildren = React.Children.map(children, (child) => {
        if (!React.isValidElement(child)) return child;
        if ((child.props as { size?: unknown }).size !== undefined) return child;
        return React.cloneElement(child as React.ReactElement<{ size?: number }>,
            { size: defaultIconSize[size] });
    });
    return (
        <Component
            type={isNativeButton ? "button" : undefined}
            role={isNativeButton ? undefined : "button"}
            ref={ref}
            // Natively disabled, not only `aria-disabled`: a button that disables
            // itself on click keeps the focus, and Enter or Space fired it again.
            disabled={isNativeButton ? disabled : undefined}
            aria-disabled={disabled || undefined}
            tabIndex={disabled ? -1 : undefined}
            // Any other element has no native `disabled`, so the click is dropped here.
            onClick={disabled ? undefined : onClick}
            {...props}
            className={cls(
                disabled ? "opacity-50 pointer-events-none" : "cursor-pointer",
                toggled ? "outline outline-2 outline-primary" : "",
                "text-inherit dark:text-inherit",
                colorClasses,
                bgClasses,
                baseClasses,
                buttonClasses,
                shapeClasses[shape],
                sizeClasses[size],
                className
            )}>
            {sizedChildren}
        </Component>
    );
};

export const IconButton = React.forwardRef(IconButtonInner as React.ForwardRefRenderFunction<HTMLButtonElement, IconButtonProps<React.ElementType>>) as
    <C extends React.ElementType = "button">(props: IconButtonProps<C> & React.RefAttributes<HTMLButtonElement>) => React.ReactElement | null;
