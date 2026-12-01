/**
 * @jest-environment jsdom
 */
import React from "react";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { act, fireEvent, render, screen } from "@testing-library/react";

/**
 * The command palette's CMS / Studio switch goes where the drawer's does.
 *
 * It navigated to a hard-coded "/s" or "/", so an admin mounted under a base
 * path ("/admin") left itself for the host app's root on every switch.
 */

const navigateTo: string[] = [];
const mode = { current: "cms" };
const basePath = { current: "/admin" };

jest.mock("react-router", () => ({
    useNavigate: () => (to: string) => { navigateTo.push(to); }
}));

jest.mock("@corabase/app", () => {
    const registry = { cmsConfig: {}, studioConfig: {} };
    const adminMode = {
        get mode() { return mode.current; },
        setMode: (next: string) => { mode.current = next; }
    };
    const themeMode = { mode: "light", setMode: () => undefined };
    const translation = { t: (key: string) => key };
    return {
        useTranslation: () => translation,
        useCorabaseRegistry: () => registry,
        useAdminModeController: () => adminMode,
        useModeController: () => themeMode
    };
});

jest.mock("../../src/hooks/navigation/contexts/NavigationStateContext", () => ({
    useNavigationStateController: () => ({ topLevelNavigation: { navigationEntries: [], groups: [] } })
}));

jest.mock("../../src/hooks/navigation/contexts/UrlContext", () => ({
    useUrlController: () => ({ basePath: basePath.current })
}));

import { CommandPalette, openCommandPalette } from "../../src/components/CommandPalette";

function switchMode() {
    act(() => openCommandPalette());
    fireEvent.click(screen.getByRole("option", { name: /command_palette_switch_to_(studio|cms)/ }));
}

describe("the command palette's mode switch", () => {

    beforeEach(() => {
        navigateTo.length = 0;
    });

    it("goes to the Studio and back under the base path", () => {
        mode.current = "cms";
        basePath.current = "/admin";
        const { rerender } = render(<CommandPalette/>);
        switchMode();
        expect(navigateTo).toEqual(["/admin/s"]);

        rerender(<CommandPalette/>);
        switchMode();
        expect(navigateTo).toEqual(["/admin/s", "/admin"]);
    });

    it("goes to /s and / when mounted at the root", () => {
        mode.current = "cms";
        basePath.current = "/";
        const { rerender } = render(<CommandPalette/>);
        switchMode();
        rerender(<CommandPalette/>);
        switchMode();
        expect(navigateTo).toEqual(["/s", "/"]);
    });
});
