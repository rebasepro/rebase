/**
 * @jest-environment jsdom
 */
import React from "react";
import type { AdminCollection, Entity } from "@corabase/cms-types";
import { describe, expect, it, jest } from "@jest/globals";
import { render, screen } from "@testing-library/react";

import { EntityCardBinding } from "../../src/components/CollectionViewBinding/EntityCardBinding";
import { BoardCardBinding } from "../../src/components/CollectionViewBinding/BoardCardBinding";

/**
 * A card's controls revealed on hover are shown where nothing can hover.
 *
 * The action bar and the selection checkbox sat at `opacity-0` until the card
 * was hovered. A touch screen never hovers, so they stayed invisible there,
 * yet still took the tap: a finger on the corner of a card ran an action it
 * could not see. `[@media(hover:none)]:opacity-100` shows them on such
 * screens and leaves the hover reveal alone everywhere else.
 */

jest.mock("@corabase/app", () => {
    const overrides: Record<string, unknown> = {
        useAuthController: () => ({ user: { uid: "u1" } }),
        useCustomizationController: () => ({ plugins: [], propertyConfigs: {}, locale: undefined }),
        useAnalyticsController: () => ({}),
        useCorabaseContext: () => ({}),
        IconForView: () => <svg/>
    };
    return new Proxy({}, {
        get: (_t, key: string | symbol) =>
            (typeof key === "string" && key in overrides)
                ? overrides[key]
                : (jest.requireActual("@corabase/app") as Record<string | symbol, unknown>)[key]
    });
});

const TOUCH = "[@media(hover:none)]:opacity-100";

const collection: AdminCollection = {
    slug: "posts",
    name: "Posts",
    properties: {
        title: { type: "string", name: "Title" }
    }
};

const entity: Entity = {
    id: "p1",
    path: "posts",
    values: { title: "Hello" }
};

function hiddenAncestorOf(element: HTMLElement): HTMLElement | null {
    let node: HTMLElement | null = element;
    while (node) {
        if (node.classList.contains("opacity-0")) return node;
        node = node.parentElement;
    }
    return null;
}

describe("hover-revealed card controls on a touch screen", () => {

    it("the collection card shows its action bar and checkbox", () => {
        render(<EntityCardBinding
            entity={entity}
            collection={collection}
            selectionEnabled
            renderActions={() => <button type="button">More actions</button>}/>);

        for (const control of [
            screen.getByRole("button", { name: "More actions" }),
            screen.getByRole("checkbox")
        ]) {
            const hidden = hiddenAncestorOf(control);
            expect(hidden).not.toBeNull();
            expect(hidden!.classList.contains(TOUCH)).toBe(true);
        }
    });

    it("the board card shows its actions and checkbox", () => {
        render(<BoardCardBinding
            item={{ id: "p1", data: entity }}
            isDragging={false}
            isGroupedOver={false}
            collection={collection}
            selectionEnabled
            renderActions={() => <button type="button">More actions</button>}/>);

        for (const control of [
            screen.getByRole("button", { name: "More actions" }),
            screen.getByRole("checkbox")
        ]) {
            const hidden = hiddenAncestorOf(control);
            expect(hidden).not.toBeNull();
            expect(hidden!.classList.contains(TOUCH)).toBe(true);
        }
    });
});
