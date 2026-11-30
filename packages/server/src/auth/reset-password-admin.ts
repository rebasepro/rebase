/**
 * Standalone admin endpoint for resetting a user's password.
 *
 * Hook resolution order:
 * 1. Auth-table hook (`auth.onResetPassword` on `defineAuthTable`)
 * 2. Backend-level hook (`AuthHooks.onAdminResetPassword`)
 * 3. Built-in default (send reset email, or generate temp password)
 *
 * Whichever of them runs, the account's existing sessions end, and a
 * `temporaryPassword` in its result becomes the account's password before the
 * response shows it to the admin.
 */

import { Hono } from "hono";
import { ApiError, errorHandler } from "../api/errors";
import type { AuthRepository } from "./interfaces";
import { createRequireAuth } from "./middleware";
import { assertMayManageAccount, requireScope } from "./access";
import type { AuthHooks } from "./auth-hooks";
import { resolveAuthHooks } from "./auth-hooks";
import { generateSecurePassword, generateSecureToken, hashToken } from "./admin-user-ops";
import { replaceUserPassword, revokeAllSessions } from "./token-revocation";
import { getPasswordResetTemplate, resolveEmailBranding } from "../email/templates";
import { resolveEmailLinkBase } from "../email/link-base";
import type { EmailService, EmailConfig } from "../email";
import type { HonoEnv } from "../api/types";
import type { CompiledAuthHooks } from "@rebasepro/types";
import { logger } from "../utils/logger";

export interface ResetPasswordRouteConfig {
    authRepo: AuthRepository;
    emailService?: EmailService;
    emailConfig?: EmailConfig;
    serviceKey?: string;
    authHooks?: AuthHooks;
    /** The auth table's `onCreateUser` / `onResetPassword` (`defineAuthTable`'s `auth`), compiled. */
    authTableHooks?: CompiledAuthHooks;
}

/**
 * Create a standalone admin route for resetting user passwords.
 *
 * Mounts: POST /users/:uid/reset-password
 */
