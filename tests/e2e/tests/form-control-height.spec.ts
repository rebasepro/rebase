/**
 * Every single-line control in the entity form stands at one height, and a
 * read-only value is printed at the size of the inputs beside it.
 *
 * The one-line controls carry their label INSIDE their box (the FireCMS field):
 * text, number, date, single select and a one-line read-only value are all the
 * same 64px box plus the field's 1px border, with a 16px value. A multi-select
 * keeps its label above, so its box is the form's control height without the
 * label's 16px.
 *
 * Guards the fix for the reported defect. The form moved its controls to
 * `small` (32px, 14px text) by passing `size` to every field binding, and two
 * bindings did not follow: the date field never forwarded `size`, so it drew
 * at the kit's `large` default, and the read-only box had a fixed 48px height
 * and inherited the page's 16px text. One column of a form held three heights
 * and two text sizes, and a read-only date printed its value a size up from
 * the editable date directly above it.
 *
 * Also guards a kit-level sibling: `MultiSelect` set its height on the same
 * element that draws the field's hairline, so under border-box sizing it stood
 * 2px short of the text fields and selects around it, which set the height on
 * an inner element and draw the border outside it.
 *
 * None of these is visible in the component's own file — each looked correct
 * against the scale it was written for. It only shows when they are rendered
 * next to each other, which is what this measures: one field of each kind a
 * form puts in a column, measured against a text field on the same form.
 *
 * A wide form moves some fields (a status select, here) into the metadata rail
 * beside it, where they are compact inspector rows rather than the column's
 * labelled boxes. So the column is measured at a width where the rail folds
 * back into it (`RAIL_MIN_WIDTH`, 1000px of form), and the rail on its own,
 * wide: its controls agree with each other, not with the column.
 */
import { expect, test, type Page } from "@playwright/test";
import { AUTH_STATE, freshSession } from "../auth";

/** A property key on the form, and the kind of control it renders. */
type Fields = Record<string, string>;

type Measured = { key: string, height: number, fontSize: string, inRail: boolean };

/**
 * One single-line field per binding, all on the orders form. The multiline
 * address and the customer relation card are taller by design and are not in
 * this list.
 */
const ORDER_FIELDS = {
    order_number: "text",
    tax_amount: "number",
    order_date: "date",
    status: "select",
    subtotal: "read-only"
} as const satisfies Fields;

/** A window narrow enough that the form is under the rail's 1000px, so every field stays in the column. */
const COLUMN_WIDTH = 900;

/** The orders form has no multi-value field; products has `available_locales`. */
const PRODUCT_FIELDS = {
    name: "text",
    status: "select",
    available_locales: "multi-select"
} as const satisfies Fields;

/**
 * Opens the create form of the collection behind the nav link `linkName`,
 * then sets the window to `width` (the nav link is not shown at every width).
 */
async function openCreateForm(page: Page, linkName: RegExp, path: RegExp, fields: Fields, width: number) {
    await page.goto("/");

    const link = page.getByRole("link", { name: linkName }).first();
    await expect(link).toBeVisible({ timeout: 30000 });
    await link.click();
    await expect(page).toHaveURL(path);
    await page.setViewportSize({ width, height: 900 });

    await page.getByRole("button", { name: /Add/i }).first().click();
    for (const key of Object.keys(fields)) {
        await expect(page.locator(`[data-form-field="${key}"]`)).toBeVisible({ timeout: 15000 });
    }
}

/**
 * The control box of each field. `FieldBlock` wraps a field as
 * `[data-form-field="<key>"]`: the label (unless the control draws it inside), then a
 * slot holding what the binding rendered, then the description. The control
 * box is the slot's first child.
 *
 * The slot is found by `data-field-control`. It used to be `:scope > .min-w-0`,
 * which the label row matches first — it carries `min-w-0` too — so every field
 * measured as its 14px type icon, and the heights always agreed.
 */
async function measureFields(page: Page, fields: Fields): Promise<Measured[]> {
    return page.evaluate((keys: string[]) => keys.map(key => {
        const field = document.querySelector(`[data-form-field="${key}"]`);
        const box = field?.querySelector(":scope > [data-field-control]")?.firstElementChild;
        const inRail = Boolean(field?.closest("aside"));
        if (!box) return { key, height: -1, fontSize: "", inRail };
        const text = box.querySelector("input") ?? box;
        return {
            key,
            height: box.getBoundingClientRect().height,
            fontSize: getComputedStyle(text).fontSize,
            inRail
        };
    }), Object.keys(fields));
}

