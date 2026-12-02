/**
 * The request headers that change who a request runs as, read under both of
 * their spellings: `x-corabase-*` and the `x-rebase-*` name a client from
 * before the rename sends.
 *
 * Every guard that honours, refuses or authorises one of these headers reads
 * it through {@link identityHeader}, so a caller cannot slip past a check by
 * sending the other spelling. When both spellings arrive, the `x-corabase-*`
 * value is the one acted on — and it is judged exactly as the other would be.
 *
 * @module
 */

import {
    AUTH_FLOW_HEADER,
    IMPERSONATE_HEADER,
    LEGACY_AUTH_FLOW_HEADER,
    LEGACY_IMPERSONATE_HEADER,
    LEGACY_SIMULATE_API_KEY_ID_HEADER,
    LEGACY_SIMULATE_ROLE_HEADER,
    LEGACY_SIMULATE_USER_ID_HEADER,
    SIMULATE_API_KEY_ID_HEADER,
    SIMULATE_ROLE_HEADER,
    SIMULATE_USER_ID_HEADER
} from "@corabase/types";

/** Reads one request header by name, `undefined` when absent. */
export type HeaderReader = (name: string) => string | undefined;

/** A header that is read under both spellings. */
export type IdentityHeaderName =
    | typeof IMPERSONATE_HEADER
    | typeof SIMULATE_ROLE_HEADER
    | typeof SIMULATE_USER_ID_HEADER
    | typeof SIMULATE_API_KEY_ID_HEADER
    | typeof AUTH_FLOW_HEADER;

/** Each header's spelling from before the rename. */
export const LEGACY_IDENTITY_HEADERS: Readonly<Record<IdentityHeaderName, string>> = {
    [IMPERSONATE_HEADER]: LEGACY_IMPERSONATE_HEADER,
    [SIMULATE_ROLE_HEADER]: LEGACY_SIMULATE_ROLE_HEADER,
    [SIMULATE_USER_ID_HEADER]: LEGACY_SIMULATE_USER_ID_HEADER,
    [SIMULATE_API_KEY_ID_HEADER]: LEGACY_SIMULATE_API_KEY_ID_HEADER,
    [AUTH_FLOW_HEADER]: LEGACY_AUTH_FLOW_HEADER
};

/** The header's value under its `x-corabase-*` name, else under its old `x-rebase-*` one. */
export function identityHeader(read: HeaderReader, name: IdentityHeaderName): string | undefined {
    return read(name) ?? read(LEGACY_IDENTITY_HEADERS[name]);
}
