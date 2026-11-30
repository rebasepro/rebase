import React from "react";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { LoginView } from "../../src/components/LoginView/LoginView";
import { appAddressOfEmailLink, readEmailLinkAction } from "../../src/components/LoginView/email-link";
import "@testing-library/jest-dom";

// Polyfill TextEncoder/TextDecoder for JSDOM
import { TextEncoder, TextDecoder } from "util";
Object.assign(global, { TextEncoder,
TextDecoder });

// Mock window.matchMedia
if (typeof window !== "undefined") {
    Object.defineProperty(window, "matchMedia", {
        writable: true,
        value: jest.fn().mockImplementation(query => ({
            matches: false,
            media: query,
            onchange: null,
            addEventListener: jest.fn(),
            removeEventListener: jest.fn(),
            dispatchEvent: jest.fn()
        }))
    });
}

// Mock react-i18next globally
jest.mock("react-i18next", () => ({
    useTranslation: () => ({
        t: (key: string) => key,
        i18n: {
            language: "en",
            changeLanguage: jest.fn().mockResolvedValue(undefined)
        }
    })
}));

// Mock other hooks from '../../src/hooks'
jest.mock("../../src/hooks", () => {
    const original = jest.requireActual("../../src/hooks");
    return {
        ...original,
        useTranslation: () => ({
            t: (key: string) => key,
            i18n: {
                language: "en",
                changeLanguage: jest.fn().mockResolvedValue(undefined)
            }
        }),
        useModeController: () => ({
            mode: "light",
            setMode: jest.fn()
        }),
        useCorabaseContext: () => ({
            baseUrl: "http://localhost:3001"
        })
    };
});

