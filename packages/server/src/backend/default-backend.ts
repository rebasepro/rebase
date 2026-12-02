/**
 * The process default: the backend the module-level API answers for.
 *
 * `corabase` outside any request, `verifyAccessToken` and the other JWT helpers,
 * `getAccessModel`, `verifyCredential`, `extractUserFromToken`, the auth
 * limiters exported as constants, and topics and queues published from code
 * no backend is running. Each is one shallow step above the backend's own
 * services, for code that has no backend in hand — a function file, a script,
 * a test.
 *
 * `initializeCorabaseBackend` installs its backend here. `createCorabaseBackend`
 * does not: a backend built by hand answers for itself
 * (`backend.services`, `backend.corabase`) and sets nothing anyone else reads,
 * so two of them in one process stay two. Make one of them the default when
 * the process uses the module-level API.
 *
 * @module
 */
import type { CorabaseServerClient } from "@corabase/types";
import { processJwtService, setDefaultJwtService } from "../auth/jwt";
import { setDefaultAccessControl } from "../auth/access";
import { configureCredentials } from "../auth/verify-credential";
import { configureUserPicking } from "../auth/user-picking";
import { setSharedRateLimitStore } from "../auth/rate-limiter";
import { _initCorabase } from "../singleton";
import { setDefaultBackendScope } from "./scope";
import type { BackendServices } from "./services";

/**
 * Make `backend` the process default: what `corabase`, the JWT helpers,
 * `getAccessModel`, `verifyCredential` and topics and queues answer for
 * outside any request a backend is serving.
 *
 * @example
 * ```ts
 * const backend = await createCorabaseBackend({ database, auth, collections, provision: true });
 * setDefaultBackend(backend); // `import { corabase } from "@corabase/server"` is now this backend, everywhere
 * ```
 */
export function setDefaultBackend(backend: { corabase: CorabaseServerClient; services: BackendServices }): void {
    const { services } = backend;
    // A backend given no JWT secret signs with the process default already;
    // installing that as the default would point it at itself.
    if (services.jwt !== processJwtService) setDefaultJwtService(services.jwt);
    setDefaultAccessControl(services.access);
    configureCredentials({ apiKeyStore: services.apiKeyStore, authAdapter: services.authAdapter });
    configureUserPicking(services.tables);
    setSharedRateLimitStore(services.rateLimitStore);
    _initCorabase(backend.corabase);
    setDefaultBackendScope({ corabase: backend.corabase, topics: services.topics, queues: services.queues });
}
