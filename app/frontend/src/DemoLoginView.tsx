import React, { useState } from "react";
import { LoginView } from "@corabase/app";
import { Checkbox, Typography } from "@corabase/ui";
import type { CorabaseAuthController } from "@corabase/app";

/**
 * Subscriptions are recorded on the Corabase Cloud control plane (same store the
 * console login uses), not on the demo backend. Fire-and-forget: a hiccup here
 * must never surface at login. Only for visitors who ticked the newsletter box —
 * every visitor's address is kept regardless, as their account in the demo's
 * `corabase.users` (the hourly reset clears the content tables, never the users).
 */
function subscribeToNewsletter(email: string) {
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
 * The standard LoginView, gated on the privacy tick.
 *
 * Every visitor signs in as themselves: there is no shared account, nothing is
 * pre-filled and there is no way past the form without one. A new visitor
 * creates an account with their email (or Google) and lands as an `editor`
 * (`defaultRole` in `backend/src/index.ts`), so they can change the demo data,
 * which the hourly reset puts back — but cannot read the users table, which
 * holds every other visitor's address.
 */
export function DemoLoginView({ authController, googleClientId }: DemoLoginViewProps) {
    const [privacyAccepted, setPrivacyAccepted] = useState(false);

    return (
        <LoginView
            authController={authController}
            googleClientId={googleClientId}
            subtitle="Sign in, or create a free account with your email, to open the demo."
            disabled={!privacyAccepted}
            onNewsletterOptIn={subscribeToNewsletter}
            topComponent={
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
            }
        />
    );
}
