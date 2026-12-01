/**
 * @jest-environment jsdom
 */
import React from "react";
import { describe, expect, it, jest } from "@jest/globals";
import { render, screen } from "@testing-library/react";

/**
 * The drawer logo goes home under the app's base path.
 *
 * The layout handed the drawer a hard-coded "/" or "/s", so an admin mounted
 * at /admin left itself for the host app's root when its logo was clicked,
 * while the drawer's own CMS / Studio switch and the command palette stayed
 * under /admin.
 */

const mode = { current: "cms" };
const basePath = { current: "/admin" };

jest.mock("react-router", () => ({
    Outlet: () => null
}));

jest.mock("@corabase/app", () => {
    const adminMode = {
        get mode() { return mode.current; },
        setMode: (next: string) => { mode.current = next; }
    };
    return {
        useAdminModeController: () => adminMode,
        useCorabaseRegistry: () => ({ cmsConfig: {}, studioConfig: {} }),
        useComponentOverride: (_slot: string, Component: React.ComponentType) => Component
    };
});

jest.mock("../../src/hooks/navigation/contexts/UrlContext", () => ({
    useUrlController: () => ({ basePath: basePath.current })
}));

jest.mock("../../src/components/app/Scaffold", () => ({
    Scaffold: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>
}));

jest.mock("../../src/components/app/Drawer", () => ({
    Drawer: ({ logoDestination }: { logoDestination?: string }) => <a href={logoDestination}>Logo</a>
}));

jest.mock("../../src/components/DefaultAppBar", () => ({ DefaultAppBar: () => null }));
jest.mock("../../src/components/SideDialogs", () => ({ SideDialogs: () => null }));
jest.mock("../../src/components/AdminModeSyncer", () => ({ AdminModeSyncer: () => null }));
jest.mock("../../src/components/CommandPalette", () => ({ CommandPalette: () => null }));

import { CorabaseLayout } from "../../src/components/CorabaseLayout";

function logoHref(): string | null {
    return screen.getByRole("link", { name: "Logo" }).getAttribute("href");
}

describe("the layout's logo destination", () => {

    it("is the base path in the CMS and <base>/s in the Studio", () => {
        basePath.current = "/admin";
        mode.current = "cms";
        const { rerender } = render(<CorabaseLayout/>);
        expect(logoHref()).toBe("/admin");

        mode.current = "studio";
        rerender(<CorabaseLayout/>);
        expect(logoHref()).toBe("/admin/s");
    });

    it("is / and /s when mounted at the root", () => {
        basePath.current = "/";
        mode.current = "cms";
        const { rerender } = render(<CorabaseLayout/>);
        expect(logoHref()).toBe("/");

        mode.current = "studio";
        rerender(<CorabaseLayout/>);
        expect(logoHref()).toBe("/s");
    });
});
