/**
 * What happens when the owner of an address proves it for the first time.
 *
 * Nothing verifies the address an account is made with: `POST /auth/register`
 * takes whatever it is given, and so does a sign-in through a provider that
 * does not vouch for the address (Spotify and Facebook never do; Discord and
 * multi-tenant Microsoft sometimes do not). So anyone can make an account for
 * someone else's address and leave a way in on it — a password, or the
 * provider identity they signed up with — then wait for the owner.
 *
 * The owner turns up by proving the address: a magic link, an email code or a
 * password reset, each read out of their inbox. That proof used to mark the
 * account verified and leave the attacker's way in where it was, so the owner
 * and the attacker shared the account from then on. Now the proof also removes
 * everything on the account that nobody proved: the password, every identity
 * whose provider did not vouch for this address, and every session.
 *
 * And every other credential an attacker could have minted from that session
 * before the owner turned up, each of which outlived the proof until it was
 * listed here: a personal API key (it acts as the account, with whatever roles
 * the account holds next — the platform door makes it `admin`), an MFA factor
 * and its recovery codes (only the attacker can answer it, so it locked the
 * owner out of their own sign-in), and a pending change of address (its
 * confirm link went to the attacker's inbox, and following it after the proof
 * moved the account there). OAuth grants to `/mcp` and device sign-ins are
 * sessions, and end with them.
 *
 * @module
 */

import type { Context } from "hono";
import { normalizeEmail } from "@rebasepro/common";
import { ApiError } from "../api/errors";
import type { HonoEnv } from "../api/types";
import { logger } from "../utils/logger";
import type { ApiKeyStore } from "./api-keys/api-key-store";
import type { AuthRepository, OAuthProviderProfile, UserData, UserIdentityData } from "./interfaces";
import { replaceUserPassword } from "./token-revocation";

/** What a proof of address needs from an API key store: find an account's personal keys and revoke them. */
export type PersonalKeyRevoker = Pick<ApiKeyStore, "listApiKeys" | "revokeApiKey">;

/**
 * The API key store of the backend serving this request
 * (`backend.services.apiKeyStore`), for {@link confirmAddressOwnership} to
 * revoke the account's personal keys in. Undefined on a backend that keeps no
 * keys, which then has none to revoke.
 */
export function apiKeysOf(c: Context<HonoEnv>): PersonalKeyRevoker | undefined {
    return c.get("services")?.apiKeyStore;
}

/**
 * The profile stored with a linked OAuth identity.
 *
 * `emailVerified` is recorded so that a later proof of the address can tell an
 * identity whose provider vouched for it from one whose provider did not.
 */
export function identityProfileData(profile: OAuthProviderProfile): Record<string, unknown> {
    return { email: profile.email, emailVerified: profile.emailVerified === true };
}

/**
 * Did this identity's provider vouch for `email` when it was linked?
 *
 * Only whoever controls the inbox can hold a provider account that vouches for
 * the address, so such an identity is the owner's. An identity linked before
 * the flag was recorded reads as not vouching: it is detached, and if its
 * provider does vouch, the next sign-in with it links it again.
 */
export function identityVouchesForAddress(identity: UserIdentityData, email: string): boolean {
    const profile = identity.profileData;
    return profile?.emailVerified === true
        && typeof profile.email === "string"
        && normalizeEmail(profile.email) === normalizeEmail(email);
}

/**
 * Settle an account whose address its owner has just proven, and mark it
 * verified.
 *
 * Call it only for an account that is not yet verified, from a route that has
 * just consumed something mailed to the address. It detaches every identity
 * whose provider did not vouch for the address, sets the password to
 * `passwordHash` — the one the owner just chose on a reset, or `null` to remove
 * the one somebody else may have registered with — ends every session, then
 * revokes every personal API key, removes every MFA factor and recovery code
 * and cancels a pending change of address, in that order and before the
 * account is marked verified. A failure on the way refuses the proof with the
 * account still unverified, rather than verify it with something left on it.
 *
 * `apiKeys` is required, even where it is `undefined`, so that a door added
 * later cannot forget the keys: pass {@link apiKeysOf} the request.
 *
 * A repository that cannot detach an identity makes this refuse with 409 when
 * there is one to detach. Marking the account verified with the identity still
 * on it is the takeover itself, and leaving the account unverified while
 * signing the owner in would share the account all the same.
 */
