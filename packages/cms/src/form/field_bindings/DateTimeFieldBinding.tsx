import type { FieldProps } from "../../types/fields";
import type { DateProperty } from "@corabase/cms-types";
import React, { useContext } from "react";

import { FieldHelperText } from "../components/FieldHelperText";
import { InspectorClearButton } from "../components/InspectorClearButton";
import { LabelWithIcon } from "../components/LabelWithIcon";
import { FormDensityContext } from "../FormFieldsContext";
import { useCustomizationController } from "@corabase/app";
import { getIconForProperty } from "../../util/property_utils";
import { DateTimeField } from "@corabase/ui";
import { getDatePropertyMode, getDatePropertyTimezone } from "../../preview/util";

type DateTimeFieldProps = FieldProps<DateProperty>;

/**
 * Field that allows selecting a date
 *
 * This is one of the internal components that get mapped natively inside forms
 * and tables to the specified properties.
 * @group Form fields
 */
export function DateTimeFieldBinding({
    propertyKey,
    value,
    setValue,
    autoFocus,
    error,
    showError,
    disabled,
    touched,
    property,
    includeDescription,
    hideLabel,
    size = "large"
}: DateTimeFieldProps) {

    const { locale } = useCustomizationController();
    const isInspector = useContext(FormDensityContext) === "inspector";
    const internalValue = value || null;

    // In the rail the kit's clear button — placed for a full-size box, over
    // the value's right end — has no room, so the field draws a compact one
    // after the control instead.
    const inspectorClearable = isInspector && Boolean(property.admin?.clearable) && !disabled && internalValue !== null;

    // The form's `size`, like every other control. It was dropped here, so a
    // date field drew at the kit's own default whatever the form asked for:
    // while the form was `small`, 16px taller than the 32px text fields
    // beside it.
    const field = (
        <DateTimeField
            size={size}
            value={internalValue}
            onChange={(dateValue) => setValue(dateValue)}
            mode={getDatePropertyMode(property)}
            timezone={getDatePropertyTimezone(property)}
            clearable={isInspector ? false : property.admin?.clearable}
            invisible={isInspector}
            pickerButton={true}
            locale={locale}
            error={showError}
            disabled={disabled}
            label={hideLabel ? undefined : <LabelWithIcon
                icon={getIconForProperty(property, "small")}
                required={property.validation?.required}
                className={showError ? "text-red-500 dark:text-red-500" : "text-text-secondary dark:text-text-secondary-dark"}
                title={property.name ?? propertyKey}/>}
            // The entity form sets `hideLabel` for every field FieldBlock
            // labels on its behalf, and FieldBlock's label is a <span> that
            // points at nothing — so without this the control is nameless.
            aria-label={hideLabel ? (property.name ?? propertyKey) : undefined}
            // 16px under the label, as the text field beside it: the 64px
            // labelled box is sized for a 24px line.
            inputClassName={
                isInspector
                    ? "text-xs tabular-nums min-h-[30px] px-2 -mx-2 rounded-md hover:bg-surface-hover"
                    : (!hideLabel && size === "large" ? "text-base" : undefined)
            }
        />
    );

    return (
        <>
            {/* Drawn whether or not there is a value, so setting one does not
                remount the input under the focus. */}
            {isInspector
                ? <div className="group/clear flex items-center gap-1 min-w-0">
                    <div className="flex-1 min-w-0">{field}</div>
                    {inspectorClearable && <InspectorClearButton onClear={() => setValue(null)}/>}
                </div>
                : field}

            <FieldHelperText includeDescription={includeDescription}
                showError={showError}
                error={error}
                disabled={disabled}
                property={property}/>

        </>
    );
}
