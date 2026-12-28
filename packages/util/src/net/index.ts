export { isBlockedAddress } from "./address.js";
export {
    createGuardedDispatcher,
    createGuardedLookup,
    DEFAULT_MAX_RESPONSE_BYTES,
    type GuardedDispatcherOptions,
} from "./dispatcher.js";
export { type SafeFetchOptions, safeFetch } from "./fetch.js";
export { assertHttpUrl, isHttpUrl, redactUrl } from "./url.js";

import { createGuardedDispatcher } from "./dispatcher.js";
import { safeFetch } from "./fetch.js";
import { loadUndici } from "./undici.js";

/**
 * HTTP platforms load this at startup. Resolve fetch and the dispatcher
 * from the same undici installation, without Node's ESM conversion of
 * its CommonJS module graph. Pass a guarded dispatcher to raw fetch.
 */
export function getHttpTransport() {
    return { createGuardedDispatcher, safeFetch, fetch: loadUndici().fetch };
}
