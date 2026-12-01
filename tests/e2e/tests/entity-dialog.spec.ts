/**
 * The record dialog — the users collection's "Add user" — as a keyboard and a
 * pointer find it.
 *
 * Guards four defects reported together against that dialog:
 *
 *  - Tab from a field did not reach the next field. Leaving a field closed the
 *    "Property ID" tooltip it had opened on focus, and removing that tooltip
 *    from inside the dialog while focus was in flight made Radix's focus trap
 *    conclude the focused element had been deleted: it focused the dialog
 *    itself, the browser abandoned the move, and the next Tab started again
 *    from the header. Any node removed during a focus move does it, so the test
 *    removes one directly instead of depending on which control still has a
 *    tooltip — the fix is in the kit's `Dialog`, not in that tooltip.
 *  - That tooltip also sat over the label of the field being filled in. The
 *    key is now revealed inline, in the label row, and covers nothing.
 *  - A three-field form was split into two columns.
 *  - Create and "Create and close" were in the top bar instead of the footer.
 *
 * And one found later by the kit audit: opening the dialog from the keyboard
 * left focus on "Add user" behind it — hidden from assistive technology by the
 * modal, announced as nothing, and fired again by the next Enter.
 */
import { expect, test, type Locator, type Page } from "@playwright/test";
import { AUTH_STATE, freshSession } from "../auth";

async function openNewUser(page: Page): Promise<Locator> {
    await page.goto("/c/users");
    await page.getByRole("button", { name: /Add User/i }).first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.locator("[data-form-field=email] input")).toBeVisible({ timeout: 15000 });
    return dialog;
}

