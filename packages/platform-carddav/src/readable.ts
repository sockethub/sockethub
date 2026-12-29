import type { Contact } from "./types.js";
import validators from "./validators.js";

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

/** Whether a read can return this value of a contact field. */
export function isReadable(field: string, value: unknown): boolean {
    return validators[field](value) as boolean;
}

/**
 * Remove field values the response schema rejects, such as an empty EMAIL or
 * a PHOTO URL the schema does not accept. The server drops a whole collection
 * when any value in it is invalid, so one odd card would hide the address
 * book. An update puts back what is left out here; see `prepareVCardUpdate`.
 */
export function omitInvalidFields(contact: Contact): Contact {
    const fields = contact as unknown as Record<string, unknown>;
    for (const [name, valid] of Object.entries(validators)) {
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