/** Fails when the rail took any of the fields this means to measure in the column. */
function expectAllInColumn(measured: Measured[]) {
    expect(
        measured.filter(m => m.inRail).map(m => m.key),
        "the metadata rail is showing, so these fields are not in the column this measures"
    ).toEqual([]);
}

/** Asserts every field is the height of the text field `referenceKey`. */
function expectOneHeight(measured: Measured[], fields: Fields, referenceKey: string) {
    const reference = measured.find(m => m.key === referenceKey);
    expect(reference?.height ?? -1, "the text field's control box was not found").toBeGreaterThan(0);

    const describe = measured
        .map(m => `  ${m.key} (${fields[m.key]}): ${m.height}px, ${m.fontSize}`)
        .join("\n");

    for (const m of measured) {
        expect(
            m.height,
            `${m.key} (${fields[m.key]}) is not the text field's height — ` +
            `its control or its binding is off the form's \`size\`:\n${describe}`
        ).toBe(reference?.height);
    }
    return describe;
}

test.describe("entity form controls", () => {
    test.use({ storageState: AUTH_STATE });
    test.beforeEach(({ context }) => freshSession(context));

    test("every single-line control is one height, and a read-only value is input-sized", async ({ page }) => {
        await openCreateForm(page, /Orders/i, /\/c\/orders/, ORDER_FIELDS, COLUMN_WIDTH);
        const measured = await measureFields(page, ORDER_FIELDS);
        expectAllInColumn(measured);
        const describe = expectOneHeight(measured, ORDER_FIELDS, "order_number");

        const byKey = Object.fromEntries(measured.map(m => [m.key, m]));
        expect(
            byKey.subtotal.fontSize,
            `the read-only value is not printed at the inputs' text size:\n${describe}`
        ).toBe(byKey.order_number.fontSize);
    });

    test("a select is the text field's height, and a multi-select that height less the label inside it", async ({ page }) => {
        await openCreateForm(page, /Products/i, /\/c\/products/, PRODUCT_FIELDS, COLUMN_WIDTH);
        const measured = await measureFields(page, PRODUCT_FIELDS);
        expectAllInColumn(measured);
        const byKey = Object.fromEntries(measured.map(m => [m.key, m]));
        const describe = measured
            .map(m => `  ${m.key} (${PRODUCT_FIELDS[m.key as keyof typeof PRODUCT_FIELDS]}): ${m.height}px`)
            .join("\n");

        expect(byKey.name.height, `the text field's control box was not found:\n${describe}`).toBeGreaterThan(0);
        expect(byKey.status.height, `the select is not the text field's height:\n${describe}`)
            .toBe(byKey.name.height);
        // The label sits above a multi-select, not in its box: the box is the
        // labelled one less the 16px a label inside adds.
        expect(byKey.available_locales.height, `the multi-select box is off the form's size:\n${describe}`)
            .toBe(byKey.name.height - 16);
        await expect(page.locator("[data-form-field=\"available_locales\"] > :first-child")).toContainText("Available Locales");
    });
});

test.describe("entity form controls in the metadata rail", () => {
    test.use({ storageState: AUTH_STATE });
    test.beforeEach(({ context }) => freshSession(context));

    test("a wide form moves its status into the rail, and every rail control is one height", async ({ page }) => {
        await openCreateForm(page, /Orders/i, /\/c\/orders/, ORDER_FIELDS, 1600);
        const keys = await page.locator("aside [data-form-field]").evaluateAll(els => els.map(el => el.getAttribute("data-form-field") ?? ""));
        expect(keys, "the rail did not take the status select at this width").toContain("status");

        const rail: Fields = Object.fromEntries(keys.map(key => [key, "rail"]));
        const measured = await measureFields(page, rail);
        const singleLine = measured.filter(m => m.height > 0 && m.height < 64);
        expect(singleLine.map(m => m.key), `no rail control measured:\n${JSON.stringify(measured)}`).toContain("status");
        const heights = [...new Set(singleLine.map(m => m.height))];
        expect(heights, `the rail's controls are not one height:\n${JSON.stringify(measured)}`).toHaveLength(1);
    });
});
