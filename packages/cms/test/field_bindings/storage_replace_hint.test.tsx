/**
 * @jest-environment jsdom
 */
import React from "react";
import type { StringProperty } from "@corabase/cms-types";
import { describe, expect, it, jest } from "@jest/globals";
import { render, screen } from "@testing-library/react";

/**
 * A single-file field that holds a file says how to replace it, in the app's
 * language, and only while it can be replaced.
 *
 * "Drop or click to replace" was an English literal, and it was drawn on a
 * disabled field too, offering a drop that field refuses.
 */

jest.mock("@corabase/app", () => {
    const overrides: Record<string, unknown> = {
        useAuthController: () => ({ user: null }),
        useCustomizationController: () => ({ plugins: [], propertyConfigs: {}, locale: undefined }),
        useCorabaseContext: () => ({}),
        useSnackbarController: () => ({ open: jest.fn() }),
        useStorageSource: () => ({ uploadFile: jest.fn(), getDownloadURL: jest.fn(() => new Promise(() => undefined)), getSignedUrl: jest.fn(() => new Promise(() => undefined)) }),
        useStorageUploadController: () => ({
            internalValue: [{ id: 1, storagePathOrDownloadUrl: "author_pictures/a.png", size: "medium" }],
            setInternalValue: jest.fn(),
            onFilesAdded: jest.fn(),
            storage: {},
            onFileUploadComplete: jest.fn(),
            storagePathBuilder: () => "x",
            multipleFilesSupported: false,
            resolvedStorageSource: { uploadFile: jest.fn(), getDownloadURL: jest.fn(() => new Promise(() => undefined)), getSignedUrl: jest.fn(() => new Promise(() => undefined)) }
        })
    };
    return new Proxy({}, {
        get: (_target, key: string | symbol) =>
            (typeof key === "string" && key in overrides)
                ? overrides[key]
                : (jest.requireActual("@corabase/app") as Record<string | symbol, unknown>)[key]
    });
});

import { StorageUploadFieldBinding } from "../../src/form/field_bindings/StorageUploadFieldBinding";
import { fakeFormContext } from "../helpers/fakes";

const property: StringProperty = {
    type: "string",
    name: "Picture",
    storage: { storagePath: "author_pictures" }
};

const props = {
    propertyKey: "picture",
    value: "author_pictures/a.png",
    setValue: () => undefined,
    setFieldValue: () => undefined,
    error: undefined,
    showError: false,
    autoFocus: false,
    touched: false,
    includeDescription: false,
    isSubmitting: false,
    minimalistView: false,
    hideLabel: true,
    property,
    context: fakeFormContext({}, { id: "e1", path: "authors" })
};

/** `t("drag_drop_replace")`: the key, without the app's translations loaded. */
const REPLACE_HINT = "drag_drop_replace";

describe("a filled single-file field", () => {

    it("offers to replace the file, through the translations", () => {
        render(<StorageUploadFieldBinding {...props} disabled={false}/>);
        expect(screen.getByText(REPLACE_HINT)).toBeTruthy();
        expect(screen.queryByText("Drop or click to replace")).toBeNull();
    });

    it("offers nothing when its property is disabled", () => {
        render(<StorageUploadFieldBinding {...props}
            disabled={false}
            property={{ ...property, admin: { disabled: true } }}/>);
        expect(screen.queryByText(REPLACE_HINT)).toBeNull();
        expect(screen.queryByText("Drop or click to replace")).toBeNull();
    });

    it("takes no file when the disabled prop says so, whatever the property says", () => {
        // A field disabled through its props (a custom form, a read-only
        // view) stayed droppable and clickable: the binding read only the
        // property, the submit state and the form context.
        const { container } = render(<StorageUploadFieldBinding {...props} disabled={true}/>);
        const input = container.querySelector("input[type=file]");
        expect(input).not.toBeNull();
        expect((input as HTMLInputElement).disabled).toBe(true);
        const zone = input!.closest("[aria-disabled]");
        expect(zone).not.toBeNull();
        expect(zone!.getAttribute("aria-disabled")).toBe("true");
        expect(screen.queryByText(REPLACE_HINT)).toBeNull();
    });
});