export async function confirmAddressOwnership(
    authRepo: AuthRepository,
    user: Pick<UserData, "id" | "email" | "passwordHash">,
    passwordHash: string | null,
    options: {
        /**
         * The backend's API key store, whose personal keys for this account
         * are revoked — {@link apiKeysOf}. `undefined` when it keeps none.
         */
        apiKeys: PersonalKeyRevoker | undefined;
        /**
         * Whoever proved the address also holds a live session of this very
         * account, so nothing on it is a stranger's: it was all put there by
         * the person now holding the inbox. Nothing is removed and no session
         * ends; the account is only marked verified. See `GET /auth/verify-email`.
         */
        everythingProven?: boolean;
    }
): Promise<AddressProofOutcome> {
    if (options.everythingProven) {
        await authRepo.setEmailVerified(user.id, true);
        return { removedPassword: false, removedProviders: [], revokedApiKeys: 0, removedMfaFactors: 0, cancelledEmailChange: false };
    }

    const unproven = (await authRepo.getUserIdentities(user.id))
        .filter(identity => !identityVouchesForAddress(identity, user.email));

    if (unproven.length > 0) {
        if (typeof authRepo.unlinkUserIdentity !== "function") {
            logger.error("[Security Audit] Proof of address refused: the account has sign-in methods nobody proved, and this auth repository cannot remove them", {
                eventType: "auth.address_proof.refused",
                uid: user.id,
                providers: unproven.map(identity => identity.provider)
            });
            throw ApiError.conflict(
                "This account has sign-in methods that were added before its email address was verified, " +
                "and this backend cannot remove them. Ask an administrator to review the account.",
                "UNVERIFIED_IDENTITIES"
            );
        }
        for (const identity of unproven) {
            await authRepo.unlinkUserIdentity(user.id, identity.provider, identity.providerId);
        }
    }

    // Sessions first: nobody holding one can mint a key, a factor or an
    // address change while the rest is cleared.
    await replaceUserPassword(authRepo, user.id, passwordHash);
    const revokedApiKeys = await revokePersonalKeys(options.apiKeys, user.id);
    const removedMfaFactors = await removeMfa(authRepo, user.id);
    const cancelledEmailChange = await cancelEmailChange(authRepo, user.id);
    await authRepo.setEmailVerified(user.id, true);

    const outcome: AddressProofOutcome = {
        // Removed means a password was there and is not any more; keeping the
        // same hash (the owner proved it) or setting a new one is not removal.
        removedPassword: Boolean(user.passwordHash) && passwordHash === null,
        removedProviders: unproven.map(identity => identity.provider),
        revokedApiKeys,
        removedMfaFactors,
        cancelledEmailChange
    };
    if (unproven.length > 0 || user.passwordHash || revokedApiKeys > 0 || removedMfaFactors > 0 || cancelledEmailChange) {
        logger.info("[Security Audit] First proof of address removed sign-in methods and credentials nobody proved", {
            eventType: "auth.address_proof.cleared",
            uid: user.id,
            removedProviders: outcome.removedProviders,
            replacedPassword: Boolean(user.passwordHash) && passwordHash !== user.passwordHash,
            revokedApiKeys,
            removedMfaFactors,
            cancelledEmailChange
        });
    }
    return outcome;
}

/** Revoke every live personal key the account owns. Returns how many. */
async function revokePersonalKeys(apiKeys: PersonalKeyRevoker | undefined, uid: string): Promise<number> {
    if (!apiKeys) return 0;
    let revoked = 0;
    for (const key of await apiKeys.listApiKeys({ kind: "personal", owner_uid: uid })) {
        if (key.revoked_at) continue;
        if (await apiKeys.revokeApiKey(key.id, uid)) revoked++;
    }
    return revoked;
}

/** Remove every MFA factor on the account, verified or not, and its recovery codes. Returns how many factors. */
async function removeMfa(
    authRepo: Pick<AuthRepository, "getMfaFactors" | "deleteMfaFactor" | "deleteAllRecoveryCodes">,
    uid: string
): Promise<number> {
    const factors = await authRepo.getMfaFactors(uid);
    for (const factor of factors) {
        await authRepo.deleteMfaFactor(factor.id, uid);
    }
    await authRepo.deleteAllRecoveryCodes(uid);
    return factors.length;
}

/** Cancel a change of address waiting on its confirm link. Returns whether there was one. */
async function cancelEmailChange(
    authRepo: Pick<AuthRepository, "getPendingEmailChange" | "setPendingEmailChange">,
    uid: string
): Promise<boolean> {
    if (typeof authRepo.setPendingEmailChange !== "function") return false;
    const pending = await authRepo.getPendingEmailChange?.(uid) ?? null;
    await authRepo.setPendingEmailChange(uid, null);
    return pending !== null;
}

/** What a first proof of address took off the account. */
export interface AddressProofOutcome {
    /** A password was on the account, nobody proved it, and it is gone. */
    removedPassword: boolean;
    /** The providers whose identities were detached for not vouching for the address. */
    removedProviders: string[];
    /** How many live personal API keys of the account were revoked. */
    revokedApiKeys: number;
    /** How many MFA factors were removed (their recovery codes went with them). */
    removedMfaFactors: number;
    /** A change of address was waiting on its confirm link, and was cancelled. */
    cancelledEmailChange: boolean;
}