export function createResetPasswordRoute(config: ResetPasswordRouteConfig): Hono<HonoEnv> {
    const router = new Hono<HonoEnv>();
    const authRepo = config.authRepo;
    const { emailService, emailConfig, authTableHooks } = config;
    const ops = resolveAuthHooks(config.authHooks);

    router.onError(errorHandler);
    router.use("/*", createRequireAuth({
        serviceKey: config.serviceKey,
        // A demoted admin must not still be able to reset anyone's password.
        resolveRoles: uid => authRepo.getUserRoleIds(uid),
        revocationRepo: authRepo
    }));

    router.post("/users/:uid/reset-password", requireScope("users:write"), async (c) => {
        const uid = c.req.param("uid");
        const existing = await authRepo.getUserById(uid);
        if (!existing) {
            throw ApiError.notFound("User not found");
        }
        // A reset hands the caller the account. Not one that outranks them.
        assertMayManageAccount(c, await authRepo.getUserRoleIds(uid));

        let invitationSent = false;
        let temporaryPassword: string | undefined;
        // Distinguishes "email was never configured" from "email is configured but
        // the send failed" — both fall back to a temporary password.
        let emailDeliveryFailed = false;

        // Parse optional body — if a password is provided, set it directly
        const body = await c.req.json().catch(() => ({}));
        const chosenPassword = body.password ? body.password as string : undefined;

        if (chosenPassword) {
            const validation = ops.validatePasswordStrength(chosenPassword);
            if (!validation.valid) {
                throw ApiError.badRequest(
                    `Password too weak: ${validation.errors.join(", ")}`,
                    "WEAK_PASSWORD"
                );
            }
        }
        // 1. The auth table's hook (closest to the data)
        else if (authTableHooks?.onResetPassword) {
            const isEmailConfigured = !!(emailService && emailService.isConfigured());
            const hookResult = await authTableHooks.onResetPassword(existing.id, {
                hashPassword: (password: string) => ops.hashPassword(password),
                sendEmail: isEmailConfigured
                    ? (options) => emailService!.send(options)
                    : undefined,
                emailConfigured: isEmailConfigured,
                appName: emailConfig?.appName || "Corabase",
                resetPasswordUrl: emailConfig?.resetPasswordUrl || ""
            });
            temporaryPassword = hookResult.temporaryPassword;
            invitationSent = hookResult.invitationSent ?? false;
        }
        // 2. Backend-level hook (global override)
        else if (ops.onAdminResetPassword) {
            const hookResult = await ops.onAdminResetPassword(existing.id, {
                authRepo,
                emailService,
                emailConfig
            });
            temporaryPassword = hookResult.temporaryPassword;
            invitationSent = hookResult.invitationSent ?? false;
        }
        // 3. Built-in default
        else {
            const isEmailConfigured = !!(emailService && emailService.isConfigured());

            if (isEmailConfigured) {
                const token = generateSecureToken();
                const tokenHash = hashToken(token);
                const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

                // Outside the `try` below, deliberately. Its `catch` answers
                // "the email did not go out" with a temporary password, which is
                // right for a failed send and wrong for a failed database write:
                // when minting the token fails, the honest answer is a 500 and
                // the password left as it was, not a new one nobody asked for.
                await authRepo.createPasswordResetToken(existing.id, tokenHash, expiresAt);

                try {
                    // The resolver the forgot-password email uses — see the
                    // same line in `finalizeAdminUserCreation`.
                    const baseUrl = resolveEmailLinkBase(emailConfig, "resetPassword");
                    const setPasswordUrl = `${baseUrl}/reset-password?token=${token}`;

                    const { appName, logoUrl } = resolveEmailBranding(emailConfig);
                    const templateFn = emailConfig?.templates?.passwordReset;
                    const emailContent = templateFn
                        ? templateFn(setPasswordUrl, { email: existing.email,
displayName: existing.displayName })
                        : getPasswordResetTemplate(setPasswordUrl, { email: existing.email,
displayName: existing.displayName }, appName, logoUrl);

                    await emailService!.send({
                        to: existing.email,
                        subject: emailContent.subject,
                        html: emailContent.html,
                        text: emailContent.text
                    });
                    invitationSent = true;
                } catch (emailError: unknown) {
                    logger.error("Failed to send reset email", { error: emailError instanceof Error ? emailError.message : emailError });
                    // Fall back to returning the temporary password
                    temporaryPassword = generateSecurePassword();
                    emailDeliveryFailed = true;
                }
            } else {
                // No email service — generate password, set it, and return one-time
                temporaryPassword = generateSecurePassword();
            }
        }

        // The password this reset leaves the account with: the one the admin
        // typed, or the temporary one the response is about to show them —
        // whichever branch produced it, a hook's included. It is written here,
        // once. A hook's used to be shown and never written, and the collection
        // hook has no way to write one, so the admin handed over a password
        // that did not work. `undefined` means the password does not change
        // yet: a link went out, or a hook sent its own.
        const newPassword = chosenPassword ?? temporaryPassword;

        // An admin reset is what an administrator reaches for when an account
        // is compromised, so it ends every session the account holds, on every
        // branch — including the ones that set no password: an emailed link
        // changes nothing until the user opens it, and a stolen refresh token
        // would otherwise go on minting access tokens in the meantime.
        if (newPassword) {
            await replaceUserPassword(authRepo, existing.id, await ops.hashPassword(newPassword));
        } else {
            await revokeAllSessions(authRepo, existing.id);
        }

        const userRoles = await authRepo.getUserRoleIds(existing.id);

        return c.json({
            user: {
                uid: existing.id,
                email: existing.email,
                displayName: existing.displayName,
                roles: userRoles
            },
            invitationSent,
            ...(temporaryPassword ? { temporaryPassword } : {}),
            ...(emailDeliveryFailed ? { emailDeliveryFailed } : {})
        }, 200);
    });

    return router;
}
