import {
    parseICalendar,
    RecurrenceLimitError,
    RecurrenceZones,
    zonedInstant,
} from "./ical.js";
import type { CalendarComponent, CalendarItem, QueryInput } from "./types.js";

export interface ICalendarFeed {
    name?: string;
    items: CalendarItem[];
    skipped: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const COMPONENT_NAMES: Record<string, CalendarComponent> = {
    VEVENT: "event",
    VTODO: "task",
};

/**
 * One event or task, delimited the same way as a lazy BEGIN/END match:
 * the first closing line of that component ends it, and a BEGIN with no
 * closer anywhere later is skipped so a following component can still match.
 */
function calendarComponents(
    unfolded: string,
): Array<{ name: string; block: string; section: string }> {
    const lines = unfolded.split(/\r?\n/);
    const found: Array<{ name: string; block: string; section: string }> = [];
    // Once a component name has no END later in the feed, further BEGIN lines
    // of that name cannot match either. Remembering that keeps this scan
    // linear: a global lazy regex retries from every BEGIN and is quadratic
    // on a feed of unclosed lines, which blocks the platform process.
    const exhausted = new Set<string>();
    for (let index = 0; index < lines.length; index += 1) {
        if (exhausted.size === 2) break;
        const name = /^BEGIN:(VEVENT|VTODO)$/.exec(
            lines[index].replace(/\r$/, ""),
        )?.[1];
        if (!name || exhausted.has(name)) continue;
        const closing = `END:${name}`;
        let end = index + 1;
        while (
            end < lines.length &&
            lines[end].replace(/\r$/, "") !== closing
        ) {
            end += 1;
        }
        if (end >= lines.length) {
            exhausted.add(name);
            continue;
        }
        found.push({
            name,
            section: lines.slice(index + 1, end).join("\r\n"),
            block: lines.slice(index, end + 1).join("\r\n"),
        });
        index = end;
    }
    return found;
}

function unfold(body: string): string {
    return body.replace(/\r?\n[ \t]/g, "");
}

function propertyValue(section: string, name: string): string | undefined {
    const match = section.match(
        new RegExp(`^${name}(?:;[^:\\r\\n]*)?:(.*)$`, "m"),
    );
    return match?.[1]?.replace(/\r$/, "");
}

function unescapeText(value: string): string {
    return value.replaceAll(/\\([nN,;\\])/g, (_match, character: string) =>
        character === "n" || character === "N" ? "\n" : character,
    );
}

const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/;

/**
 * Instant of an item date value. Date-only and floating values are read as
 * UTC. A floating local time is converted from `timeZone` when the item has
 * one; an unknown zone falls back to UTC so one bad TZID cannot fail the feed.
 */
function instant(
    value: string | undefined,
    zone?: { timeZone: string; zones: RecurrenceZones },
): number | undefined {
    if (!value) return undefined;
    const parsed = new Date(
        /^\d{4}-\d{2}-\d{2}$/.test(value)
            ? `${value}T00:00:00Z`
            : LOCAL_DATE_TIME.test(value)
              ? `${value}Z`
              : value,
    ).getTime();
    if (Number.isNaN(parsed)) return undefined;
    if (zone && LOCAL_DATE_TIME.test(value)) {
        const format = zone.zones.get(zone.timeZone);
        if (format) return zonedInstant(parsed, format);
    }
    return parsed;
}

/**
 * Latest instant at which a bounded rule can still start an occurrence, or
 * undefined for an unbounded rule. UNTIL is taken as given. For COUNT the
 * bound is the start advanced by (count - 1) intervals of the frequency:
 * BYDAY and BYMONTHDAY only add occurrences inside those periods, so the
 * real last occurrence never starts later than this.
 */
function lastOccurrenceBound(
    recurrence: NonNullable<CalendarItem["recurrence"]>,
    start: number,
    item: CalendarItem,
    zones: RecurrenceZones,
): number | undefined {
    const until = instant(recurrence.until);
    if (until !== undefined) return until;
    if (recurrence.count === undefined) return undefined;
    const periods =
        Math.max(recurrence.count - 1, 0) * (recurrence.interval ?? 1);
    const date = new Date(start);
    switch (recurrence.frequency) {
        case "daily":
        case "weekly": {
            const delta =
                periods * (recurrence.frequency === "daily" ? 1 : 7) * DAY_MS;
            const local = item.startTime ?? item.due;
            if (item.timeZone && local && LOCAL_DATE_TIME.test(local)) {
                const wall = Date.parse(`${local}Z`) + delta;
                const format = zones.get(item.timeZone);
                if (format && Number.isFinite(new Date(wall).getTime()))
                    return zonedInstant(wall, format);
            }
            return start + delta;
        }
        case "monthly":
            date.setUTCMonth(date.getUTCMonth() + periods);
            break;
        case "yearly":
            date.setUTCFullYear(date.getUTCFullYear() + periods);
            break;
    }
    // Calendar arithmetic on the UTC clock can land up to a day early for a
    // zoned start; keep the bound conservative rather than drop a live rule.
    return date.getTime() + DAY_MS;
}

/**
 * Whether an item overlaps the requested time range, following the CalDAV
 * time-range rules: an item matches when it starts before the range ends and
 * ends after the range starts (a zero-length item matches when it starts at
 * or after the range start). Recurring items are never expanded: they match
 * while the rule can still produce an occurrence inside the range: a bounded
 * rule (UNTIL or COUNT) stops matching once its last possible occurrence,
 * including the master duration, has ended. Items without any time match
 * only when no range is given. An all-day event with no end lasts one day
 * (RFC 5545 section 3.6.1).
 */
export function matchesRange(
    item: CalendarItem,
    query: QueryInput,
    addedEnds: (string | undefined)[] = [],
    zones = new RecurrenceZones(),
): boolean {
    const rangeStart = instant(query.startTime);
    const rangeEnd = instant(query.endTime);
    if (rangeStart === undefined && rangeEnd === undefined) return true;
    const zone = item.timeZone ? { timeZone: item.timeZone, zones } : undefined;
    const first = instant(item.startTime, zone);
    const last =
        instant(item.endTime ?? item.due, zone) ??
        (item.type === "event" && item.allDay && first !== undefined
            ? first + DAY_MS
            : undefined);
    const start = first ?? last;
    const end = last ?? first;
    // RDATE can precede DTSTART or outlive a bounded rule. The parser
    // normalizes zoned additions to UTC, so bare values are floating.
    const duration = Math.max(0, (end ?? 0) - (start ?? 0));
    for (const [index, date] of (item.recurrenceDates ?? []).entries()) {
        const added = instant(date);
        if (
            added === undefined ||
            (rangeEnd !== undefined && added >= rangeEnd)
        )
            continue;
        const addedEnd = instant(addedEnds[index]) ?? added + duration;
        if (
            rangeStart === undefined ||
            (addedEnd > added ? addedEnd > rangeStart : added >= rangeStart)
        )
            return true;
    }
    if (start === undefined || end === undefined) return false;
    if (rangeEnd !== undefined && start >= rangeEnd) return false;
    if (rangeStart === undefined) return true;
    if (item.recurrence) {
        const lastStart = lastOccurrenceBound(
            item.recurrence,
            start,
            item,
            zones,
        );
        if (lastStart === undefined) return true;
        return end > start
            ? lastStart + (end - start) > rangeStart
            : lastStart >= rangeStart;
    }
    return end > start ? end > rangeStart : end >= rangeStart;
}

/**
 * Parse every event and task in a published iCalendar file (an `.ics`
 * subscription) into the item model used by CalDAV queries. Components the
 * parser cannot represent are counted in `skipped` rather than failing the
 * whole feed, since subscriptions are read-only and often third-party.
 */
export function parseICalendarFeed(
    body: string,
    sourceUrl: string,
    query: QueryInput = {},
): ICalendarFeed {
    const unfolded = unfold(body);
    if (
        !/^BEGIN:VCALENDAR\r?$/m.test(unfolded) ||
        !/^END:VCALENDAR\r?$/m.test(unfolded)
    )
        throw new Error("not an iCalendar document");
    const calendarName = propertyValue(unfolded, "X-WR-CALNAME");
    const items: CalendarItem[] = [];
    const zones = new RecurrenceZones();
    let skipped = 0;
    for (const match of calendarComponents(unfolded)) {
        const component = COMPONENT_NAMES[match.name];
        if (query.type && query.type !== component) continue;
        const uid = propertyValue(match.section, "UID") ?? "";
        const recurrenceId = propertyValue(match.section, "RECURRENCE-ID");
        const fragment =
            encodeURIComponent(unescapeText(uid)) +
            (recurrenceId ? `/${encodeURIComponent(recurrenceId)}` : "");
        const addedEnds: (string | undefined)[] | undefined = query.startTime
            ? []
            : undefined;
        let item: CalendarItem;
        try {
            item = parseICalendar(
                `BEGIN:VCALENDAR\r\n${match.block}\r\nEND:VCALENDAR\r\n`,
                `${sourceUrl}#${fragment}`,
                undefined,
                zones,
                { addedEnds },
            );
        } catch (error) {
            if (error instanceof RecurrenceLimitError) throw error;
            skipped += 1;
            continue;
        }
        if (item.type === "event" && !item.startTime) {
            skipped += 1;
            continue;
        }
        item.updateSupported = false;
        if (matchesRange(item, query, addedEnds, zones)) items.push(item);
    }
    return {
        ...(calendarName ? { name: unescapeText(calendarName) } : {}),
        items,
        skipped,
    };
}
