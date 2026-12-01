/**
 * @jest-environment jsdom
 */
import React from "react";
import type { NavigationEntry } from "@corabase/cms-types";
import { describe, expect, test, jest } from "@jest/globals";
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router";

jest.mock("@corabase/app", () => ({
    IconForView: () => <svg data-testid="entry-icon"/>,
    // Mirrors the real helper's contract: a name resolves to an element, nothing
    // resolves to undefined — which is the switch the group renders on.
    getIcon: (key?: string) => (key ? <svg data-testid="group-icon"/> : undefined),
    useTranslation: () => ({ t: (k: string) => k }),
    // Only the header label is translated; the group name stays the identifier
    // the icon mapping and the collapse memory key off.
    useNavigationGroupLabel: () => (group: string) => group,
    useComponentOverride: (_slot: string, fallback: unknown) => fallback
}));

import { DrawerNavigationGroup } from "../../src/components/DrawerNavigationGroup";

const entries: NavigationEntry[] = [
    { id: "posts", slug: "posts", url: "/c/posts", name: "Posts", type: "collection", group: "Content" },
    { id: "authors", slug: "authors", url: "/c/authors", name: "Authors", type: "collection", group: "Content" }
];

function renderGroup(props: Partial<React.ComponentProps<typeof DrawerNavigationGroup>> = {}) {
    const { container } = render(
        <MemoryRouter>
            <DrawerNavigationGroup
                group={"Content"}
                entries={entries}
                collapsed={false}
                onToggleCollapsed={() => undefined}
                drawerOpen={true}
                {...props}
            />
        </MemoryRouter>
    );
    return container;
}

/**
 * The group label's own classes.
 *
 * Innermost match, not the first: the header wrapper's `textContent` is also
 * "Content" (the label is its only text), so a top-down search returns the
 * wrapper's layout classes instead of the label's typography.
 */
function labelClasses(container: HTMLElement): string[] {
    const el = Array.from(container.querySelectorAll("*"))
        .filter(n => n.textContent === "Content" && n.children.length === 0)
        .pop();
    return String((el as HTMLElement)?.className ?? "").split(/\s+/).filter(Boolean);
}

describe("DrawerNavigationGroup — a group icon decorates the header only", () => {

    // The regression this exists for: a group icon used to also restyle the header
    // and strip every entry beneath it of its own icon. That made one app's styling
    // choice into framework behaviour — every project that labelled a group with an
    // icon lost the icons on its rows, with no way to turn it off. An app that wants
    // that look builds it in its own drawer, by overriding
    // `Shell.DrawerNavigationItem` and passing `indented`.
    const ORIGINAL_LABEL = [
        "typography-micro", "text-text-disabled", "dark:text-text-disabled-dark",
        "flex-grow", "truncate"
    ];

    test("a group with no icon renders no group icon, and its entries keep theirs", () => {
        const container = renderGroup();

        expect(labelClasses(container)).toEqual(expect.arrayContaining(ORIGINAL_LABEL));
        expect(container.querySelectorAll("[data-testid='group-icon']")).toHaveLength(0);
        expect(container.querySelectorAll("[data-testid='entry-icon']")).toHaveLength(entries.length);
    });

    test("declaring an icon adds the header icon and changes nothing else", () => {
        const container = renderGroup({ icon: "LibraryBig" });

        expect(container.querySelectorAll("[data-testid='group-icon']")).toHaveLength(1);
        // The label keeps the styling it has with no icon...
        expect(labelClasses(container)).toEqual(expect.arrayContaining(ORIGINAL_LABEL));
        // ...and, the point of the whole test file, so do the rows.
        expect(container.querySelectorAll("[data-testid='entry-icon']")).toHaveLength(entries.length);
    });

    test("a collapsed drawer hides the header icon and keeps the entry icons", () => {
        const container = renderGroup({ icon: "LibraryBig", drawerOpen: false });

        expect(container.querySelectorAll("[data-testid='group-icon']")).toHaveLength(0);
        expect(container.querySelectorAll("[data-testid='entry-icon']")).toHaveLength(entries.length);
    });
});

describe("DrawerNavigationGroup — a collapsed rail hides the header from the keyboard too", () => {

    // The header is squeezed to no height and no opacity when the rail is
    // narrow, but its actions stayed in the tab order: invisible tab stops.
    test("the header is inert while the drawer is collapsed", () => {
        const container = renderGroup({
            drawerOpen: false,
            headerActions: <button type="button">Add</button>
        });
        const action = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "Add");
        expect(action?.closest("[inert]")).toBeTruthy();
    });

    test("and not while it is open", () => {
        const container = renderGroup({
            drawerOpen: true,
            headerActions: <button type="button">Add</button>
        });
        const action = Array.from(container.querySelectorAll("button")).find(b => b.textContent === "Add");
        expect(action).toBeTruthy();
        expect(action?.closest("[inert]")).toBeNull();
    });
});
