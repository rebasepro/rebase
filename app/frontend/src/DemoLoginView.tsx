import React, { useState } from "react";
import { LoginView } from "@corabase/app";
import { Button, Checkbox, Typography } from "@corabase/ui";
import type { CorabaseAuthController } from "@corabase/app";

const DEMO_EMAIL = "demo@corabase.dev";
const DEMO_PASSWORD = "DemoRebase2026!";

/**
 * Subscriptions are recorded on the Corabase Cloud control plane (same store the
 * console login uses), not on the demo backend — the demo database is wiped
 * routinely. Fire-and-forget: a hiccup here must never surface at login.
 * The shared demo account is filtered out — nearly everyone signs in with the
 * pre-filled credentials, and subscribing demo@corabase.dev would be noise.
 */
function subscribeToNewsletter(email: string) {
    if (email.trim().toLowerCase() === DEMO_EMAIL) return;
    fetch("https://app.corabase.dev/api/functions/newsletter", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email, source: "demo" })
    }).catch(() => undefined);
}

export interface DemoLoginViewProps {
    authController: CorabaseAuthController;
    googleClientId?: string;
}

const PRIVACY_POLICY_URL = "https://corabase.dev/policy/privacy_policy/";

function PrivacyPolicyLink() {
    return (
        <a
            href={PRIVACY_POLICY_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="underline text-primary dark:text-primary-light"
        >
            Privacy Policy
        </a>
    );
}

/**
 * The standard LoginView with a one-click way into the shared demo account on
 * top.
 *
 * "Try the demo" is the primary button on every corabase.dev page, and it used to
 * land here on a form: tick the privacy box, then press "Sign in with email" on
 * pre-filled credentials — two steps before a visitor saw anything. The shared
 * account holds no personal data, so it opens in one click under a notice.
 * Signing in with your own account (email or Google) still takes the explicit
 * privacy tick, because that path records an address.
 */
export function DemoLoginView({ authController, googleClientId }: DemoLoginViewProps) {
    const [privacyAccepted, setPrivacyAccepted] = useState(false);
    const canOpenDemo = Boolean(authController.emailPasswordLogin);

    function openDemo() {
        if (!authController.emailPasswordLogin) return;
        void Promise.resolve(authController.emailPasswordLogin(DEMO_EMAIL, DEMO_PASSWORD))
            .catch(() => undefined);
    }

    return (
        <LoginView
            authController={authController}
            googleClientId={googleClientId}
            // Still pre-filled: the e2e global setup creates the demo account on
            // a fresh database through this form, and signs in through it after.
            defaultEmail={DEMO_EMAIL}
            defaultPassword={DEMO_PASSWORD}
            disabled={!privacyAccepted}
            onNewsletterOptIn={subscribeToNewsletter}
            topComponent={
                <div className="flex flex-col gap-3.5 mb-1">
                    {canOpenDemo && (
                        <div className="flex flex-col gap-2">
                            <Button
                                variant="filled"
                                color="primary"
                                size="medium"
                                className="h-10"
                                fullWidth
                                disabled={authController.authLoading}
                                onClick={openDemo}
                            >
                                Open the demo
                            </Button>
                            <Typography variant="caption" color="disabled" className="text-center leading-relaxed">
                                Shared account, reset regularly. By continuing you accept the{" "}
                                <PrivacyPolicyLink />.
                            </Typography>
                        </div>
                    )}

                    <div className="flex items-center gap-3 pt-1" role="separator">
                        <span className="h-px flex-1 bg-hairline"/>
                        <Typography variant="micro" color="disabled">
                            or sign in
                        </Typography>
                        <span className="h-px flex-1 bg-hairline"/>
                    </div>

                    <label className="flex items-center gap-2 cursor-pointer">
                        <Checkbox
                            checked={privacyAccepted}
                            onCheckedChange={(checked) => setPrivacyAccepted(checked === true)}
                            size="small"
                        />
                        <Typography variant="caption" color="secondary" className="select-none">
                            I accept the <PrivacyPolicyLink />
                        </Typography>
                    </label>
                </div>
            }
        />
    );
}