describe("LoginView Component", () => {
    let mockAuthController: any;

    beforeEach(() => {
        mockAuthController = {
            capabilities: {
                registrationEnabled: true,
                passwordReset: true
            },
            authProviderError: null,
            user: null,
            forgotPassword: jest.fn().mockResolvedValue(undefined),
            emailPasswordLogin: jest.fn().mockResolvedValue(undefined),
            register: jest.fn().mockResolvedValue(undefined),
            initialLoading: false,
            authLoading: false,
            oauthLogin: jest.fn(),
            googleLogin: jest.fn()
        };
    });

    describe("email and password as the only way in", () => {
        // A self-hosted backend with no OAuth provider and no platform sign-in
        // showed one "Sign in with email" button that had to be clicked before
        // the form appeared.

        it("shows the email and password form directly", () => {
            render(<LoginView authController={mockAuthController} />);

            expect(screen.queryByRole("button", { name: /Sign in with email/i })).not.toBeInTheDocument();
            expect(screen.getByLabelText("Email")).toHaveAttribute("type", "email");
            expect(screen.getByLabelText("Password")).toHaveAttribute("type", "password");
            // The form is the screen's home: nothing to go back to.
            expect(screen.queryByRole("button", { name: "back" })).not.toBeInTheDocument();
        });

        it("keeps the two choices when the platform also signs owners in", () => {
            mockAuthController.platformSignIn = { url: "https://app.corabase.dev/projects/p1?open=admin" };
            render(<LoginView authController={mockAuthController} />);

            expect(screen.getByRole("link", { name: "auth_continue_with_platform" })).toBeInTheDocument();
            expect(screen.getByRole("button", { name: /Sign in with email/i })).toBeInTheDocument();
            expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
        });

        it("keeps a host's gate on the form, as it gated the button", () => {
            render(<LoginView authController={mockAuthController} disabled={true} defaultEmail="a@b.co" defaultPassword="password123"/>);

            expect(screen.getByRole("button", { name: /^Sign in$/i })).toBeDisabled();
        });

        it("waits for the backend's config before deciding", () => {
            mockAuthController.storageEnabled = null;
            render(<LoginView authController={mockAuthController} />);

            expect(screen.getByRole("button", { name: /Sign in with email/i })).toBeInTheDocument();
        });

        it("does not fill the password field with a dots placeholder that reads as a saved password", () => {
            render(<LoginView authController={mockAuthController} />);
            expect(screen.getByLabelText("Password")).not.toHaveAttribute("placeholder", expect.stringContaining("•"));
        });
    });

    it("calls emailPasswordLogin when form is submitted", async () => {
        render(<LoginView authController={mockAuthController} />);

        const emailInput = await screen.findByPlaceholderText("you@example.com");
        const passwordInput = screen.getByLabelText("Password");
        const submitButton = await screen.findByRole("button", { name: /^Sign in$/i });

        fireEvent.change(emailInput, { target: { value: "test@corabase.dev" } });
        fireEvent.change(passwordInput, { target: { value: "password123" } });

        await act(async () => {
            fireEvent.click(submitButton);
        });

        expect(mockAuthController.emailPasswordLogin).toHaveBeenCalledWith("test@corabase.dev", "password123");
    });

    it("switches to registration mode and calls register on submit", async () => {
        render(<LoginView authController={mockAuthController} />);

        // Click Create one button/link
        const signUpLink = screen.getByRole("button", { name: /Create one/i });
        fireEvent.click(signUpLink);

        // Wait for registration submit button/inputs to be visible
        const registerButton = await screen.findByRole("button", { name: /Create account/i });
        const nameInput = await screen.findByPlaceholderText("Jane Doe (optional)");
        const emailInput = await screen.findByPlaceholderText("you@example.com");
        const passwordInput = screen.getByLabelText("Password");
        expect(passwordInput).not.toHaveAttribute("placeholder", expect.stringContaining("•"));

        fireEvent.change(emailInput, { target: { value: "new@corabase.dev" } });
        fireEvent.change(passwordInput, { target: { value: "password123" } });
        fireEvent.change(nameInput, { target: { value: "New User" } });

        await act(async () => {
            fireEvent.click(registerButton);
        });

        expect(mockAuthController.register).toHaveBeenCalledWith("new@corabase.dev", "password123", "New User");
    });

    describe("every field is named by its visible label", () => {
        // A field with no associated label is named after its placeholder:
        // "you@example.com", and the password field "••••••••".

        it("names the sign-in fields Email and Password", async () => {
            render(<LoginView authController={mockAuthController} />);

            expect(await screen.findByLabelText("Email")).toHaveAttribute("type", "email");
            expect(screen.getByLabelText("Password")).toHaveAttribute("type", "password");
            expect(screen.getByRole("textbox", { name: "Email" })).toBeInTheDocument();
        });

        it("names the sign-up fields, the display name included", async () => {
            render(<LoginView authController={mockAuthController} />);
            fireEvent.click(screen.getByRole("button", { name: /Create one/i }));

            expect(await screen.findByLabelText("Display Name")).toHaveAttribute("type", "text");
            expect(screen.getByLabelText("Email")).toHaveAttribute("type", "email");
            expect(screen.getByLabelText("Password")).toHaveAttribute("type", "password");
        });

        it("names the forgot-password email field", async () => {
            render(<LoginView authController={mockAuthController} />);
            fireEvent.click(await screen.findByRole("button", { name: /Forgot/i }));

            expect(await screen.findByText("Reset password")).toBeInTheDocument();
            expect(screen.getByLabelText("Email")).toHaveAttribute("type", "email");
        });
    });

    describe("a project whose platform signs its owners in", () => {
        it("offers Continue with Corabase Cloud, going to the console", () => {
            mockAuthController.platformSignIn = { url: "https://app.corabase.dev/projects/p1?open=admin" };
            render(<LoginView authController={mockAuthController}/>);
            const link = screen.getByRole("link", { name: "auth_continue_with_platform" });
            expect(link).toHaveAttribute("href", "https://app.corabase.dev/projects/p1?open=admin");
            expect(screen.getByText("auth_platform_signin_hint")).toBeInTheDocument();
        });

        it("shows only the explanation when the platform gave no address", () => {
            mockAuthController.platformSignIn = {};
            render(<LoginView authController={mockAuthController}/>);
            expect(screen.queryByRole("link", { name: "auth_continue_with_platform" })).not.toBeInTheDocument();
            expect(screen.getByText("auth_platform_signin_hint")).toBeInTheDocument();
        });

        it("shows neither on a self-hosted backend", () => {
            render(<LoginView authController={mockAuthController}/>);
            expect(screen.queryByRole("link", { name: "auth_continue_with_platform" })).not.toBeInTheDocument();
            expect(screen.queryByText("auth_platform_signin_hint")).not.toBeInTheDocument();
        });
    });

    describe("OAuth buttons need both halves configured", () => {
        const GOOGLE_ID = "test-client-id.apps.googleusercontent.com";

        it("renders the Google button when the client id and the backend provider agree", () => {
            mockAuthController.capabilities.enabledProviders = ["google"];
            render(<LoginView authController={mockAuthController} googleClientId={GOOGLE_ID}/>);
            expect(screen.getByRole("button", { name: /Sign in with Google/i })).toBeInTheDocument();
        });

        it("hides the Google button when the backend reports no google provider", () => {
            mockAuthController.capabilities.enabledProviders = [];
            render(<LoginView authController={mockAuthController} googleClientId={GOOGLE_ID}/>);
            expect(screen.queryByRole("button", { name: /Sign in with Google/i })).not.toBeInTheDocument();
        });

        it("hides the Google button when the backend has the provider but no client id was given", () => {
            mockAuthController.capabilities.enabledProviders = ["google"];
            render(<LoginView authController={mockAuthController}/>);
            expect(screen.queryByRole("button", { name: /Sign in with Google/i })).not.toBeInTheDocument();
        });

        it("warns which half of a half-configured provider is missing", () => {
            jest.useFakeTimers();
            const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
            try {
                mockAuthController.capabilities.enabledProviders = [];
                render(<LoginView authController={mockAuthController} googleClientId={GOOGLE_ID}/>);
                act(() => { jest.advanceTimersByTime(3500); });

                expect(warn).toHaveBeenCalledWith(expect.stringContaining("GOOGLE_CLIENT_ID"));
            } finally {
                warn.mockRestore();
                jest.useRealTimers();
            }
        });

        // Uses github, not google: the warning dedupes per provider for the
        // lifetime of the module, and the test above already spent "google".
        it("stays silent while the backend config is still in flight", () => {
            jest.useFakeTimers();
            const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
            try {
                // Mount with the pre-config empty array, then let the real
                // provider list land before the warning is due.
                mockAuthController.capabilities.enabledProviders = [];
                const { rerender } = render(
                    <LoginView authController={mockAuthController} githubClientId="gh-client-id"/>
                );
                act(() => { jest.advanceTimersByTime(1000); });

                mockAuthController = {
                    ...mockAuthController,
                    capabilities: { ...mockAuthController.capabilities,
enabledProviders: ["github"] }
                };
                rerender(<LoginView authController={mockAuthController} githubClientId="gh-client-id"/>);
                act(() => { jest.advanceTimersByTime(5000); });

                expect(warn).not.toHaveBeenCalled();
            } finally {
                warn.mockRestore();
                jest.useRealTimers();
            }
        });
    });

    describe("Sign in with Apple", () => {
        const SERVICES_ID = "com.example.service";

        function withApple(overrides: Record<string, unknown> = {}) {
            mockAuthController.capabilities.enabledProviders = ["apple"];
            mockAuthController.capabilities.providerClientIds = { apple: SERVICES_ID };
            mockAuthController.appleLogin = jest.fn().mockResolvedValue(undefined);
            Object.assign(mockAuthController, overrides);
        }

        it("appears from the backend's configuration alone", () => {
            withApple();
            render(<LoginView authController={mockAuthController}/>);
            expect(screen.getByRole("button", { name: /Sign in with Apple/i })).toBeInTheDocument();
        });

        it("opens Apple's popup with the published Services ID", () => {
            withApple();
            render(<LoginView authController={mockAuthController}/>);
            fireEvent.click(screen.getByRole("button", { name: /Sign in with Apple/i }));
            expect(mockAuthController.appleLogin).toHaveBeenCalledWith({ clientId: SERVICES_ID });
        });

        it("prefers the Services ID and Return URL the view was given", () => {
            withApple();
            render(<LoginView authController={mockAuthController}
                appleClientId="com.override.service"
                appleRedirectUri="https://admin.example.com/login"/>);
            fireEvent.click(screen.getByRole("button", { name: /Sign in with Apple/i }));
            expect(mockAuthController.appleLogin).toHaveBeenCalledWith({
                clientId: "com.override.service",
                redirectUri: "https://admin.example.com/login"
            });
        });

        it("is hidden for a native-only backend that publishes no Services ID", () => {
            withApple();
            mockAuthController.capabilities.providerClientIds = {};
            render(<LoginView authController={mockAuthController}/>);
            expect(screen.queryByRole("button", { name: /Sign in with Apple/i })).not.toBeInTheDocument();
        });

        it("is hidden when the client cannot open Apple's popup", () => {
            withApple({ appleLogin: undefined });
            render(<LoginView authController={mockAuthController}/>);
            expect(screen.queryByRole("button", { name: /Sign in with Apple/i })).not.toBeInTheDocument();
        });

        it("says nothing when the visitor closes the popup", async () => {
            const error = jest.spyOn(console, "error").mockImplementation(() => {});
            try {
                withApple({
                    appleLogin: jest.fn().mockRejectedValue(Object.assign(new Error("cancelled"), { code: "APPLE_SIGN_IN_CANCELLED" }))
                });
                render(<LoginView authController={mockAuthController}/>);
                await act(async () => {
                    fireEvent.click(screen.getByRole("button", { name: /Sign in with Apple/i }));
                });
                expect(error).not.toHaveBeenCalled();
            } finally {
                error.mockRestore();
            }
        });
    });

    it("does not render additionalComponent or noUserComponent in bootstrap mode", () => {
        const additionalText = "Custom Additional Component Content";
        const noUserText = "Custom No User Component Content";

        render(
            <LoginView
                authController={mockAuthController}
                needsSetup={true}
                additionalComponent={<div data-testid="additional">{additionalText}</div>}
                noUserComponent={<div data-testid="no-user">{noUserText}</div>}
            />
        );

        // Verify that the setup inputs are present (indicating we are in bootstrap mode)
        expect(screen.getByPlaceholderText("Jane Doe (optional)")).toBeInTheDocument();

        // Verify that neither of the user-defined components is rendered
        expect(screen.queryByTestId("additional")).not.toBeInTheDocument();
        expect(screen.queryByTestId("no-user")).not.toBeInTheDocument();
    });

    /**
     * The opt-in belongs to the screen where you pick *how* to sign in, not to
     * the password form. Asked on the form, it reached only the people who got
     * that far by typing an address — anyone using Google was never offered it.
     *
     * Which makes the tick outlive a screen change, so these check both halves:
     * that it is offered in the right place, and that a box ticked on screen one
     * is still read after a sign-in that happens on screen two.
     */
    describe("newsletter opt-in", () => {
        const optIn = () => screen.getByText("join_newsletter").closest("label")!
            .querySelector("button")!;

        // A second way in, so there is a provider screen in front of the form.
        beforeEach(() => {
            mockAuthController.platformSignIn = { url: "https://app.corabase.dev/projects/p1?open=admin" };
        });

        it("is offered on the provider screen, not on the credentials form", async () => {
            render(<LoginView authController={mockAuthController} onNewsletterOptIn={jest.fn()}/>);

            expect(screen.getByText("join_newsletter")).toBeInTheDocument();

            fireEvent.click(screen.getByRole("button", { name: /Sign in with email/i }));
            await screen.findByPlaceholderText("you@example.com");

            expect(screen.queryByText("join_newsletter")).not.toBeInTheDocument();
        });

        it("is not offered at all when the host wires no callback", () => {
            render(<LoginView authController={mockAuthController}/>);
            expect(screen.queryByText("join_newsletter")).not.toBeInTheDocument();
        });

        it("subscribes the address that signed in, with a tick made a screen earlier", async () => {
            const onNewsletterOptIn = jest.fn();
            render(<LoginView authController={mockAuthController} onNewsletterOptIn={onNewsletterOptIn}/>);

            fireEvent.click(optIn());
            fireEvent.click(screen.getByRole("button", { name: /Sign in with email/i }));

            const emailInput = await screen.findByPlaceholderText("you@example.com");
            fireEvent.change(emailInput, { target: { value: "reader@example.com" } });
            fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "password123" } });

            await act(async () => {
                fireEvent.click(await screen.findByRole("button", { name: /^Sign in$/i }));
            });

            expect(onNewsletterOptIn).toHaveBeenCalledWith("reader@example.com");
        });

        it("does not subscribe when the box was left alone", async () => {
            const onNewsletterOptIn = jest.fn();
            render(<LoginView authController={mockAuthController} onNewsletterOptIn={onNewsletterOptIn}/>);

            fireEvent.click(screen.getByRole("button", { name: /Sign in with email/i }));
            fireEvent.change(await screen.findByPlaceholderText("you@example.com"), { target: { value: "reader@example.com" } });
            fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "password123" } });

            await act(async () => {
                fireEvent.click(await screen.findByRole("button", { name: /^Sign in$/i }));
            });

            expect(onNewsletterOptIn).not.toHaveBeenCalled();
        });

        it("does not subscribe an address the controller rejected", async () => {
            const onNewsletterOptIn = jest.fn();
            mockAuthController.emailPasswordLogin = jest.fn().mockRejectedValue(new Error("bad credentials"));
            render(<LoginView authController={mockAuthController} onNewsletterOptIn={onNewsletterOptIn}/>);

            fireEvent.click(optIn());
            fireEvent.click(screen.getByRole("button", { name: /Sign in with email/i }));
            fireEvent.change(await screen.findByPlaceholderText("you@example.com"), { target: { value: "reader@example.com" } });
            fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "password123" } });

            await act(async () => {
                fireEvent.click(await screen.findByRole("button", { name: /^Sign in$/i }));
            });

            // A ticked box on a failed attempt would subscribe an address
            // nobody proved they control.
            expect(onNewsletterOptIn).not.toHaveBeenCalled();
        });

        it("keeps the opt-in on the form in bootstrap mode, which has no provider screen", () => {
            render(
                <LoginView
                    authController={mockAuthController}
                    needsSetup={true}
                    onNewsletterOptIn={jest.fn()}
                />
            );

            expect(screen.getByPlaceholderText("Jane Doe (optional)")).toBeInTheDocument();
            expect(screen.getByText("join_newsletter")).toBeInTheDocument();
        });
    });

    describe("provider sign-in failures", () => {
        /** Stands in for Google's script, handing back the popup callback. */
        function installGoogleScript(): { fire: (response: { code?: string; error?: string }) => void } {
            let callback: ((response: { code?: string; error?: string }) => void) | undefined;
            window.google = {
                accounts: {
                    oauth2: {
                        initCodeClient: (config) => {
                            callback = config.callback;
                            return { requestCode: jest.fn() };
                        }
                    }
                }
            };
            return { fire: (response) => act(() => { callback?.(response); }) };
        }

        afterEach(() => {
            delete window.google;
        });

        function renderWithGoogle() {
            mockAuthController.capabilities = {
                ...mockAuthController.capabilities,
                enabledProviders: ["google"]
            };
            return render(
                <LoginView authController={mockAuthController} googleClientId="client-id.apps.googleusercontent.com"/>
            );
        }

        it("shows the backend's reason on the provider screen when a sign-in is refused", () => {
            // What the demo returned: the popup closes and the visitor is back
            // on an unchanged login screen, so this message is the only place
            // the refusal is visible.
            mockAuthController.authProviderError = new Error("No account exists for this google identity, and new sign-ups are disabled on this backend.");
            renderWithGoogle();

            expect(screen.getByText(/new sign-ups are disabled/i)).toBeInTheDocument();
        });

        /** What the client SDK throws for `{ error: { code, message, details } }`. */
        function apiError(code: string, message: string, details?: unknown): Error {
            return Object.assign(new Error(message), { code, details });
        }

        const LINK_INSTRUCTIONS = "An account with this email already exists with a different sign-in method. " +
            "That account's email address was never verified, so it cannot be linked automatically. " +
            "Sign in with your existing method, then POST to /auth/link/google to link google to your account.";

        it("tells the visitor to use their password, not to POST to an endpoint, when the account has one", () => {
            // Seen on app.corabase.dev: Google sign-in onto an address whose
            // password account was never verified showed the API's
            // developer-facing instructions verbatim.
            mockAuthController.authProviderError = apiError("EMAIL_NOT_VERIFIED", LINK_INSTRUCTIONS, {
                reason: "local-account-unverified",
                provider: "google"
            });
            renderWithGoogle();

            expect(screen.getByText("auth_account_exists_sign_in_with_password")).toBeInTheDocument();
            expect(screen.queryByText(/auth\/link/)).not.toBeInTheDocument();
        });

        it("says to sign in the way they did before when the reason does not name a password", () => {
            // The provider did not verify the address — the existing account
            // may have no password at all, so the screen must not promise one.
            // Also what a server that sends no `details` gets.
            for (const details of [{ reason: "provider-email-unverified", provider: "google" }, undefined]) {
                mockAuthController.authProviderError = apiError("EMAIL_NOT_VERIFIED", LINK_INSTRUCTIONS, details);
                const { unmount } = renderWithGoogle();

                expect(screen.getByText("auth_account_exists_with_different_credential")).toBeInTheDocument();
                expect(screen.queryByText(/auth\/link/)).not.toBeInTheDocument();
                unmount();
            }
        });

        it("does not show a stale failure once the user is signed in", () => {
            mockAuthController.authProviderError = new Error("Registration is disabled");
            mockAuthController.user = { uid: "1" };
            renderWithGoogle();

            expect(screen.queryByText(/Registration is disabled/i)).not.toBeInTheDocument();
        });

        it("reports a Google popup error the controller never sees", () => {
            const google = installGoogleScript();
            renderWithGoogle();

            google.fire({ error: "invalid_client" });

            expect(screen.getByText(/invalid_client/)).toBeInTheDocument();
            expect(mockAuthController.googleLogin).not.toHaveBeenCalled();
        });

        it("works once Google's script arrives after the button did", async () => {
            // The script tag is `async`, so it routinely lands after the
            // login view has mounted. The code client used to be built only
            // in an effect that ran again on nothing but a new client id or
            // controller — so with a stable controller the button stayed dead
            // and said Google could not be loaded, although it had been.
            delete window.google;
            renderWithGoogle();

            const requestCode = jest.fn();
            window.google = {
                accounts: { oauth2: { initCodeClient: () => ({ requestCode }) } }
            };
            await act(async () => {
                fireEvent.click(screen.getByRole("button", { name: /Sign in with Google/i }));
            });

            expect(requestCode).toHaveBeenCalledTimes(1);
            expect(screen.queryByText(/could not be loaded/)).not.toBeInTheDocument();
        });

        it("stays quiet when the visitor closes the popup", () => {
            const google = installGoogleScript();
            renderWithGoogle();

            google.fire({ error: "popup_closed" });

            expect(screen.queryByText(/popup_closed/)).not.toBeInTheDocument();
        });
    });

    /**
     * The server emails `<frontend>/reset-password?token=…` for a forgotten
     * password, an admin's "send reset email" and every invitation, and
     * `<frontend>/verify-email?token=…` to confirm an address. The login view
     * ignored both and showed the ordinary sign-in buttons, so the links led
     * nowhere: a forgotten password could not be changed, and an invited user
     * — created without a password — could never sign in.
     */
    describe("links from an auth email", () => {
        afterEach(() => {
            window.history.replaceState(null, "", "/");
        });

        function openLink(url: string) {
            window.history.replaceState(null, "", url);
        }

        async function fillNewPassword(password: string, confirmation: string) {
            fireEvent.change(await screen.findByLabelText("new_password"), { target: { value: password } });
            fireEvent.change(screen.getByLabelText("confirm_password"), { target: { value: confirmation } });
        }

        it("sets a new password with the token from a reset link", async () => {
            mockAuthController.resetPassword = jest.fn().mockResolvedValue(undefined);
            openLink("/reset-password?token=reset-token-1");

            render(<LoginView authController={mockAuthController}/>);
            await fillNewPassword("N3wPassword!", "N3wPassword!");
            await act(async () => {
                fireEvent.click(screen.getByRole("button", { name: "auth_set_password" }));
            });

            expect(mockAuthController.resetPassword).toHaveBeenCalledWith("reset-token-1", "N3wPassword!");
            expect(await screen.findByText("auth_password_changed_title")).toBeInTheDocument();
        });

        it("finds the link under a base path", async () => {
            mockAuthController.resetPassword = jest.fn().mockResolvedValue(undefined);
            openLink("/admin/reset-password?token=reset-token-2");

            render(<LoginView authController={mockAuthController}/>);

            expect(await screen.findByLabelText("new_password")).toBeInTheDocument();
        });

        it("does not submit two passwords that differ", async () => {
            mockAuthController.resetPassword = jest.fn().mockResolvedValue(undefined);
            openLink("/reset-password?token=reset-token-1");

            render(<LoginView authController={mockAuthController}/>);
            await fillNewPassword("N3wPassword!", "N3wPassword?");
            await act(async () => {
                fireEvent.click(screen.getByRole("button", { name: "auth_set_password" }));
            });

            expect(mockAuthController.resetPassword).not.toHaveBeenCalled();
            expect(screen.getByText("passwords_dont_match")).toBeInTheDocument();
        });

        it("says so when the link has expired, and keeps the form", async () => {
            mockAuthController.resetPassword = jest.fn().mockRejectedValue(
                Object.assign(new Error("Invalid or expired reset token"), { code: "INVALID_TOKEN" }));
            openLink("/reset-password?token=spent");

            render(<LoginView authController={mockAuthController}/>);
            await fillNewPassword("N3wPassword!", "N3wPassword!");
            await act(async () => {
                fireEvent.click(screen.getByRole("button", { name: "auth_set_password" }));
            });

            expect(screen.getByText("auth_link_invalid_or_expired")).toBeInTheDocument();
            expect(screen.getByLabelText("new_password")).toBeInTheDocument();
        });

        it("confirms the address from a verification link", async () => {
            mockAuthController.verifyEmail = jest.fn().mockResolvedValue(undefined);
            openLink("/verify-email?token=verify-token-1");

            render(<LoginView authController={mockAuthController}/>);

            expect(await screen.findByText("auth_email_verified_title")).toBeInTheDocument();
            expect(mockAuthController.verifyEmail).toHaveBeenCalledTimes(1);
            expect(mockAuthController.verifyEmail).toHaveBeenCalledWith("verify-token-1", undefined);
        });

        it("asks for the password instead of removing it when the server wants proof", async () => {
            const proofRequired = Object.assign(new Error("proof"), { code: "PROOF_REQUIRED" });
            mockAuthController.verifyEmail = jest.fn()
                .mockRejectedValueOnce(proofRequired)
                .mockResolvedValueOnce({ passwordRemoved: false, signedIn: true });
            openLink("/verify-email?token=verify-token-2");

            render(<LoginView authController={mockAuthController}/>);

            expect(await screen.findByText("auth_verify_email_proof_title")).toBeInTheDocument();
            fireEvent.click(screen.getByText("auth_verify_email_without_password"));
            expect(await screen.findByText("auth_email_verified_title")).toBeInTheDocument();
            expect(mockAuthController.verifyEmail).toHaveBeenLastCalledWith("verify-token-2", { removeUnproven: true });
        });

        it("moves the account onto its new address from an address-change link", async () => {
            mockAuthController.confirmEmailChange = jest.fn().mockResolvedValue({ email: "new@corp.com", removedProviders: ["google"] });
            openLink("/admin/confirm-email-change?token=change-token-1");

            render(<LoginView authController={mockAuthController}/>);

            expect(await screen.findByText("auth_email_change_confirmed_title")).toBeInTheDocument();
            expect(mockAuthController.confirmEmailChange).toHaveBeenCalledTimes(1);
            expect(mockAuthController.confirmEmailChange).toHaveBeenCalledWith("change-token-1");
            expect(screen.getByText("auth_email_change_providers_removed")).toBeInTheDocument();
        });

        it("says why an address-change link moved nothing", async () => {
            mockAuthController.confirmEmailChange = jest.fn().mockRejectedValue(
                Object.assign(new Error("Email already registered"), { code: "EMAIL_EXISTS" }));
            openLink("/confirm-email-change?token=change-token-2");

            render(<LoginView authController={mockAuthController}/>);

            expect(await screen.findByText("auth_email_change_failed_title")).toBeInTheDocument();
            expect(screen.getByText("email_change_taken")).toBeInTheDocument();
        });

        it("signs in with the token from a magic link", async () => {
            mockAuthController.magicLinkLogin = jest.fn().mockResolvedValue(undefined);
            openLink("/admin/auth/magic-link?token=magic-token-1");

            render(<LoginView authController={mockAuthController}/>);

            expect(await screen.findByText("auth_signing_in_with_link")).toBeInTheDocument();
            expect(mockAuthController.magicLinkLogin).toHaveBeenCalledTimes(1);
            expect(mockAuthController.magicLinkLogin).toHaveBeenCalledWith("magic-token-1");
        });

        it("says a spent magic link is spent, and offers the sign-in screen", async () => {
            mockAuthController.magicLinkLogin = jest.fn().mockRejectedValue(
                Object.assign(new Error("Invalid or expired magic link"), { code: "INVALID_TOKEN" }));
            openLink("/auth/magic-link?token=spent");

            render(<LoginView authController={mockAuthController}/>);

            expect(await screen.findByText("auth_magic_link_failed_title")).toBeInTheDocument();
            expect(screen.getByText("auth_link_invalid_or_expired")).toBeInTheDocument();
            expect(screen.getByRole("button", { name: "auth_continue_to_sign_in" })).toBeInTheDocument();
        });

        it("spends no magic link for a visitor already signed in", async () => {
            mockAuthController.magicLinkLogin = jest.fn().mockResolvedValue(undefined);
            mockAuthController.user = { uid: "u1" };
            openLink("/auth/magic-link?token=unused");

            render(<LoginView authController={mockAuthController}/>);
            await act(async () => undefined);

            expect(mockAuthController.magicLinkLogin).not.toHaveBeenCalled();
        });

        it("reads a magic link only under /auth", () => {
            expect(readEmailLinkAction({ pathname: "/admin/auth/magic-link", search: "?token=t" })).toEqual({ kind: "magic-link", token: "t" });
            expect(readEmailLinkAction({ pathname: "/magic-link", search: "?token=t" })).toBeNull();
            expect(appAddressOfEmailLink({ origin: "https://example.com", pathname: "/admin/auth/magic-link" }))
                .toBe("https://example.com/admin/");
        });

        it("leaves the link for the app's own address, base path kept", () => {
            expect(appAddressOfEmailLink({ origin: "https://example.com", pathname: "/admin/reset-password" }))
                .toBe("https://example.com/admin/");
            expect(appAddressOfEmailLink({ origin: "https://example.com", pathname: "/verify-email" }))
                .toBe("https://example.com/");
        });

        it("shows the sign-in screen for a path that only looks similar", () => {
            openLink("/users/reset-passwords?token=x");

            render(<LoginView authController={mockAuthController}/>);

            expect(screen.getByLabelText("Password")).toHaveAttribute("type", "password");
        });
    });

    describe("returning from an OAuth redirect", () => {
        afterEach(() => {
            window.history.replaceState(null, "", "/");
        });

        it("strips the callback parameters without erasing the router's entry state", () => {
            // react-router keeps `{ usr, key, idx }` on every history entry and
            // computes Back from `idx`. Replacing it with `{}` left the entry
            // with no index, so the next Back was a POP the router could not
            // measure — and a POP with no delta walks past every unsaved-changes
            // blocker in the admin for the rest of the session.
            const routerState = { usr: null, key: "k1", idx: 4 };
            window.history.replaceState(routerState, "", "/login?error=access_denied&state=s1");

            render(<LoginView authController={mockAuthController}/>);

            expect(window.location.search).toBe("");
            expect(window.history.state).toEqual(routerState);
        });
    });

    /**
     * An account with TOTP enrolled is refused a session by its password with
     * `401 MFA_REQUIRED { mfaToken, factors }`. The login view had no second
     * step, so it showed that refusal as an error and the account could never
     * sign in to the admin.
     */
    describe("second factor", () => {
        function mfaRequired(factors: Array<{ id: string; factorType: string; friendlyName?: string }> = [{ id: "f1", factorType: "totp" }]) {
            return Object.assign(new Error("Multi-factor authentication is required to complete sign-in."), {
                code: "MFA_REQUIRED",
                status: 401,
                details: { mfaToken: "pending-1", factors }
            });
        }

        function refusal(code: string, status = 401) {
            return Object.assign(new Error(code), { code, status });
        }

        /**
         * A controller that behaves like the real one where it matters here:
         * a refused sign-in lands in `authProviderError`, and a verified
         * challenge signs the user in.
         */
        function Harness({ controller, refusalOnSignIn, verify }: {
            controller: any,
            refusalOnSignIn: Error,
            verify: jest.Mock
        }) {
            const [authProviderError, setAuthProviderError] = React.useState<Error | null>(null);
            const [user, setUser] = React.useState<{ uid: string } | null>(null);
            if (user) return <div>signed in as {user.uid}</div>;
            return <LoginView authController={{
                ...controller,
                authProviderError,
                user,
                emailPasswordLogin: async () => {
                    setAuthProviderError(refusalOnSignIn);
                    throw refusalOnSignIn;
                },
                verifyMfaChallenge: async (mfaToken: string, challengeId: string, code: string) => {
                    await verify(mfaToken, challengeId, code);
                    setAuthProviderError(null);
                    setUser({ uid: "u1" });
                }
            }}/>;
        }

        async function signInWithPassword() {
            fireEvent.change(await screen.findByPlaceholderText("you@example.com"), { target: { value: "mfa@corabase.dev" } });
            fireEvent.change(await screen.findByLabelText("Password"), { target: { value: "password123" } });
            await act(async () => {
                fireEvent.click(await screen.findByRole("button", { name: /^Sign in$/i }));
            });
        }

        async function enterCode(code: string) {
            fireEvent.change(await screen.findByLabelText("auth_mfa_code_label"), { target: { value: code } });
            await act(async () => {
                fireEvent.click(screen.getByRole("button", { name: "auth_mfa_verify" }));
            });
        }

        let verify: jest.Mock;

        beforeEach(() => {
            verify = jest.fn().mockResolvedValue(undefined);
            mockAuthController.startMfaChallenge = jest.fn().mockResolvedValue("ch1");
        });

        it("asks for a code after the password, and a correct code signs in", async () => {
            render(<Harness controller={mockAuthController} refusalOnSignIn={mfaRequired()} verify={verify}/>);

            await signInWithPassword();

            const codeField = await screen.findByLabelText("auth_mfa_code_label");
            expect(codeField).toHaveAttribute("autocomplete", "one-time-code");
            // The refusal is the step's cue, not an error to show.
            expect(screen.queryByText(/Multi-factor authentication is required/)).not.toBeInTheDocument();

            await enterCode("418293");

            expect(mockAuthController.startMfaChallenge).toHaveBeenCalledWith("pending-1", "f1");
            expect(verify).toHaveBeenCalledWith("pending-1", "ch1", "418293");
            expect(await screen.findByText("signed in as u1")).toBeInTheDocument();
        });

        it("takes a recovery code in the same field", async () => {
            render(<Harness controller={mockAuthController} refusalOnSignIn={mfaRequired()} verify={verify}/>);
            await signInWithPassword();

            await enterCode("  ABCD-EFGH  ");

            expect(verify).toHaveBeenCalledWith("pending-1", "ch1", "ABCD-EFGH");
        });

        it("opens the step for a refusal from a provider button too", () => {
            mockAuthController.verifyMfaChallenge = jest.fn();
            mockAuthController.authProviderError = mfaRequired();

            render(<LoginView authController={mockAuthController}/>);

            expect(screen.getByLabelText("auth_mfa_code_label")).toBeInTheDocument();
            expect(screen.queryByRole("button", { name: /Sign in with email/i })).not.toBeInTheDocument();
        });

        it("says a wrong code is wrong, and answers the same challenge with the next one", async () => {
            verify.mockRejectedValueOnce(refusal("INVALID_CODE")).mockResolvedValueOnce(undefined);
            render(<Harness controller={mockAuthController} refusalOnSignIn={mfaRequired()} verify={verify}/>);
            await signInWithPassword();

            await enterCode("000000");

            expect(screen.getByText("auth_mfa_code_invalid")).toBeInTheDocument();
            expect(screen.getByLabelText("auth_mfa_code_label")).toHaveValue("");

            await enterCode("418293");

            expect(mockAuthController.startMfaChallenge).toHaveBeenCalledTimes(1);
            expect(verify).toHaveBeenLastCalledWith("pending-1", "ch1", "418293");
            expect(await screen.findByText("signed in as u1")).toBeInTheDocument();
        });

        it("opens a new challenge for the code after one that is spent", async () => {
            mockAuthController.startMfaChallenge = jest.fn()
                .mockResolvedValueOnce("ch1")
                .mockResolvedValueOnce("ch2");
            verify.mockRejectedValueOnce(refusal("CHALLENGE_EXHAUSTED")).mockResolvedValueOnce(undefined);
            render(<Harness controller={mockAuthController} refusalOnSignIn={mfaRequired()} verify={verify}/>);
            await signInWithPassword();

            await enterCode("000000");

            expect(screen.getByText("auth_mfa_challenge_exhausted")).toBeInTheDocument();

            await enterCode("418293");

            expect(mockAuthController.startMfaChallenge).toHaveBeenCalledTimes(2);
            expect(verify).toHaveBeenLastCalledWith("pending-1", "ch2", "418293");
        });

        it("says the sign-in has expired, and sends the visitor back to sign in again", async () => {
            mockAuthController.startMfaChallenge = jest.fn().mockRejectedValue(refusal("UNAUTHORIZED"));
            render(<Harness controller={mockAuthController} refusalOnSignIn={mfaRequired()} verify={verify}/>);
            await signInWithPassword();

            await enterCode("418293");

            expect(screen.getByText("auth_mfa_expired")).toBeInTheDocument();
            expect(verify).not.toHaveBeenCalled();

            fireEvent.click(screen.getByRole("button", { name: "auth_mfa_sign_in_again" }));

            expect(await screen.findByLabelText("Password")).toBeInTheDocument();
            expect(screen.queryByLabelText("auth_mfa_code_label")).not.toBeInTheDocument();
        });

        it("goes back to the sign-in it came from, without the refusal as an error", async () => {
            render(<Harness controller={mockAuthController} refusalOnSignIn={mfaRequired()} verify={verify}/>);
            await signInWithPassword();
            await screen.findByLabelText("auth_mfa_code_label");

            fireEvent.click(screen.getByRole("button", { name: "back" }));

            expect(await screen.findByPlaceholderText("you@example.com")).toBeInTheDocument();
            expect(screen.queryByLabelText("auth_mfa_code_label")).not.toBeInTheDocument();
            expect(screen.queryByText(/Multi-factor authentication is required/)).not.toBeInTheDocument();
        });

        it("offers a choice of factor only when there is more than one", async () => {
            mockAuthController.verifyMfaChallenge = jest.fn();
            mockAuthController.authProviderError = mfaRequired([
                { id: "f1", factorType: "totp", friendlyName: "Phone" },
                { id: "f2", factorType: "totp", friendlyName: "Tablet" }
            ]);
            const { unmount } = render(<LoginView authController={mockAuthController}/>);

            expect(screen.getByRole("combobox", { name: "auth_mfa_factor_label" })).toHaveTextContent("Phone");
            unmount();

            mockAuthController.authProviderError = mfaRequired();
            render(<LoginView authController={mockAuthController}/>);

            expect(screen.queryByRole("combobox", { name: "auth_mfa_factor_label" })).not.toBeInTheDocument();
        });

        it("shows the refusal as before when the controller cannot take a second step", () => {
            delete mockAuthController.startMfaChallenge;
            mockAuthController.authProviderError = mfaRequired();

            render(<LoginView authController={mockAuthController}/>);

            expect(screen.queryByLabelText("auth_mfa_code_label")).not.toBeInTheDocument();
            expect(screen.getByText(/Multi-factor authentication is required/)).toBeInTheDocument();
        });
    });

    describe("form-first layout", () => {
        const GOOGLE_ID = "test-client-id.apps.googleusercontent.com";

        it("opens on the email form, with no button list and no way back from it", () => {
            render(<LoginView authController={mockAuthController} layout="form-first"/>);

            expect(screen.getByPlaceholderText("you@example.com")).toBeInTheDocument();
            expect(screen.getByLabelText("Password")).toBeInTheDocument();
            expect(screen.queryByRole("button", { name: /Sign in with email/i })).not.toBeInTheDocument();
            expect(screen.queryByRole("button", { name: "back" })).not.toBeInTheDocument();
        });

        it("signs in with email straight from the home screen", async () => {
            render(<LoginView authController={mockAuthController} layout="form-first"/>);

            fireEvent.change(screen.getByPlaceholderText("you@example.com"), { target: { value: "test@corabase.dev" } });
            fireEvent.change(screen.getByLabelText("Password"), { target: { value: "password123" } });
            await act(async () => {
                fireEvent.click(screen.getByRole("button", { name: /^Sign in$/i }));
            });

            expect(mockAuthController.emailPasswordLogin).toHaveBeenCalledWith("test@corabase.dev", "password123");
        });

        it("puts the providers in a row under the form, by name", () => {
            mockAuthController.capabilities.enabledProviders = ["google"];
            render(<LoginView authController={mockAuthController} layout="form-first" googleClientId={GOOGLE_ID}/>);

            expect(screen.getByText("or_continue_with")).toBeInTheDocument();
            expect(screen.getByRole("button", { name: "Google" })).toBeInTheDocument();
            expect(screen.queryByRole("button", { name: /Sign in with Google/i })).not.toBeInTheDocument();
        });

        it("draws no rule when there is no provider to continue with", () => {
            render(<LoginView authController={mockAuthController} layout="form-first"/>);
            expect(screen.queryByText("or_continue_with")).not.toBeInTheDocument();
        });

        it("offers the newsletter on the form and subscribes the address that signed in", async () => {
            const onNewsletterOptIn = jest.fn();
            render(<LoginView authController={mockAuthController} layout="form-first" onNewsletterOptIn={onNewsletterOptIn}/>);

            fireEvent.click(screen.getByText("join_newsletter").closest("label")!.querySelector("button")!);
            fireEvent.change(screen.getByPlaceholderText("you@example.com"), { target: { value: "reader@example.com" } });
            fireEvent.change(screen.getByLabelText("Password"), { target: { value: "password123" } });
            await act(async () => {
                fireEvent.click(screen.getByRole("button", { name: /^Sign in$/i }));
            });

            expect(onNewsletterOptIn).toHaveBeenCalledWith("reader@example.com");
        });

        it("goes to registration and comes back to the form, not to a button list", async () => {
            render(<LoginView authController={mockAuthController} layout="form-first"/>);

            fireEvent.click(screen.getByRole("button", { name: /Create one/i }));
            expect(await screen.findByRole("button", { name: /Create account/i })).toBeInTheDocument();

            fireEvent.click(screen.getByRole("button", { name: "back" }));
            expect(await screen.findByRole("button", { name: /^Sign in$/i })).toBeInTheDocument();
            expect(screen.queryByRole("button", { name: /Sign in with email/i })).not.toBeInTheDocument();
        });

        it("draws no card chrome: no theme menu of its own", () => {
            render(<LoginView authController={mockAuthController} layout="form-first"/>);
            expect(screen.queryByRole("button", { name: "Toggle theme" })).not.toBeInTheDocument();
        });
    });
});
