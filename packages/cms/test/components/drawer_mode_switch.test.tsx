/**
 * @jest-environment jsdom
 */
import React from "react";
import { describe, expect, jest, test, beforeEach } from "@jest/globals";
import { fireEvent, render, screen } from "@testing-library/react";

/**
 * The drawer's CMS / Studio switch is the kit's `ToggleButtonGroup`, not two
 * hand-rolled buttons: named in the app's language, `type="button"`, each
 * saying whether it is on. While the collapsed rail hides it (opacity 0), it
 * is `inert` — it used to stay in the tab order as two invisible tab stops.
 */

const navigateTo: string[] = [];
const mockAdminMode = { current: "cms" };
const setMode = jest.fn();

jest.mock("react-router", () => ({
    NavLink: ({ children, to, className, ...rest }: any) => (
        <a {...rest} href={to} className={typeof className === "function" ? className({ isActive: false }) : className}>{children}</a>
    ),
    Link: ({ children, to, ...rest }: any) => <a {...rest} href={to}>{children}</a>,
    useNavigate: () => (to: string) => { navigateTo.push(to); }
}));

const navigationState = {
    loading: false,
    topLevelNavigation: {
        navigationEntries: [
            { id: "posts", url: "/c/posts", name: "Posts", type: "collection", group: "Content", collection: { slug: "posts", name: "Posts" } },
            // A Studio tool's route, as `CorabaseStudio` registers it.
            { id: "sql", slug: "sql", url: "/sql", name: "SQL Console", type: "view", group: "Database" }
        ],
        groups: ["Content", "Database"]
    }
};

jest.mock("@corabase/app", () => {
    const translation = { t: (key: string) => `t:${key}` };
    const registry = { cmsConfig: {}, studioConfig: { devViews: [{ slug: "sql", name: "SQL Console" }] } };
    const adminMode = { get mode() { return mockAdminMode.current; }, setMode: (mode: string) => setMode(mode) };
    const themeMode = { mode: "light", setMode: () => undefined };
    const auth = { user: null, initialLoading: false };
    const collapsed = { isGroupCollapsed: () => false, toggleGroupCollapsed: () => undefined };
    return {
        useTranslation: () => translation,
        useAnalyticsController: () => ({}),
        useCorabaseContext: () => ({}),
        useCorabaseRegistry: () => registry,
        useAdminModeController: () => adminMode,
        useModeController: () => themeMode,
        useAuthController: () => auth,
        useLargeLayout: () => true,
        useSlot: () => null,
        useCollapsedGroups: () => collapsed,
        buildCollapsedDefaults: () => ({}),
        useNavigationGroupLabel: () => (group: string) => group,
        useComponentOverride: (_slot: string, fallback: unknown) => fallback,
        IconForView: () => <svg/>,
        getIcon: () => undefined,
        LanguageToggle: () => null,
        RlsSimulatorBar: () => null,
        useCanSimulateAccess: () => false,
        McpConnectButton: () => null,
        useCanConnectMcp: () => false,
        CorabaseLogo: () => null
    };
});

jest.mock("../../src/hooks/navigation/contexts/NavigationStateContext", () => ({
    useNavigationStateController: () => navigationState
}));

jest.mock("../../src/hooks/navigation/contexts/UrlContext", () => ({
    useUrlController: () => ({ basePath: "/" })
}));

import { DefaultDrawer } from "../../src/components/DefaultDrawer";
import { AppContext, AppState } from "../../src/components/app/useApp";

const noop = () => undefined;

function Shell({ drawerOpen, drawerHovered }: { drawerOpen: boolean, drawerHovered: boolean }) {
    const app = React.useMemo<AppState>(() => ({
        hasDrawer: true,
        drawerOpen,
        drawerHovered,
        openDrawer: noop,
        closeDrawer: noop,
        closeHover: noop
    }), [drawerOpen, drawerHovered]);
    return <AppContext.Provider value={app}><DefaultDrawer/></AppContext.Provider>;
}

beforeEach(() => {
    navigateTo.length = 0;
    setMode.mockClear();
    mockAdminMode.current = "cms";
});

describe("the drawer's CMS / Studio switch", () => {
    test("is a group named in the app's language, with pressed-state buttons", () => {
        render(<Shell drawerOpen={true} drawerHovered={false}/>);
        const group = screen.getByRole("group", { name: "t:panel_mode" });
        // The two modes are named in the app's language too. They were the
        // literals "CMS" and "Studio": English in every locale, and "CMS" is a
        // word the product retired (`locales-vocabulary.test.ts`).
        const cms = screen.getByRole("button", { name: "t:panel_mode_content" });
        const studio = screen.getByRole("button", { name: "t:panel_mode_studio" });
        expect(group.contains(cms)).toBe(true);
        expect(cms.getAttribute("aria-pressed")).toBe("true");
        expect(studio.getAttribute("aria-pressed")).toBe("false");
        // A bare <button> inside a form would submit it.
        expect(cms.getAttribute("type")).toBe("button");
        expect(studio.getAttribute("type")).toBe("button");
    });

    test("switches mode and navigates", () => {
        render(<Shell drawerOpen={true} drawerHovered={false}/>);
        fireEvent.click(screen.getByRole("button", { name: "t:panel_mode_studio" }));
        expect(setMode).toHaveBeenCalledWith("studio");
        expect(navigateTo).toEqual(["/s"]);
    });

    test("is inert while the collapsed rail hides it, and live again when it opens", () => {
        const { rerender } = render(<Shell drawerOpen={false} drawerHovered={false}/>);
        const hidden = screen.getByRole("group", { name: "t:panel_mode", hidden: true });
        expect(hidden.closest("[inert]")).not.toBeNull();

        rerender(<Shell drawerOpen={false} drawerHovered={true}/>);
        expect(screen.getByRole("group", { name: "t:panel_mode" }).closest("[inert]")).toBeNull();
    });
});

/**
 * A Studio tool is a Studio view: it is in the Studio drawer, and not in the
 * one everyone editing content sees.
 */
describe("a Studio tool's drawer entry", () => {
    test("is not in the CMS drawer", () => {
        render(<Shell drawerOpen={true} drawerHovered={false}/>);
        expect(screen.getByText("Posts")).toBeTruthy();
        expect(screen.queryByText("SQL Console")).toBeNull();
    });

    test("is in the Studio drawer", () => {
        mockAdminMode.current = "studio";
        render(<Shell drawerOpen={true} drawerHovered={false}/>);
        expect(screen.getByText("SQL Console")).toBeTruthy();
        expect(screen.queryByText("Posts")).toBeNull();
    });
});
