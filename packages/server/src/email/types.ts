/**
 * Email service types and interfaces.
 *
 * The canonical `EmailService` and `EmailSendOptions` live in `@rebasepro/types`
 * so they can be used on the `RebaseClient` interface without pulling in
 * nodemailer. This module re-exports them beside the server-only config types
 * (SMTP, template functions, …), so a backend imports one module, not two.
 */

import type { EmailService, EmailSendOptions, EmailSendResult } from "@rebasepro/types";

export type { EmailService, EmailSendOptions, EmailSendResult };

/**
 * SMTP server configuration
 */
export interface SMTPConfig {
    host: string;
    port: number;
    secure?: boolean;
    auth?: {
        user: string;
        pass: string;
    };
    name?: string;
    /**
     * How many connections to the server a burst of mail may hold open at
     * once. Default 5. Connections are reused from one message to the next
     * and closed a few seconds after the last send, so a quiet server holds
     * none. Lower it for a provider that caps concurrent connections per
     * mailbox — Office 365 SMTP AUTH allows 3.
     */
    maxConnections?: number;
    /**
     * How long to wait for the server to accept the connection, to greet, and
     * between any two of its replies, in milliseconds. Default 30000.
     *
     * Invitation, verification and reset mails are sent while the request that
     * asked for them waits, so this bounds that request too. nodemailer's own
     * defaults — two minutes to connect, ten minutes of silence — outlast
     * every proxy in front of the server.
     */
    timeoutMs?: number;
}

/**
 * Template function for password reset emails
 */
export type PasswordResetTemplateFunction = (
    resetUrl: string,
    user: { email: string; displayName?: string | null }
) => { subject: string; html: string; text?: string };

/**
 * Template function for email verification emails
 */
export type EmailVerificationTemplateFunction = (
    verifyUrl: string,
    user: { email: string; displayName?: string | null }
) => { subject: string; html: string; text?: string };

/**
 * Template function for user invitation emails
 */
export type UserInvitationTemplateFunction = (
    setPasswordUrl: string,
    user: { email: string; displayName?: string | null }
) => { subject: string; html: string; text?: string };

/**
 * Template function for welcome emails sent after registration
 */
export type WelcomeEmailTemplateFunction = (
    user: { email: string; displayName?: string | null },
    appName: string
) => { subject: string; html: string; text?: string };

/**
 * Template function for magic link emails
 */
export type MagicLinkTemplateFunction = (
    magicLinkUrl: string,
    user: { email: string; displayName?: string | null }
) => { subject: string; html: string; text?: string };

/**
 * Template function for one-time sign-in code emails
 */
export type EmailOtpTemplateFunction = (
    code: string,
    user: { email: string; displayName?: string | null }
) => { subject: string; html: string; text?: string };

/**
 * Template function for the address-change confirmation, mailed to the new
 * address. `user.email` is the account's current address.
 */
export type EmailChangeTemplateFunction = (
    confirmUrl: string,
    user: { email: string; displayName?: string | null },
    newEmail: string
) => { subject: string; html: string; text?: string };

/**
 * Template function for the notice mailed to the old address when an address
 * change is asked for. Carries no link.
 */
export type EmailChangeNoticeTemplateFunction = (
    user: { email: string; displayName?: string | null },
    newEmail: string
) => { subject: string; html: string; text?: string };

/**
 * Complete email configuration
 */
export interface EmailConfig {
    /**
     * From address for all emails (e.g., "noreply@example.com" or "MyApp <noreply@example.com>")
     */
    from: string;

    /**
     * SMTP configuration for sending emails via SMTP server
     */
    smtp?: SMTPConfig;

    /**
     * Alternative: custom function to send emails
     * Use this for custom email providers (AWS SES SDK, Resend, etc.)
     */
    sendEmail?: (options: EmailSendOptions) => Promise<EmailSendResult | void>;

    /**
     * Base URL for password reset links (e.g., "https://myapp.com")
     * The reset link will be: {baseUrl}/reset-password?token={token}
     *
     * Must be absolute: mail clients have no base document to resolve a relative
     * href against. The verification and magic-link bases fall back to this
     * one and nothing falls back to it, so `createEmailService` refuses to
     * start when email is configured without it.
     */
    resetPasswordUrl?: string;

    /**
     * Base URL for email verification links (e.g., "https://myapp.com")
     * The verification link will be: {baseUrl}/verify-email?token={token}
     * Falls back to `resetPasswordUrl` if not set.
     */
    verifyEmailUrl?: string;

    /**
     * Base URL for magic link login (e.g., "https://myapp.com")
     * The magic link will be: {baseUrl}/auth/magic-link?token={token}
     * Falls back to `resetPasswordUrl` if not set.
     *
     * With `{token}` in it, it is the whole link instead, the token put where
     * the placeholder is: `"https://myapp.com/app.html#ml={token}"`, for a
     * frontend that does not serve `/auth/magic-link`. `MAGIC_LINK_URL`.
     */
    magicLinkUrl?: string;

    /**
     * Application name to use in email templates
     */
    appName?: string;

    /**
     * Absolute URL of the logo shown at the top of the default email templates,
     * rendered at 48x48 (e.g. "https://myapp.com/logo.png").
     *
     * Must be a PNG or JPG on a public `https:` URL — mail clients do not render
     * SVG and block `data:` URIs, and the image is fetched from the recipient's
     * client, not from the server. A value that is not an absolute http(s) URL
     * renders no logo rather than a broken image.
     *
     * Defaults to the Corabase mark **only when `appName` is also unset**. Setting
     * `appName` without `logoUrl` deliberately yields no logo, so that an app
     * that has branded itself never mails its users someone else's mark.
     */
    logoUrl?: string;

    /**
     * Custom email templates (optional - defaults are provided).
     *
     * A template receives `user.displayName` exactly as the account was
     * registered with it — user input, markup and all. Build the HTML with the
     * `html` tagged template exported from `@rebasepro/server`, which escapes
     * every interpolation, rather than a plain template literal.
     */
    templates?: {
        passwordReset?: PasswordResetTemplateFunction;
        emailVerification?: EmailVerificationTemplateFunction;
        userInvitation?: UserInvitationTemplateFunction;
        welcomeEmail?: WelcomeEmailTemplateFunction;
        magicLink?: MagicLinkTemplateFunction;
        emailOtp?: EmailOtpTemplateFunction;
        emailChange?: EmailChangeTemplateFunction;
        emailChangeNotice?: EmailChangeNoticeTemplateFunction;
    };
}
