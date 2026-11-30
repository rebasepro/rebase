/**
 * @jest-environment jsdom
 */
import React from "react";
import { describe, expect, test, jest, beforeEach } from "@jest/globals";
import { render, screen, fireEvent, act } from "@testing-library/react";

// Mock @corabase/app hooks and LoginView component. The gate also asks
// `readEmailLinkAction` whether the page is an emailed verification link;
// it answers "no link" unless a test says otherwise.
jest.mock("@corabase/app", () => ({
    useCorabaseRegistry: jest.fn(),
    useAuthController: jest.fn(),
    // One stub for both kinds of test: it reads the link from the URL as the
    // real one does, and a test can still override a single answer.
    readEmailLinkAction: jest.fn((location: { pathname: string; search: string }) => {
        const token = new URLSearchParams(location.search).get("token");
        const kind = location.pathname.split("/").pop();
        return token && kind ? { kind, token } : null;
    }),
    useTranslation: () => ({ t: (key: string) => key === "copy" ? "Copy" : key }),
    useComponentOverride: (_name: string, fallback: unknown) => fallback,
    LoginView: ({ authController }: any) => <div data-testid="login-view">Login View</div>
}));

// Mock some of @corabase/ui components that require theme context or specific providers
jest.mock("@corabase/ui", () => {
    const original = jest.requireActual<typeof import("@corabase/ui")>("@corabase/ui");
    return {
        ...original,
        Tooltip: ({ children, title }: any) => (
            <div data-testid="tooltip" data-title={title ? "has-title" : "no-title"}>
                {children}
                {title && <div data-testid="tooltip-content">{title}</div>}
            </div>
        ),
        Typography: ({ children, className, variant, color, ...props }: any) => (
            <span data-testid="typography" className={className} data-variant={variant} data-color={color} {...props}>
                {children}
            </span>
        ),
        IconButton: ({ children, onClick, ...props }: any) => (
            <button data-testid="icon-button" onClick={onClick} {...props}>
                {children}
            </button>
        ),
        CopyIcon: ({ onClick, ...props }: any) => (
            <span data-testid="copy-icon" onClick={onClick} {...props}>
                CopyIcon
            </span>
        ),
        CircularProgressCenter: ({ size }: any) => (
            <div data-testid="loading-spinner" data-size={size}>
                Loading...
            </div>
        )
    };
});

import { FieldCaption } from "../../src/components/FieldCaption";
import { CorabaseAuthGate } from "../../src/components/CorabaseAuthGate";
import { PropertyKeyHint } from "../../src/components/PropertyKeyHint";
import { PropertyConfigBadge } from "../../src/components/PropertyConfigBadge";
import { useCorabaseRegistry, useAuthController, readEmailLinkAction } from "@corabase/app";
import { PropertyConfig, type CorabaseRegistryController } from "@corabase/cms-types";
import { fakeAuthController, fakeUser } from "../helpers/fakes";

/** The registry with nothing registered but what a test passes; registering does nothing. */
function registry(rest: Partial<CorabaseRegistryController> = {}): CorabaseRegistryController {
    return {
        cmsConfig: null,
        studioConfig: null,
        authConfig: null,
        registerAdmin: () => undefined,
        unregisterAdmin: () => undefined,
        registerStudio: () => undefined,
        unregisterStudio: () => undefined,
        registerAuth: () => undefined,
        unregisterAuth: () => undefined,
        ...rest
    };
}

