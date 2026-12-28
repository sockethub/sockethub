import { responseItemProperties } from "./schema.js";
import type { CalendarItem } from "./types.js";

import validators from "./validators.js";

function fieldValidators(type: keyof typeof responseItemProperties) {
    return new Map(
        Object.keys(responseItemProperties[type]).map((name) => [
            name,
            validators[`${type}_${name}`],
        ]),
    );
}
const FIELDS = {
    event: fieldValidators("event"),
    task: fieldValidators("task"),
};
// One bad entry in these lists does not make the others wrong.
const LISTS = new Set(["attendees", "reminders", "attachments"]);

/**
 * Remove field values the response schema rejects, such as an attendee whose
 * address is not an email or `FREQ=HOURLY`. The server drops a whole
 * collection when any value in it is invalid, so one odd resource would hide
 * the calendar. An update compares against the same parsed item, so a
 * property left out here stays in the stored resource.
 */
export function omitInvalidFields(item: CalendarItem): CalendarItem {
    const fields = item as unknown as Record<string, unknown>;
    for (const [name, valid] of FIELDS[item.type]) {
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
    return item;
}