test.describe("entity dialog", () => {
    test.use({ storageState: AUTH_STATE });
    test.beforeEach(({ context }) => freshSession(context));

    test("Tab and Shift+Tab move field to field when something unmounts on the way", async ({ page }) => {
        const dialog = await openNewUser(page);
        const email = dialog.locator("[data-form-field=email] input");
        const name = dialog.locator("[data-form-field=displayName] input");

        // What the tooltip did: take a node out of the dialog in response to
        // the field losing focus, while the browser is between the two fields.
        const armRemovalOnBlur = (selector: string) => page.evaluate((fieldSelector) => {
            const dialogEl = document.querySelector("[role=dialog]");
            const field = dialogEl?.querySelector(fieldSelector);
            if (!dialogEl || !field) throw new Error(`no ${fieldSelector} in the dialog`);
            const probe = document.createElement("div");
            dialogEl.appendChild(probe);
            field.addEventListener("focusout", () => probe.remove(), { once: true });
        }, selector);

        await email.focus();
        await armRemovalOnBlur("[data-form-field=email] input");
        await page.keyboard.press("Tab");
        await expect(name, "Tab from Email did not reach Name").toBeFocused();

        await armRemovalOnBlur("[data-form-field=displayName] input");
        await page.keyboard.press("Shift+Tab");
        await expect(email, "Shift+Tab from Name did not return to Email").toBeFocused();
    });

    test("opening it with Enter moves focus into the dialog", async ({ page }) => {
        await page.goto("/c/users");
        const add = page.getByRole("button", { name: /Add User/i }).first();
        await expect(add).toBeVisible({ timeout: 15000 });
        await add.focus();
        await page.keyboard.press("Enter");

        const dialog = page.getByRole("dialog");
        await expect(dialog.locator("[data-form-field=email] input")).toBeVisible({ timeout: 15000 });
        const focusIsInside = await page.evaluate(
            () => Boolean(document.activeElement?.closest("[role=dialog]"))
        );
        expect(focusIsInside, "focus stayed on the trigger behind the modal").toBe(true);

        // A second Enter acts inside the dialog, not on the trigger beneath it.
        await page.keyboard.press("Enter");
        await expect(dialog).toHaveCount(1);
    });

    test("focusing a field opens nothing over the form", async ({ page }) => {
        const dialog = await openNewUser(page);
        await dialog.locator("[data-form-field=email] input").focus();
        await page.keyboard.press("Tab");
        await expect(page.locator("[data-radix-popper-content-wrapper]")).toHaveCount(0);
    });

    test("hovering a field reveals its key on the label's line, clear of the label and the value", async ({ page }) => {
        const dialog = await openNewUser(page);
        const block = dialog.locator("[data-form-field=displayName]");
        const hint = block.getByRole("button", { name: "Copy displayName" });
        const input = block.locator("input");

        // The label is inside the text field's box, on its first line, and the
        // value is on the line under it. The key goes at the end of the
        // label's line, inside the box: never over the label, and never over
        // the value, however long the value gets.
        // Hovered through the input: the label inside the box lets the pointer
        // through to it, so the label itself is not a hover target.
        await input.fill("A display name long enough to run the whole width of the field and past it");
        await expect(hint).toHaveCSS("opacity", "0");
        await input.hover();
        await expect(hint).toHaveCSS("opacity", "1");

        const [hintBox, controlBox, labelBox] = await Promise.all([
            hint.boundingBox(),
            block.locator(":scope > [data-field-control]").boundingBox(),
            block.locator("label").first().boundingBox()
        ]);
        const valueTop = await input.evaluate(el => el.getBoundingClientRect().top + parseFloat(getComputedStyle(el).paddingTop));
        expect(hintBox && controlBox && labelBox, "hint, field or label not laid out").toBeTruthy();
        expect(hintBox!.y, "the key sits above the field's box").toBeGreaterThanOrEqual(controlBox!.y);
        expect(hintBox!.x + hintBox!.width, "the key runs out of the field's box").toBeLessThanOrEqual(controlBox!.x + controlBox!.width);
        expect(hintBox!.y + hintBox!.height, "the key overlaps the value's line").toBeLessThanOrEqual(valueTop);
        expect(hintBox!.x, "the key overlaps the label").toBeGreaterThanOrEqual(labelBox!.x + labelBox!.width);
        await expect(page.locator("[data-radix-popper-content-wrapper]")).toHaveCount(0);
    });

    test("a short form is one column", async ({ page }) => {
        const dialog = await openNewUser(page);
        // Every field, not a chosen pair: the demo titles users by name, which
        // already gives Name a row of its own, and the pair that used to split
        // was further down.
        const blocks = dialog.locator("[data-form-field]");
        await expect(blocks.first()).toBeVisible();
        const boxes = await blocks.evaluateAll(elements => elements.map(el => {
            const r = el.getBoundingClientRect();
            return { id: el.id, x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width) };
        }));
        expect(boxes.length, "expected the users form to have several fields").toBeGreaterThan(2);
        const describe = boxes.map(b => `  ${b.id}: x=${b.x} y=${b.y} w=${b.width}`).join("\n");
        for (const [index, box] of boxes.entries()) {
            expect(box.x, `not one column:\n${describe}`).toBe(boxes[0].x);
            expect(box.width, `not one column:\n${describe}`).toBe(boxes[0].width);
            if (index > 0) expect(box.y, `two fields share a row:\n${describe}`).toBeGreaterThan(boxes[index - 1].y);
        }
    });

    test("Create and Create and close sit at the foot of the dialog, under the form", async ({ page }) => {
        const dialog = await openNewUser(page);
        const createAndClose = dialog.getByRole("button", { name: "Create and close" });
        const create = dialog.getByRole("button", { name: "Create", exact: true });
        await expect(createAndClose).toBeVisible();
        await expect(create).toBeVisible();

        const lastField = await dialog.locator("[data-form-field]").last().boundingBox();
        const button = await createAndClose.boundingBox();
        expect(lastField && button, "not laid out").toBeTruthy();
        expect(button!.y, "the actions are above the form").toBeGreaterThan(lastField!.y + lastField!.height);

        // One of each: moving them must not leave a second copy in the bar.
        await expect(dialog.getByRole("button", { name: "Create and close" })).toHaveCount(1);
    });

    // The dialog is capped at a share of the window rather than given a
    // height. Inside a box with only a maximum, the record's `h-full` grew to
    // fit the form, nothing scrolled, and the box clipped whatever ran past
    // the cap: the foot of the form slid under the actions, out of reach. The
    // form scrolls inside the cap instead, between the bar and the actions.
    test("on a short window the form scrolls and the actions stay on screen", async ({ page }) => {
        await page.setViewportSize({ width: 1280, height: 560 });
        const dialog = await openNewUser(page);
        const createAndClose = dialog.getByRole("button", { name: "Create and close" });
        await expect(createAndClose).toBeInViewport({ ratio: 1 });
        await expect(dialog.getByRole("button", { name: "Create", exact: true })).toBeInViewport({ ratio: 1 });

        // Scrolled to, the last field comes fully into view, clear of the
        // actions beneath it, and the actions are still on screen.
        const lastField = dialog.locator("[data-form-field]").last();
        await lastField.scrollIntoViewIfNeeded();
        await expect(lastField).toBeInViewport({ ratio: 0.9 });
        await expect(createAndClose).toBeInViewport({ ratio: 1 });
        const [fieldBox, actionsBox, dialogBox] = await Promise.all([
            lastField.boundingBox(),
            createAndClose.locator("xpath=..").boundingBox(),
            dialog.boundingBox()
        ]);
        expect(fieldBox && actionsBox && dialogBox, "not laid out").toBeTruthy();
        expect(fieldBox!.y + fieldBox!.height, "the last field runs under the actions").toBeLessThanOrEqual(actionsBox!.y + 1);
        expect(actionsBox!.y + actionsBox!.height, "the actions run past the dialog").toBeLessThanOrEqual(dialogBox!.y + dialogBox!.height + 1);
    });
});
