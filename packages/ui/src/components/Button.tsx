"use client";
import React from "react";
import { cls } from "../util";
import { type ButtonSize, controlHeightMixin, controlPaddingMixin } from "../styles";

type ButtonOwnProps<C extends React.ElementType> = {
    children?: React.ReactNode;
    variant?: "filled" | "outlined" | "text";
    disabled?: boolean;
    color?: "primary" | "secondary" | "text" | "error" | "neutral";
    size?: ButtonSize;
    startIcon?: React.ReactNode;
    fullWidth?: boolean;
    className?: string;
    component?: C;
    onClick?: React.MouseEventHandler<HTMLElement>;
};

/**
 * The kit's own props, plus those of the element it renders (`button`, or
 * `component`). It used to intersect with `ComponentPropsWithoutRef` of a bare
 * `ElementType`, which is as good as `any`: any misspelt or invented prop on
 * the most-used control in the product compiled, and landed on the DOM.
 */
export type ButtonProps<C extends React.ElementType = "button"> =
    ButtonOwnProps<C> & Omit<React.ComponentPropsWithoutRef<C>, keyof ButtonOwnProps<C>>;

/**
 * Padding and gap for a button with a `startIcon`, per size: the side padding
 * of `controlPaddingMixin` on the icon side, 4px more on the label side.
 */
const startIconPaddingMixin = {
    smallest: "pl-2 pr-3 gap-1",
    small: "pl-2 pr-3 gap-1.5",
    medium: "pl-3 pr-4 gap-1.5",
    large: "pl-4 pr-5 gap-2",
    xl: "pl-6 pr-7 gap-2.5",
    "2xl": "pl-10 pr-11 gap-3"
} as const satisfies Record<ButtonSize, string>;

