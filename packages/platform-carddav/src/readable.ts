import Ajv, { type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";
import { responseContactProperties } from "./schema.js";
import type { Contact } from "./types.js";

const ajv = new Ajv({ strictTypes: false });
addFormats(ajv);

const FIELDS = new Map<string, ValidateFunction>(
    Object.entries(responseContactProperties).map(([name, schema]) => [
        name,
        ajv.compile(schema),
    ]),
);
// One bad entry in these lists does not make the others wrong.
const LISTS = new Set([
    "additionalNames",
    "honorificPrefixes",
    "honorificSuffixes",
    "emails",
    "telephones",
    "addresses",
    "urls",
    "photoUrls",
]);

/**
 * Remove field values the response schema rejects, such as an empty EMAIL or
 * a PHOTO URL the schema does not accept. The server drops a whole collection
 * when any value in it is invalid, so one odd card would hide the address
 * book. Updates re-read the stored card, so a property left out here stays
 * on the server.
 */
export function omitInvalidFields(contact: Contact): Contact {
    const fields = contact as unknown as Record<string, unknown>;
    for (const [name, valid] of FIELDS) {
        const value = fields[name];
        // `id` comes from the request URL, not from the stored text.
        if (name === "id" || value === undefined || valid(value)) continue;
        const kept =
            LISTS.has(name) && Array.isArray(value)
                ? value.filter((entry) => valid([entry]))
                : [];
        if (kept.length && valid(kept)) fields[name] = kept;
        else delete fields[name];
    }
    return contact;
}
