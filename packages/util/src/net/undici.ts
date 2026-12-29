import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// IRC, XMPP and IMAP use the DNS/address guards without making HTTP
// requests. Load the same cached undici for both the Agent and fetch.
export function loadUndici(): typeof import("undici") {
    return require("undici");
}