describe("React Components Tests", () => {

    beforeEach(() => {
        jest.clearAllMocks();
    });

    describe("FieldCaption Component", () => {
        test("should render null if no children are provided", () => {
            const { container } = render(<FieldCaption error={false} />);
            expect(container.firstChild).toBeNull();
        });

        test("should render with secondary color variant when error is false", () => {
            render(<FieldCaption error={false}>Caption Text</FieldCaption>);
            const caption = screen.getByTestId("typography");
            expect(caption).toBeTruthy();
            expect(caption.textContent).toBe("Caption Text");
            expect(caption.getAttribute("data-color")).toBe("secondary");
        });

        test("should render with error color variant when error is true", () => {
            render(<FieldCaption error={true}>Error Text</FieldCaption>);
            const caption = screen.getByTestId("typography");
            expect(caption).toBeTruthy();
            expect(caption.getAttribute("data-color")).toBe("error");
        });
    });

    describe("CorabaseAuthGate Component", () => {
        test("should show loading spinner when auth is initial loading", () => {
            jest.mocked(useAuthController).mockReturnValue(fakeAuthController({
                initialLoading: true,
                user: null
            }));
            jest.mocked(useCorabaseRegistry).mockReturnValue(registry({}));

            render(
                <CorabaseAuthGate>
                    <div data-testid="child">Authenticated Child</div>
                </CorabaseAuthGate>
            );

            expect(screen.getByTestId("loading-spinner")).toBeTruthy();
            expect(screen.queryByTestId("login-view")).toBeNull();
            expect(screen.queryByTestId("child")).toBeNull();
        });

        test("should show LoginView when user is not authenticated", () => {
            jest.mocked(useAuthController).mockReturnValue(fakeAuthController({
                initialLoading: false,
                user: null
            }));
            jest.mocked(useCorabaseRegistry).mockReturnValue(registry({
                authConfig: {}
            }));

            render(
                <CorabaseAuthGate>
                    <div data-testid="child">Authenticated Child</div>
                </CorabaseAuthGate>
            );

            expect(screen.getByTestId("login-view")).toBeTruthy();
            expect(screen.queryByTestId("loading-spinner")).toBeNull();
            expect(screen.queryByTestId("child")).toBeNull();
        });

        test("opens the login view's step for an address-change link while signed in", () => {
            jest.mocked(useAuthController).mockReturnValue(fakeAuthController({
                initialLoading: false,
                user: fakeUser("user-123")
            }));
            jest.mocked(useCorabaseRegistry).mockReturnValue(registry({}));
            window.history.replaceState(null, "", "/admin/confirm-email-change?token=t-1");
            try {
                render(
                    <CorabaseAuthGate>
                        <div data-testid="child">Authenticated Child</div>
                    </CorabaseAuthGate>
                );
                expect(screen.getByTestId("login-view")).toBeTruthy();
                expect(screen.queryByTestId("child")).toBeNull();
            } finally {
                window.history.replaceState(null, "", "/");
            }
        });

        test("opens the login view for a magic link while signed in, which sends the visitor on to the app", () => {
            jest.mocked(useAuthController).mockReturnValue(fakeAuthController({
                initialLoading: false,
                user: fakeUser("user-123")
            }));
            jest.mocked(useCorabaseRegistry).mockReturnValue(registry({}));
            window.history.replaceState(null, "", "/admin/auth/magic-link?token=t-1");
            try {
                render(
                    <CorabaseAuthGate>
                        <div data-testid="child">Authenticated Child</div>
                    </CorabaseAuthGate>
                );
                expect(screen.getByTestId("login-view")).toBeTruthy();
            } finally {
                window.history.replaceState(null, "", "/");
            }
        });

        test("should render children when user is authenticated", () => {
            jest.mocked(useAuthController).mockReturnValue(fakeAuthController({
                initialLoading: false,
                user: fakeUser("user-123")
            }));
            jest.mocked(useCorabaseRegistry).mockReturnValue(registry({}));

            render(
                <CorabaseAuthGate>
                    <div data-testid="child">Authenticated Child</div>
                </CorabaseAuthGate>
            );

            expect(screen.getByTestId("child")).toBeTruthy();
            expect(screen.queryByTestId("loading-spinner")).toBeNull();
            expect(screen.queryByTestId("login-view")).toBeNull();
        });

        test("should show LoginView for an opened verification link, even when signed in", () => {
            // The signed-in session verifies the address, on the screen that
            // knows the link — the app's router has no such page.
            jest.mocked(useAuthController).mockReturnValue(fakeAuthController({
                initialLoading: false,
                user: fakeUser("user-123")
            }));
            jest.mocked(useCorabaseRegistry).mockReturnValue(registry({}));
            jest.mocked(readEmailLinkAction).mockReturnValueOnce({ kind: "verify-email", token: "t" });

            render(
                <CorabaseAuthGate>
                    <div data-testid="child">Authenticated Child</div>
                </CorabaseAuthGate>
            );

            expect(readEmailLinkAction).toHaveBeenCalledWith(window.location);
            expect(screen.getByTestId("login-view")).toBeTruthy();
            expect(screen.queryByTestId("child")).toBeNull();
        });
    });

    describe("PropertyKeyHint Component", () => {
        beforeEach(() => {
            // Mock navigator.clipboard API
            Object.defineProperty(navigator, "clipboard", {
                value: {
                    writeText: jest.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined)
                },
                configurable: true
            });
        });

        // It replaced a tooltip that opened whenever a field took focus and
        // covered the label being read. Inline and out of the tab order is the
        // whole point, so both are pinned.
        test("renders the key inline, with no floating layer, outside the tab order", () => {
            render(<PropertyKeyHint propertyKey="my_property_key"/>);

            const hint = screen.getByRole("button", { name: "Copy my_property_key" });
            expect(hint.textContent).toContain("my_property_key");
            expect(hint.tabIndex).toBe(-1);
            expect(screen.queryByTestId("tooltip")).toBeNull();
        });

        test("copies the key on click without also clicking what the label sits in", async () => {
            jest.useFakeTimers();
            const onParentClick = jest.fn();

            render(
                <div onClick={onParentClick}>
                    <PropertyKeyHint propertyKey="my_property_key"/>
                </div>
            );

            expect(screen.getByTestId("copy-icon")).toBeTruthy();

            await act(async () => {
                fireEvent.click(screen.getByRole("button", { name: "Copy my_property_key" }));
            });

            expect(navigator.clipboard.writeText).toHaveBeenCalledWith("my_property_key");
            expect(onParentClick).not.toHaveBeenCalled();
            expect(screen.queryByTestId("copy-icon")).toBeNull();

            await act(async () => {
                jest.advanceTimersByTime(1600);
            });

            expect(screen.getByTestId("copy-icon")).toBeTruthy();

            jest.useRealTimers();
        });
    });

    describe("PropertyConfigBadge Component", () => {
        test("should render with configured color", () => {
            const config: PropertyConfig = {
                key: "custom",
                name: "Custom",
                property: { type: "string" },
                color: "#ff00ff"
            };

            const { container } = render(<PropertyConfigBadge propertyConfig={config} />);
            const badgeDiv = container.firstChild as HTMLDivElement;
            expect(badgeDiv).toBeTruthy();
            expect(badgeDiv.style.background).toBe("rgb(255, 0, 255)"); // equivalent of #ff00ff in RGB style
        });

        test("should render with fallback/disabled styling", () => {
            const config: PropertyConfig = {
                key: "custom",
                name: "Custom",
                property: { type: "string" },
                color: "#ff00ff"
            };

            const { container } = render(<PropertyConfigBadge propertyConfig={config} disabled={true} />);
            const badgeDiv = container.firstChild as HTMLDivElement;
            expect(badgeDiv).toBeTruthy();
            expect(badgeDiv.style.background).toBe("");
            expect(badgeDiv.className).toContain("bg-surface-400");
        });
    });
});
