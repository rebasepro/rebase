/**
 * @jest-environment jsdom
 */
import React from "react";
import { describe, expect, it, jest } from "@jest/globals";
import { fireEvent, render, screen } from "@testing-library/react";

jest.mock("@corabase/app", () => ({
    useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en" } }),
    ErrorView: ({ error }: { error: unknown }) => <div role="alert">{String(error)}</div>
}));

import { SchemaBrowser } from "../src/components/SQLEditor/SchemaBrowser";
import { JSEditorSidebar } from "../src/components/JSEditor/JSEditorSidebar";

/**
 * Studio controls revealed on hover are shown where nothing can hover.
 *
 * The SQL schema browser's table and column actions and the JS editor's
 * "insert snippet" and "delete snippet" buttons sat at `opacity-0` until their
 * row was hovered. A touch screen never hovers, so they stayed invisible there
 * yet still took the tap. `[@media(hover:none)]:opacity-100` shows them on
 * such screens; a focus variant shows them to the keyboard.
 */

const TOUCH = "[@media(hover:none)]:opacity-100";

function hiddenAncestorOf(element: HTMLElement): HTMLElement | null {
    let node: HTMLElement | null = element;
    while (node) {
        if (node.classList.contains("opacity-0")) return node;
        node = node.parentElement;
    }
    return null;
}

function expectShownOnTouchAndFocus(control: HTMLElement) {
    const hidden = hiddenAncestorOf(control);
    expect(hidden).not.toBeNull();
    expect(hidden!.classList.contains(TOUCH)).toBe(true);
    const focusShown = hidden!.classList.contains("focus-within:opacity-100")
        || hidden!.classList.contains("focus-visible:opacity-100");
    expect(focusShown).toBe(true);
}

describe("hover-revealed Studio controls on a touch screen", () => {

    it("the schema browser shows a table's actions and a column's copy button", () => {
        render(
            <SchemaBrowser
                onTableClick={() => undefined}
                schemas={{ public: [{ schemaName: "public", tableName: "posts", columns: [{ name: "title", dataType: "text", isPrimaryKey: false }] }] }}
                isSchemaLoading={false}
                schemaError={null}
                onRetrySchema={() => undefined}
            />
        );
        expectShownOnTouchAndFocus(screen.getByRole("button", { name: "copy_table_name" }));
        fireEvent.click(screen.getByText("posts"));
        expectShownOnTouchAndFocus(screen.getByRole("button", { name: "copy_column_name" }));
    });

    it("the JS editor sidebar shows a table's insert button", () => {
        render(
            <JSEditorSidebar
                tables={[{ slug: "posts", name: "posts", columns: ["title"], primaryKey: ["id"] }]}
                snippets={[]}
                history={[]}
                onSelectSnippet={() => undefined}
                onDeleteSnippet={() => undefined}
                onInsertCode={() => undefined}
            />
        );
        expectShownOnTouchAndFocus(screen.getByRole("button", { name: "studio_js_insert_find_snippet" }));
    });
});
