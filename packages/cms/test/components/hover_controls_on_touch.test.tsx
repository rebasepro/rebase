/**
 * @jest-environment jsdom
 */
import React from "react";
import { describe, expect, it, jest } from "@jest/globals";
import { render, screen } from "@testing-library/react";
import type { AdminCollection, Entity } from "@corabase/cms-types";

/**
 * Controls revealed on hover are shown where nothing can hover.
 *
 * A table row's selection checkbox and actions, the home page's "rename
 * group" button and the relation picker's "open record" buttons sat at
 * `opacity-0` until hovered. A touch screen never hovers, so they stayed
 * invisible there, yet still took the tap. `[@media(hover:none)]:opacity-100`
 * shows them on such screens; a focus variant shows them to the keyboard.
 *
 * The property key beside a field label is a pointer convenience, out of the
 * tab order: on a touch screen it is not drawn at all rather than left as an
 * invisible tap target over the label.
 */

jest.mock("../../src/hooks/useAdminContext", () => {
    const context = { sidePanelController: {} };
    return { useAdminContext: () => context };
});

jest.mock("@corabase/app", () => {
    const overrides: Record<string, unknown> = {
        useTranslation: () => ({ t: (key: string) => key }),
        useSlot: () => [],
        getIcon: () => null,
        getEntityFromCache: () => undefined,
        getLocalChangesBackup: () => false
    };
    return new Proxy({}, {
        get: (_t, key: string | symbol) =>
            (typeof key === "string" && key in overrides)
                ? overrides[key]
                : (jest.requireActual("@corabase/app") as Record<string | symbol, unknown>)[key]
    });
});

import { CollectionRowActions } from "../../src/components/CollectionTableBinding/CollectionRowActions";
import { NavigationGroup } from "../../src/components/HomePage/NavigationGroup";
import { PropertyKeyHint } from "../../src/components/PropertyKeyHint";
import { ImagePreview } from "../../src/preview/components/ImagePreview";

const TOUCH = "[@media(hover:none)]:opacity-100";

function hiddenAncestorOf(element: HTMLElement): HTMLElement | null {
    let node: HTMLElement | null = element;
    while (node) {
        if (node.classList.contains("opacity-0")) return node;
        node = node.parentElement;
    }
    return null;
}

const posts: AdminCollection = {
    slug: "posts",
    name: "Posts",
    properties: { title: { type: "string", name: "Title" } }
};

const post: Entity = { id: "7", path: "posts", values: { title: "Hello" } };

describe("hover-revealed controls on a touch screen", () => {

    it("a table row shows its selection checkbox and actions", () => {
        render(<CollectionRowActions
            entity={post}
            collection={posts}
            width={120}
            size="m"
            selectionEnabled
            isSelected={false}
            actions={[{ key: "edit", name: "Edit", collapsed: false, onClick: () => undefined }]}
            openEntityMode="side_panel"/>);
        const hidden = hiddenAncestorOf(screen.getByRole("checkbox"));
        expect(hidden).not.toBeNull();
        expect(hidden!.classList.contains(TOUCH)).toBe(true);
        expect(hidden!.classList.contains("focus-within:opacity-100")).toBe(true);
    });

    it("a home page group shows its rename button, and to the keyboard", () => {
        render(<NavigationGroup group="Content" onEditGroup={() => undefined}/>);
        const rename = screen.getByRole("button", { name: "rename_group" });
        expect(rename.classList.contains("opacity-0")).toBe(true);
        expect(rename.classList.contains(TOUCH)).toBe(true);
        expect(rename.classList.contains("focus-visible:opacity-100")).toBe(true);
    });

    it("the property key hint is not a tap target on a touch screen", () => {
        render(<PropertyKeyHint propertyKey="title"/>);
        const hint = screen.getByRole("button", { name: "copy title" });
        expect(hint.classList.contains("opacity-0")).toBe(true);
        expect(hint.classList.contains("[@media(hover:none)]:hidden")).toBe(true);
    });

    it("an image preview shows its copy and open buttons to touch and the keyboard", () => {
        // They were `invisible` until hovered. `visibility: hidden` also takes
        // a control out of the tab order, so no focus variant could reveal
        // them: the keyboard never reached them, and a touch screen never
        // showed them.
        render(<ImagePreview size="medium" url="https://example.com/a.png"/>);
        for (const name of ["copy_url_to_clipboard", "open_image_in_new_tab"]) {
            const button = screen.getByRole("button", { name });
            let node: HTMLElement | null = button;
            while (node) {
                expect(node.classList.contains("invisible")).toBe(false);
                node = node.parentElement;
            }
            const hidden = hiddenAncestorOf(button);
            expect(hidden).not.toBeNull();
            expect(hidden!.classList.contains(TOUCH)).toBe(true);
            expect(hidden!.classList.contains("group-focus-within:opacity-100")).toBe(true);
        }
    });
});
