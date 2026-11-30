/**
 * Client-side logic error (e.g. accessing an unknown table when a typed
 * dictionary is available). A subclass of {@link CorabaseApiError}, so a single
 * `catch (e) { if (e instanceof CorabaseApiError) ... }` covers it too.
 *
 * The canonical definition now lives in `@corabase/types`; re-exported here to
 * preserve the historical `import { CorabaseClientError } from ".../errors"` path.
 */
export { CorabaseClientError, RebaseClientError } from "@corabase/types";
