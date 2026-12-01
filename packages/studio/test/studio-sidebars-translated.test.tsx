/**
 * @jest-environment jsdom
 */
import React from "react";
import { describe, expect, it, jest } from "@jest/globals";
import { fireEvent, render, screen, within } from "@testing-library/react";

/**
 * The SQL schema browser and the JS editor's sidebar speak the admin's
 * language, and draw the kit's icons.
 *
 * The schema browser's template menu ("SELECT (Top 100)", "INSERT
 * statement" …), the JS sidebar's tabs, headings, empty states, "Insert
 * find() snippet" and its SDK quick reference were English literals, so a
 * console in Spanish showed them in English. Their icons were hand-drawn
 * `<svg>` paths beside the kit's Lucide set. The code the reference inserts
 * stays code.
 */

jest.mock("@corabase/app", () => {
    const { es } = jest.requireActual<{ es: Record<string, string> }>("../../app/src/locales/es");
    // `t` over the Spanish catalogue, interpolating `{{name}}` as i18next does.
    const t = (key: string, vars?: Record<string, string | number>) => {
        let text = es[key] ?? key;
        for (const [name, value] of Object.entries(vars ?? {})) text = text.replaceAll(`{{${name}}}`, String(value));
        return text;
    };
    const translation = { t, i18n: { language: "es" } };
    return {
        useTranslation: () => translation,
        ErrorView: ({ error }: { error: unknown }) => <div role="alert">{String(error)}</div>
    };
});

import { es } from "../../app/src/locales/es";
import { SchemaBrowser } from "../src/components/SQLEditor/SchemaBrowser";
import { JSEditorSidebar } from "../src/components/JSEditor/JSEditorSidebar";

/**
 * No hand-drawn `<svg>` in `root`. The kit is stubbed in these suites
 * (`test/__mocks__/rebasepro-ui.js`), its icons included, so any `<svg>` left
 * in the DOM is one the component drew itself.
 */
function expectNoHandDrawnIcons(root: HTMLElement) {
    expect(Array.from(root.querySelectorAll("svg")).map((svg) => svg.outerHTML.slice(0, 80))).toEqual([]);
}

function textOf(key: keyof typeof es, vars?: Record<string, string | number>): string {
    const translated = es[key];
    // A key the catalogue lacks would render as itself on both sides.
    if (translated === undefined) throw new Error(`es.ts has no ${key}`);
    let text: string = translated;
    for (const [name, value] of Object.entries(vars ?? {})) text = text.replaceAll(`{{${name}}}`, String(value));
    return text;
}

describe("the SQL schema browser", () => {
    const posts = {
        schemaName: "public",
        tableName: "posts",
        columns: [{ name: "title", dataType: "text", isPrimaryKey: false }]
    };

    it("names its statement templates in the admin's language", () => {
        const onTableClick = jest.fn<(sql: string) => void>();
        render(
            <SchemaBrowser
                onTableClick={onTableClick}
                schemas={{ public: [posts] }}
                isSchemaLoading={false}
                schemaError={null}
                onRetrySchema={() => undefined}
            />
        );
        const trigger = screen.getByRole("button", { name: textOf("generate_sql_templates") });
        // The stubbed `Menu` renders its items open, beside the trigger.
        expect(trigger).toBeTruthy();
        const menu = screen.getByRole("menu");
        const items = within(menu).getAllByRole("menuitem").map((item) => item.textContent);
        expect(items).toEqual([
            textOf("studio_schema_template_select_top", { count: 100 }),
            textOf("studio_schema_template_select_all"),
            textOf("studio_schema_template_insert"),
            textOf("studio_schema_template_update")
        ]);
        expect(items).not.toContain("INSERT statement");
        fireEvent.click(within(menu).getAllByRole("menuitem")[2]);
        expect(onTableClick).toHaveBeenCalledWith(expect.stringMatching(/^INSERT INTO "posts"/));
    });

    it("draws the kit's icons", () => {
        const { container } = render(
            <SchemaBrowser
                schemas={{ public: [posts] }}
                isSchemaLoading={false}
                schemaError={null}
                onRetrySchema={() => undefined}
            />
        );
        fireEvent.click(screen.getByText("posts"));
        expect(screen.getByText("title")).toBeTruthy();
        expectNoHandDrawnIcons(container);
    });
});

describe("the JS editor's sidebar", () => {
    function renderSidebar(onInsertCode: (code: string) => void = () => undefined) {
        return render(
            <JSEditorSidebar
                tables={[{ slug: "posts", name: "posts", columns: ["title"], primaryKey: ["id"] }]}
                snippets={[]}
                history={[]}
                onSelectSnippet={() => undefined}
                onDeleteSnippet={() => undefined}
                onInsertCode={onInsertCode}
            />
        );
    }

    it("names its tabs, its insert button and its empty states in the admin's language", () => {
        renderSidebar();
        const tabs = screen.getAllByRole("tab").map((tab) => tab.textContent);
        expect(tabs).toEqual([
            textOf("studio_js_tables_tab"),
            textOf("studio_js_reference_title"),
            textOf("studio_sql_sidebar_snippets"),
            textOf("studio_sql_sidebar_history")
        ]);
        expect(screen.getByRole("button", { name: textOf("studio_js_insert_find_snippet") })).toBeTruthy();

        fireEvent.click(screen.getByRole("tab", { name: textOf("studio_sql_sidebar_snippets") }));
        expect(screen.getByText(textOf("studio_js_no_snippets"))).toBeTruthy();

        fireEvent.click(screen.getByRole("tab", { name: textOf("studio_sql_sidebar_history") }));
        expect(screen.getByText(textOf("studio_js_no_history"))).toBeTruthy();
    });

    it("explains the SDK quick reference in the admin's language, and inserts the code as written", () => {
        const onInsertCode = jest.fn<(code: string) => void>();
        const { container } = renderSidebar(onInsertCode);
        fireEvent.click(screen.getByRole("tab", { name: textOf("studio_js_reference_title") }));
        // The tab and the panel's heading.
        expect(screen.getAllByText(textOf("studio_js_reference_title"))).toHaveLength(2);
        for (const key of [
            "studio_js_ref_find_all",
            "studio_js_ref_find_all_description",
            "studio_js_ref_who_am_i",
            "studio_js_ref_who_am_i_description",
            "studio_js_ref_custom_endpoint_description"
        ] as const) {
            expect(screen.getByText(textOf(key))).toBeTruthy();
        }
        expect(screen.queryByText("Fetch records with pagination")).toBeNull();
        fireEvent.click(screen.getByText(textOf("studio_js_ref_who_am_i")));
        expect(onInsertCode).toHaveBeenCalledWith("return context.user;");
        expectNoHandDrawnIcons(container);
    });

    it("draws the kit's icons in the table browser", () => {
        const { container } = renderSidebar();
        fireEvent.click(screen.getByText("posts"));
        expect(screen.getByText("title")).toBeTruthy();
        expectNoHandDrawnIcons(container);
    });
});