const ButtonInner = React.memo(React.forwardRef<
    HTMLButtonElement,
    ButtonProps<React.ElementType>
>(({
       children,
       className,
       variant = "filled",
       disabled = false,
       size = "medium",
       startIcon = null,
       fullWidth = false,
       component: Component,
       color = "neutral",
       ...props
   }: ButtonProps<React.ElementType>, ref) => {

    // Every icon in a button is 16px beside the 14px label, at every size,
    // whatever the call site passed: a CSS size outranks the `width`/`height`
    // a lucide icon writes, so an unsized icon (lucide's 24px default) and an
    // explicitly sized one end up the same. `shrink-0` keeps flex from
    // squashing it.
    const baseClasses =
        "typography-button h-fit rounded-lg whitespace-nowrap inline-flex items-center justify-center p-2 px-4 focus:outline-none transition-colors ease-in-out duration-150 gap-2 [&>svg]:size-4 [&>svg]:shrink-0";

    const buttonClasses = cls({
        "w-full": fullWidth,
        "w-fit": !fullWidth,

        // Filled Variants
        // The default focus ring is an inset ring in the primary colour, which on
        // a fill of that same colour (or the rose, or the red) is invisible: a
        // keyboard user tabbing to the one main action on a screen saw nothing
        // change. A white ring inside the fill reads on all three.
        "border border-primary bg-primary focus-visible:ring-on-primary/90 text-on-primary hover:text-on-primary hover:brightness-105": variant === "filled" && color === "primary" && !disabled,
        "border border-secondary bg-secondary focus-visible:ring-on-secondary/90 text-on-secondary hover:text-on-secondary hover:brightness-105": variant === "filled" && color === "secondary" && !disabled,
        "border border-red-600 bg-red-600 hover:bg-red-700 focus-visible:ring-white/90 text-white hover:text-white": variant === "filled" && color === "error" && !disabled,
        "border border-hairline-strong bg-surface-raised hover:bg-surface-raised-hover text-text-primary hover:text-text-primary dark:text-text-primary-dark hover:dark:text-text-primary-dark": variant === "filled" && color === "text" && !disabled,
        "border border-transparent bg-surface-raised hover:bg-surface-raised-hover text-text-primary hover:text-text-primary dark:text-text-primary-dark hover:dark:text-text-primary-dark": variant === "filled" && color === "neutral" && !disabled,

        // Text Variants
        "border border-transparent text-primary hover:text-primary hover:bg-surface-hover": variant === "text" && color === "primary" && !disabled,
        "border border-transparent text-secondary hover:text-secondary hover:bg-surface-hover": variant === "text" && color === "secondary" && !disabled,
        "border border-transparent text-red-600 hover:text-red-600 hover:bg-red-600/10": variant === "text" && color === "error" && !disabled,
        "border border-transparent text-text-primary hover:text-text-primary dark:text-text-primary-dark hover:dark:text-text-primary-dark hover:bg-surface-hover": variant === "text" && color === "text" && !disabled,
        "border border-transparent text-text-primary hover:text-text-primary dark:text-text-primary-dark dark:hover:text-text-primary-dark hover:bg-surface-hover": variant === "text" && color === "neutral" && !disabled,

        // Outlined Variants
        "border border-primary text-primary hover:text-primary hover:bg-primary-bg hover:bg-primary/10": variant === "outlined" && color === "primary" && !disabled,
        "border border-secondary text-secondary hover:text-secondary hover:bg-secondary-bg": variant === "outlined" && color === "secondary" && !disabled,
        "border border-red-500 text-red-600 hover:text-white hover:bg-red-600": variant === "outlined" && color === "error" && !disabled,
        "border border-hairline-strong text-text-primary hover:text-text-primary dark:text-text-primary-dark hover:bg-surface-hover": variant === "outlined" && color === "text" && !disabled,
        "border border-hairline-strong text-text-primary dark:text-text-primary-dark hover:bg-surface-hover": variant === "outlined" && color === "neutral" && !disabled,

        // Disabled states for all variants
        "text-text-disabled dark:text-text-disabled-dark": disabled,
        "border border-transparent opacity-50": variant === "text" && disabled,
        "border border-hairline-strong opacity-50": variant === "outlined" && disabled,
        "border border-transparent bg-surface-raised": variant === "filled" && disabled
    });

    // Height comes from the shared control scale (see styles.ts) so a Button
    // and a TextField at the same `size` line up. Vertical padding is dropped:
    // the button is an inline-flex box centring its content inside min-height.
    //
    // With a start icon the padding is asymmetric and the gap tighter: the
    // icon's box carries a few pixels of empty space around the glyph, so
    // even padding and an 8px gap read as icon · gap · label in three equal
    // parts with the label squeezed against the right edge. Here the gap is
    // the smallest space, the icon side next, the label side the largest.
    const sizeClasses = cls("py-0", controlHeightMixin[size],
        startIcon ? startIconPaddingMixin[size] : controlPaddingMixin[size],
        size === "smallest" && "text-xs");

    const iconColorClass = (color === "neutral" || color === "text") && !disabled
        ? "[&>svg]:text-surface-accent-500 dark:[&>svg]:text-surface-accent-300"
        : "";

    if (Component) {
        return (
            <Component
                ref={ref}
                onClick={props.onClick}
                className={cls(baseClasses, buttonClasses, sizeClasses, iconColorClass, className)}
                {...props}>
                {startIcon}
                {children}
            </Component>
        );
    }

    return (
        <button ref={ref as React.Ref<HTMLButtonElement>}
                type={props.type ?? "button"}
                onClick={props.onClick}
                className={cls(baseClasses, buttonClasses, sizeClasses, iconColorClass, className)}
                disabled={disabled}
                data-variant={variant}
                data-size={size}
                {...props as React.ButtonHTMLAttributes<HTMLButtonElement>}>
            {startIcon}
            {children}
        </button>
    );

}));

ButtonInner.displayName = "Button"

export const Button = ButtonInner as
    <C extends React.ElementType = "button">(props: ButtonProps<C> & React.RefAttributes<HTMLButtonElement>) => React.ReactElement | null;
