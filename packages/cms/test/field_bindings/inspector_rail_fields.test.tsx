/**
 * @jest-environment jsdom
 */
import React from "react";
import type { DateProperty, StringProperty } from "@corabase/cms-types";
import { describe, expect, it, jest } from "@jest/globals";
import { fireEvent, render, screen } from "@testing-library/react";

import { SelectFieldBinding } from "../../src/form/field_bindings/SelectFieldBinding";
import { DateTimeFieldBinding } from "../../src/form/field_bindings/DateTimeFieldBinding";
import { FieldBlock } from "../../src/form/components/FieldBlock";
import { FormDensityContext } from "../../src/form/FormFieldsContext";
import { fakeFormContext } from "../helpers/fakes";

jest.mock("@corabase/app", () => {
    const overrides: Record<string, unknown> = {
        useCustomizationController: () => ({ plugins: [], propertyConfigs: {}, locale: undefined })
    };
    return new Proxy({}, {
        get: (_t, key: string | symbol) =>
            (typeof key === "string" && key in overrides)
                ? overrides[key]
                : (jest.requireActual("@corabase/app") as Record<string | symbol, unknown>)[key]
    });
});

/** `t("clear")`: the key without the app's translations loaded, "Clear" in the app. */
const CLEAR = /^clear$/i;

/** The text of what an element's `aria-describedby` points at. */
function accessibleDescription(element: HTMLElement): string {
    return (element.getAttribute("aria-describedby") ?? "")
        .split(/\s+/)
        .filter(Boolean)
        .map((id) => document.getElementById(id)?.textContent ?? "")
        .join(" ");
}

/**
 * A field placed in the form rail (the inspector density) keeps what it has in
 * the form.
 *
 *  - A clearable select or date lost its clear control there: the rail's ghost
 *    controls had no room for the full-size adornment, so it was switched off
 *    rather than redrawn. The rail draws a compact one after the control.
 *  - A field's description was only a hover tooltip on the label, a cell no
 *    keyboard, screen reader or finger reaches. It now describes the control.
 */

const common = {
    setFieldValue: () => undefined,
    error: undefined,
    showError: false,
    disabled: false,
    autoFocus: false,
    touched: false,
    includeDescription: false,
    isSubmitting: false,
    partOfArray: false,
    context: fakeFormContext({})
};

const status: StringProperty = {
    type: "string",
    name: "Status",
    enum: [
        { id: "draft", label: "Draft" },
        { id: "published", label: "Published" }
    ],
    admin: { clearable: true }
};

const publishedAt: DateProperty = {
    type: "date",
    name: "Published at",
    admin: { clearable: true }
};

function inRail(children: React.ReactNode) {
    return render(<FormDensityContext.Provider value="inspector">{children}</FormDensityContext.Provider>);
}

describe("a clearable field in the rail", () => {

    it("a select keeps a clear control, and it clears the value", () => {
        const values: unknown[] = [];
        inRail(<SelectFieldBinding {...common}
            propertyKey="status"
            value="draft"
            setValue={(value: unknown) => values.push(value)}
            property={status}/>);

        const clear = screen.getByRole("button", { name: CLEAR });
        fireEvent.click(clear);
        expect(values).toEqual([null]);
    });

    it("the select's clear control is hidden only while nothing hovers or focuses the row, and never on a touch screen", () => {
        inRail(<SelectFieldBinding {...common}
            propertyKey="status"
            value="draft"
            setValue={() => undefined}
            property={status}/>);
        const clear = screen.getByRole("button", { name: CLEAR });
        for (const className of ["opacity-0", "group-hover/clear:opacity-100", "group-focus-within/clear:opacity-100", "focus-visible:opacity-100", "[@media(hover:none)]:opacity-100"]) {
            expect(clear.classList.contains(className)).toBe(true);
        }
        expect(clear.tabIndex).not.toBe(-1);
        expect(clear.closest(".group\\/clear")).not.toBeNull();
    });

    it("an empty select has nothing to clear", () => {
        inRail(<SelectFieldBinding {...common}
            propertyKey="status"
            value={null}
            setValue={() => undefined}
            property={status}/>);
        expect(screen.queryByRole("button", { name: CLEAR })).toBeNull();
    });

    it("a select that is not clearable has no clear control", () => {
        inRail(<SelectFieldBinding {...common}
            propertyKey="status"
            value="draft"
            setValue={() => undefined}
            property={{ ...status, admin: undefined }}/>);
        expect(screen.queryByRole("button", { name: CLEAR })).toBeNull();
    });

    it("a date keeps a clear control, and it clears the value", () => {
        const values: unknown[] = [];
        inRail(<DateTimeFieldBinding {...common}
            propertyKey="published_at"
            value={new Date("2026-11-30T10:00:00Z")}
            setValue={(value: unknown) => values.push(value)}
            hideLabel
            property={publishedAt}/>);

        fireEvent.click(screen.getByRole("button", { name: CLEAR }));
        expect(values).toEqual([null]);
    });
});

describe("a rail field with a description", () => {

    it("describes the field's control with it", () => {
        inRail(
            <FieldBlock propertyKey="status"
                property={{ ...status, description: "Where the post is in review" }}
                showLabel
                density="inspector">
                <SelectFieldBinding {...common}
                    propertyKey="status"
                    value="draft"
                    setValue={() => undefined}
                    hideLabel
                    property={status}/>
            </FieldBlock>
        );
        const control = screen.getByRole("group", { name: "Status" });
        expect(accessibleDescription(control)).toBe("Where the post is in review");
        expect(control.contains(screen.getByRole("combobox", { name: "Status" }))).toBe(true);
    });
});
