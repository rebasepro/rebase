/**
 * @jest-environment jsdom
 */
import React from "react";
import { beforeAll, describe, expect, it, jest } from "@jest/globals";
import { act, fireEvent, render, screen, within } from "@testing-library/react";

/**
 * The command palette speaks the app's language and is a combobox.
 *
 * Its placeholder, group names, mode and theme commands, empty state and key
 * hints were English literals, so a German admin got an English palette. Its
 * search field was a bare text input next to a listbox: a screen reader heard
 * an edit field and nothing said which option the arrow keys had reached.
 * Now the field is a combobox that controls the listbox and names the active
 * option, and every word comes through `t()`.
 */

jest.mock("react-router", () => ({
    useNavigate: () => () => undefined
}));

jest.mock("@corabase/app", () => {
    const registry = { cmsConfig: {}, studioConfig: {} };
    const adminMode = { mode: "cms", setMode: () => undefined };
    const themeMode = { mode: "light", setMode: () => undefined };
    const translation = { t: (key: string) => `«${key}»` };
    return {
        useCorabaseRegistry: () => registry,
        useAdminModeController: () => adminMode,
        useModeController: () => themeMode,
        useTranslation: () => translation
    };
});

jest.mock("../../src/hooks/navigation/contexts/NavigationStateContext", () => {
    const navigation = {
        topLevelNavigation: {
            navigationEntries: [
                { type: "collection", slug: "posts", name: "Posts", url: "/c/posts" },
                { type: "collection", slug: "authors", name: "Authors", url: "/c/authors" }
            ],
            groups: []
        }
    };
    return { useNavigationStateController: () => navigation };
});

jest.mock("../../src/hooks/navigation/contexts/UrlContext", () => ({
    useUrlController: () => ({ basePath: "/" })
}));

import { CommandPalette, openCommandPalette } from "../../src/components/CommandPalette";

beforeAll(() => {
    Object.assign(Element.prototype, { scrollIntoView: () => undefined });
});

function openPalette() {
    render(<CommandPalette/>);
    act(() => openCommandPalette());
    return screen.getByRole("combobox");
}

describe("the command palette", () => {

    it("is a combobox that controls its listbox and names the active option", () => {
        const input = openPalette();
        const listbox = screen.getByRole("listbox");

        expect(input.tagName).toBe("INPUT");
        expect(input.getAttribute("aria-controls")).toBe(listbox.id);
        expect(listbox.id).not.toBe("");
        expect(input.getAttribute("aria-expanded")).toBe("true");
        expect(input.getAttribute("aria-autocomplete")).toBe("list");

        const options = within(listbox).getAllByRole("option");
        expect(options.length).toBeGreaterThanOrEqual(4);
        expect(input.getAttribute("aria-activedescendant")).toBe(options[0].id);
        expect(options[0].getAttribute("aria-selected")).toBe("true");
        // Options are reached with the arrow keys, not Tab.
        for (const option of options) expect(option.getAttribute("tabindex")).toBe("-1");

        fireEvent.keyDown(input, { key: "ArrowDown" });
        expect(input.getAttribute("aria-activedescendant")).toBe(options[1].id);
        expect(options[1].getAttribute("aria-selected")).toBe("true");
        expect(options[0].getAttribute("aria-selected")).toBe("false");
    });

    it("groups its options under labelled groups", () => {
        openPalette();
        const groups = within(screen.getByRole("listbox")).getAllByRole("group");
        expect(groups.map((group) => group.getAttribute("aria-labelledby") && document.getElementById(group.getAttribute("aria-labelledby")!)?.textContent))
            .toEqual(["«command_palette_group_collections»", "«command_palette_group_actions»"]);
    });

    it("takes every word from the translations", () => {
        const input = openPalette();
        expect(input.getAttribute("placeholder")).toBe("«command_palette_placeholder»");
        expect(input.getAttribute("aria-label")).toBe("«command_palette_search»");
        expect(screen.getByRole("listbox").getAttribute("aria-label")).toBe("«command_palette_results»");
        expect(screen.getByRole("option", { name: /«command_palette_switch_to_studio»/ })).toBeTruthy();
        expect(screen.getByRole("option", { name: /«command_palette_switch_to_dark»/ })).toBeTruthy();
        expect(screen.getByText("«command_palette_hint»")).toBeTruthy();

        for (const english of ["Collections", "Actions", "Switch to Studio mode", "Switch to Dark theme"]) {
            expect(screen.queryByText(english)).toBeNull();
        }

        fireEvent.change(input, { target: { value: "zzz-nothing" } });
        expect(screen.getByText("«command_palette_no_results»")).toBeTruthy();
        expect(input.hasAttribute("aria-activedescendant")).toBe(false);
    });

    it("filters by the translated group name", () => {
        const input = openPalette();
        fireEvent.change(input, { target: { value: "command_palette_group_actions" } });
        const options = within(screen.getByRole("listbox")).getAllByRole("option");
        expect(options.map((option) => option.textContent)).toEqual([
            expect.stringContaining("«command_palette_switch_to_studio»"),
            expect.stringContaining("«command_palette_switch_to_dark»")
        ]);
    });
});
