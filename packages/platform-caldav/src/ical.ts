import { randomUUID } from "node:crypto";
import { timeZoneLines } from "./timezone.js";
import type {
    AttachmentInput,
    CalendarComponent,
    CalendarItem,
    CalendarObjectInput,
    CalendarOverride,
    PersonInput,
    RecurrenceInput,
    ReminderInput,
} from "./types.js";

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME_WITH_ZONE =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const LOCAL_DATE_TIME =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/;
const DURATION =
    /^-?P(?=\d|T\d)(?:\d+W|(?:\d+D)?(?:T(?:\d+H)?(?:\d+M)?(?:\d+S)?)?)$/;

function escapeText(value: string): string {
    return value
        .replaceAll("\\", "\\\\")
        .replaceAll("\r\n", "\\n")
        .replaceAll("\n", "\\n")
        .replaceAll("\r", "\\n")
        .replaceAll(";", "\\;")
        .replaceAll(",", "\\,");
}

function unescapeText(value: string): string {
    return value.replaceAll(/\\([nN,;\\])/g, (_match, character: string) =>
        character === "n" || character === "N" ? "\n" : character,
    );
}

function encodeParameter(value: string): string {
    const encoded = value
        .replaceAll("^", "^^")
        .replaceAll("\r\n", "^n")
        .replaceAll(/[\r\n]/g, "^n")
        .replaceAll('"', "^'");
    return /[,:;\s]/.test(encoded) ? `"${encoded}"` : encoded;
}

function decodeParameter(value: string): string {
    const unquoted =
        value.startsWith('"') && value.endsWith('"')
            ? value.slice(1, -1)
            : value;
    return unquoted.replaceAll(/\^(\^|'|n|N)/g, (_match, character: string) => {
        if (character === "^") return "^";
        if (character === "'") return '"';
        return "\n";
    });
}

function contentLineValue(value: string, field: string): string {
    if (/[\r\n]/.test(value)) throw new Error(`invalid ${field}`);
    return value;
}

function splitOutsideQuotes(value: string, separator: string): string[] {
    const parts: string[] = [];
    let start = 0;
    let quoted = false;
    for (let index = 0; index < value.length; index += 1) {
        if (value[index] === '"') quoted = !quoted;
        if (!quoted && value[index] === separator) {
            parts.push(value.slice(start, index));
            start = index + 1;
        }
    }
    parts.push(value.slice(start));
    return parts;
}

export function parseContentLine(line: string):
    | {
          name: string;
          params: Record<string, string>;
          value: string;
      }
    | undefined {
    let quoted = false;
    let colon = -1;
    for (let index = 0; index < line.length; index += 1) {
        if (line[index] === '"') quoted = !quoted;
        if (!quoted && line[index] === ":") {
            colon = index;
            break;
        }
    }
    if (colon < 1) return undefined;
    const [rawName, ...rawParams] = splitOutsideQuotes(
        line.slice(0, colon),
        ";",
    );
    const params: Record<string, string> = {};
    for (const rawParam of rawParams) {
        const equals = rawParam.indexOf("=");
        if (equals < 1) continue;
        params[rawParam.slice(0, equals).toUpperCase()] = decodeParameter(
            rawParam.slice(equals + 1),
        );
    }
    return {
        name: rawName.toUpperCase(),
        params,
        value: line.slice(colon + 1),
    };
}

function utcDateTime(value: string, field: string): string {
    if (!DATE_TIME_WITH_ZONE.test(value))
        throw new Error(`${field} must include a UTC offset`);
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) throw new Error(`invalid ${field}`);
    return parsed
        .toISOString()
        .replaceAll("-", "")
        .replaceAll(":", "")
        .replace(/\.\d{3}Z$/, "Z");
}

function dateValue(value: string, field: string): string {
    if (!DATE_ONLY.test(value)) throw new Error(`${field} must be YYYY-MM-DD`);
    const parsed = new Date(`${value}T00:00:00Z`);
    if (
        Number.isNaN(parsed.getTime()) ||
        parsed.toISOString().slice(0, 10) !== value
    )
        throw new Error(`invalid ${field}`);
    return value.replaceAll("-", "");
}

function localDateTime(value: string, field: string): string {
    if (!LOCAL_DATE_TIME.test(value))
        throw new Error(
            `${field} must be a local date-time when timeZone is used`,
        );
    return value
        .replaceAll("-", "")
        .replaceAll(":", "")
        .replace(/\.\d{1,3}$/, "");
}

function validTimeZone(value: string): string {
    try {
        new Intl.DateTimeFormat("en", { timeZone: value }).format();
        return value;
    } catch {
        throw new Error("invalid timeZone");
    }
}

function temporalLine(
    name: string,
    value: string,
    allDay: boolean,
    timeZone?: string,
): string {
    if (allDay)
        return `${name};VALUE=DATE:${dateValue(value, name.toLowerCase())}`;
    if (timeZone && (name === "DTSTART" || !DATE_TIME_WITH_ZONE.test(value)))
        return `${name};TZID=${validTimeZone(timeZone)}:${localDateTime(value, name.toLowerCase())}`;
    return `${name}:${utcDateTime(value, name.toLowerCase())}`;
}

/** Fold one iCalendar content line at 75 UTF-8 octets (74 after continuation). */
export function foldLine(line: string): string {
    const output: string[] = [];
    let current = "";
    let limit = 75;
    for (const character of line) {
        if (Buffer.byteLength(current + character, "utf8") > limit && current) {
            output.push(current);
            current = character;
            limit = 74;
        } else current += character;
    }
    output.push(current);
    return output.join("\r\n ");
}

/**
 * RFC 5545 requires UNTIL to use the same value type as DTSTART: a date for
 * an all-day object, and a UTC date-time otherwise. A date-time on an
 * all-day object is reduced to its UTC date.
 */
function recurrenceUntil(until: string, allDay: boolean): string {
    if (DATE_ONLY.test(until)) {
        if (!allDay)
            throw new Error("recurrence.until must include a UTC offset");
        return dateValue(until, "recurrence.until");
    }
    if (!allDay) return utcDateTime(until, "recurrence.until");
    if (!DATE_TIME_WITH_ZONE.test(until))
        throw new Error("recurrence.until must include a UTC offset");
    const parsed = new Date(until);
    if (Number.isNaN(parsed.getTime()))
        throw new Error("invalid recurrence.until");
    return dateValue(parsed.toISOString().slice(0, 10), "recurrence.until");
}

function recurrenceLine(value: RecurrenceInput, allDay: boolean): string {
    if (value.count && value.until)
        throw new Error("recurrence cannot contain both count and until");
    const parts = [`FREQ=${value.frequency.toUpperCase()}`];
    if (value.interval) parts.push(`INTERVAL=${value.interval}`);
    if (value.count) parts.push(`COUNT=${value.count}`);
    if (value.until)
        parts.push(`UNTIL=${recurrenceUntil(value.until, allDay)}`);
    if (value.byDay?.length)
        parts.push(`BYDAY=${value.byDay.join(",").toUpperCase()}`);
    if (value.byMonthDay?.length)
        parts.push(`BYMONTHDAY=${value.byMonthDay.join(",")}`);
    if (value.weekStart) parts.push(`WKST=${value.weekStart}`);
    return `RRULE:${parts.join(";")}`;
}

// Schema roles and the RFC 5545 ROLE tokens servers actually send.
// REQUIRED/OPTIONAL are what this platform used to write; keep reading them.
const ATTENDEE_ROLE_TOKENS: Record<string, NonNullable<PersonInput["role"]>> = {
    CHAIR: "chair",
    "REQ-PARTICIPANT": "required",
    REQUIRED: "required",
    "OPT-PARTICIPANT": "optional",
    OPTIONAL: "optional",
    "NON-PARTICIPANT": "non-participant",
};
const ATTENDEE_ROLE_PARAM: Record<NonNullable<PersonInput["role"]>, string> = {
    chair: "CHAIR",
    required: "REQ-PARTICIPANT",
    optional: "OPT-PARTICIPANT",
    "non-participant": "NON-PARTICIPANT",
};
const ATTENDEE_STATUSES = new Set<NonNullable<PersonInput["status"]>>([
    "needs-action",
    "accepted",
    "declined",
    "tentative",
    "delegated",
]);
const BYDAY_PART = /^(?:[+-]?[1-5])?(?:MO|TU|WE|TH|FR|SA|SU)$/;

function personLine(
    name: "ORGANIZER" | "ATTENDEE",
    person: PersonInput,
): string {
    const email = contentLineValue(person.email, `${name.toLowerCase()}.email`);
    const params: string[] = [];
    if (person.name) params.push(`CN=${encodeParameter(person.name)}`);
    if (name === "ATTENDEE") {
        const role = person.role ? ATTENDEE_ROLE_PARAM[person.role] : undefined;
        if (role) params.push(`ROLE=${role}`);
        if (person.status)
            params.push(`PARTSTAT=${person.status.toUpperCase()}`);
        if (person.rsvp !== undefined)
            params.push(`RSVP=${person.rsvp ? "TRUE" : "FALSE"}`);
    }
    return `${name}${params.length ? `;${params.join(";")}` : ""}:mailto:${email}`;
}

function alarmLines(reminder: ReminderInput): string[] {
    const action = (reminder.action ?? "display").toUpperCase();
    const relative = DURATION.test(reminder.trigger);
    const trigger = relative
        ? `TRIGGER:${reminder.trigger}`
        : `TRIGGER;VALUE=DATE-TIME:${utcDateTime(reminder.trigger, "reminder.trigger")}`;
    if (action === "EMAIL" && !reminder.recipients?.length)
        throw new Error("email reminder requires recipients");
    return [
        "BEGIN:VALARM",
        `ACTION:${action}`,
        trigger,
        `DESCRIPTION:${escapeText(reminder.description ?? "Reminder")}`,
        ...(action === "EMAIL"
            ? [
                  "SUMMARY:Reminder",
                  ...(reminder.recipients ?? []).map(
                      (email) =>
                          `ATTENDEE:mailto:${contentLineValue(email, "reminder.recipient")}`,
                  ),
              ]
            : []),
        "END:VALARM",
    ];
}

function attachmentLine(attachment: AttachmentInput): string {
    if ((attachment.url ? 1 : 0) + (attachment.data ? 1 : 0) !== 1)
        throw new Error("attachment requires exactly one of url or data");
    const params: string[] = [];
    if (attachment.mediaType)
        params.push(
            `FMTTYPE=${contentLineValue(attachment.mediaType, "attachment.mediaType")}`,
        );
    if (attachment.filename)
        params.push(`FILENAME=${encodeParameter(attachment.filename)}`);
    if (attachment.data) params.push("ENCODING=BASE64", "VALUE=BINARY");
    const value = contentLineValue(
        attachment.url ?? attachment.data ?? "",
        attachment.url ? "attachment.url" : "attachment.data",
    );
    return `ATTACH${params.length ? `;${params.join(";")}` : ""}:${value}`;
}

function compareTimes(
    start: string | undefined,
    end: string | undefined,
    allDay: boolean,
    timeZone?: string,
) {
    if (!start || !end) return;
    if (timeZone && !allDay && DATE_TIME_WITH_ZONE.test(end)) {
        // A derived or cross-zone endpoint is absolute even with a local start.
        localDateTime(start, "startTime");
        const format = zoneFormatter(timeZone);
        if (!format) throw new Error("invalid timeZone");
        // The wire format drops fractions from both timestamps.
        const wall = Math.floor(Date.parse(`${start}Z`) / 1000) * 1000;
        const endpoint = Math.floor(Date.parse(end) / 1000) * 1000;
        if (!Number.isFinite(wall)) throw new Error("invalid startTime");
        if (!(endpoint > zonedInstant(wall, format)))
            throw new Error("end/due must be after startTime");
        return;
    }
    const startValue = allDay
        ? dateValue(start, "startTime")
        : timeZone
          ? localDateTime(start, "startTime")
          : utcDateTime(start, "startTime");
    const endValue = allDay
        ? dateValue(end, "endTime")
        : timeZone
          ? localDateTime(end, "endTime")
          : utcDateTime(end, "endTime");
    if (endValue <= startValue)
        throw new Error("end/due must be after startTime");
}

function timeZoneRange(
    input: CalendarObjectInput,
    fallbackYear: number,
): [number, number] {
    const years = [
        input.startTime,
        input.type === "event" ? input.endTime : input.due,
        input.recurrence?.until,
    ]
        .filter((value) => value !== undefined)
        .map((value) => Number(value.slice(0, 4)))
        .filter(Number.isInteger);
    const first = years.length ? Math.min(...years) : fallbackYear;
    const last = years.length ? Math.max(...years) : fallbackYear;
    return [first - 1, Math.max(last + 1, first + 30)];
}

/**
 * Serialize an item as a single-component iCalendar resource. `created`
 * stamps `CREATED` with `now`; pass it only for a new resource, so an update
 * does not move the creation time.
 */
export function buildICalendar(
    input: CalendarObjectInput,
    now = new Date(),
    { created = false }: { created?: boolean } = {},
): { uid: string; body: string } {
    const uid = input.uid ?? `${randomUUID()}@sockethub`;
    if (/[\r\n%/\\]/.test(uid)) throw new Error("invalid uid");
    const allDay = input.allDay === true;
    if (allDay && input.timeZone)
        throw new Error("all-day objects cannot have timeZone");
    compareTimes(
        input.startTime,
        input.type === "event" ? input.endTime : input.due,
        allDay,
        input.timeZone,
    );
    const component = input.type === "event" ? "VEVENT" : "VTODO";
    const zoneRange = timeZoneRange(input, now.getUTCFullYear());
    const lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "CALSCALE:GREGORIAN",
        "PRODID:-//Sockethub//CalDAV Platform//EN",
        ...(input.timeZone
            ? timeZoneLines(
                  validTimeZone(input.timeZone),
                  zoneRange[0],
                  zoneRange[1],
              )
            : []),
        `BEGIN:${component}`,
        `UID:${escapeText(uid)}`,
        `DTSTAMP:${utcDateTime(now.toISOString(), "now")}`,
        ...(created
            ? [`CREATED:${utcDateTime(now.toISOString(), "now")}`]
            : []),
        `LAST-MODIFIED:${utcDateTime(now.toISOString(), "now")}`,
        `SUMMARY:${escapeText(input.name)}`,
    ];
    if (input.content) lines.push(`DESCRIPTION:${escapeText(input.content)}`);
    if (input.location) lines.push(`LOCATION:${escapeText(input.location)}`);
    if (input.url) lines.push(`URL:${contentLineValue(input.url, "url")}`);
    if (input.startTime)
        lines.push(
            temporalLine("DTSTART", input.startTime, allDay, input.timeZone),
        );
    if (input.type === "event" && input.endTime)
        lines.push(
            temporalLine("DTEND", input.endTime, allDay, input.timeZone),
        );
    if (input.type === "task" && input.due)
        lines.push(temporalLine("DUE", input.due, allDay, input.timeZone));
    if (input.status) lines.push(`STATUS:${input.status.toUpperCase()}`);
    if (input.type === "task" && input.completedTime)
        lines.push(
            `COMPLETED:${utcDateTime(input.completedTime, "completedTime")}`,
        );
    if (input.type === "task" && input.percentComplete !== undefined)
        lines.push(`PERCENT-COMPLETE:${input.percentComplete}`);
    if (input.sequence !== undefined) lines.push(`SEQUENCE:${input.sequence}`);
    if (input.recurrence) lines.push(recurrenceLine(input.recurrence, allDay));
    if (input.organizer) lines.push(personLine("ORGANIZER", input.organizer));
    for (const attendee of input.attendees ?? [])
        lines.push(personLine("ATTENDEE", attendee));
    for (const attachment of input.attachments ?? [])
        lines.push(attachmentLine(attachment));
    for (const reminder of input.reminders ?? [])
        lines.push(...alarmLines(reminder));
    lines.push(`END:${component}`, "END:VCALENDAR");
    return { uid, body: `${lines.map(foldLine).join("\r\n")}\r\n` };
}

function parseDate(value: string): string {
    if (/^\d{8}$/.test(value))
        return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`;
    if (/^\d{8}T\d{6}Z$/.test(value))
        return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(9, 11)}:${value.slice(11, 13)}:${value.slice(13, 15)}Z`;
    if (/^\d{8}T\d{6}$/.test(value))
        return `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(9, 11)}:${value.slice(11, 13)}:${value.slice(13, 15)}`;
    return value;
}

/** An RFC 5545 UTC date-time as ISO 8601, or undefined for any other form. */
function utcTimestamp(value: string | undefined): string | undefined {
    if (!value || !/^\d{8}T\d{6}Z$/.test(value)) return undefined;
    const iso = parseDate(value);
    // Date rolls impossible values over (Feb 30 -> Mar 2), so a round trip
    // that changes the text means the date or time does not exist.
    const parsed = new Date(iso);
    return !Number.isNaN(parsed.getTime()) &&
        parsed.toISOString().replace(".000Z", "Z") === iso
        ? iso
        : undefined;
}

const STATUSES = {
    event: ["tentative", "confirmed", "cancelled"],
    task: ["needs-action", "in-process", "completed", "cancelled"],
};
const RECURRENCE_FREQUENCIES = new Set([
    "daily",
    "weekly",
    "monthly",
    "yearly",
]);
// Conservative enough that a kept address still passes AJV `format: email`.
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isEmail(value: string): boolean {
    return value.length <= 1024 && EMAIL.test(value);
}

function isUri(value: string): boolean {
    if (value.length > 4096) return false;
    try {
        return Boolean(new URL(value));
    } catch {
        return false;
    }
}

function readablePerson(person: PersonInput): PersonInput | undefined {
    if (!isEmail(person.email)) return undefined;
    if (person.name && person.name.length > 1024) {
        const { name: _name, ...rest } = person;
        return rest;
    }
    return person;
}

function readableRecurrence(
    rule: RecurrenceInput,
): RecurrenceInput | undefined {
    if (!RECURRENCE_FREQUENCIES.has(rule.frequency)) return undefined;
    if (
        rule.interval !== undefined &&
        (!Number.isInteger(rule.interval) ||
            rule.interval < 1 ||
            rule.interval > 999)
    )
        return undefined;
    if (
        rule.count !== undefined &&
        (!Number.isInteger(rule.count) || rule.count < 1 || rule.count > 99999)
    )
        return undefined;
    if (rule.count !== undefined && rule.until !== undefined) return undefined;
    const byMonthDay = rule.byMonthDay?.filter(
        (day) => Number.isInteger(day) && day !== 0 && day >= -31 && day <= 31,
    );
    if (rule.byMonthDay && byMonthDay?.length !== rule.byMonthDay.length)
        return undefined;
    return rule;
}

/**
 * Separate VALARM blocks from the component's own content lines in one
 * forward pass. A lazy BEGIN/END regex retries from every unclosed BEGIN and
 * is quadratic on hostile input, which would stall the shared CalDAV process.
 * An alarm that never closes is not an alarm; its lines stay with the
 * component, as the regex left them.
 */
function splitAlarms(section: string): {
    alarmBlocks: string[];
    componentLines: string[];
} {
    const alarmBlocks: string[] = [];
    const componentLines: string[] = [];
    let alarm: string[] | undefined;
    for (const line of section.split(/\r?\n/)) {
        if (alarm) {
            if (line === "END:VALARM") {
                alarmBlocks.push(alarm.join("\n"));
                alarm = undefined;
            } else alarm.push(line);
        } else if (line === "BEGIN:VALARM") alarm = [];
        else componentLines.push(line);
    }
    if (alarm) componentLines.push("BEGIN:VALARM", ...alarm);
    return { alarmBlocks, componentLines };
}

function parseSection(component: CalendarComponent, section: string) {
    const { alarmBlocks, componentLines } = splitAlarms(section);
    const values = new Map<
        string,
        { params: Record<string, string>; value: string }[]
    >();
    for (const line of componentLines) {
        const parsed = parseContentLine(line);
        if (!parsed) continue;
        const list = values.get(parsed.name) ?? [];
        list.push({ params: parsed.params, value: parsed.value });
        values.set(parsed.name, list);
    }
    const first = (name: string) => values.get(name)?.[0];
    return { component, values, first, alarmBlocks };
}

type Section = ReturnType<typeof parseSection>;

function recurrenceDate(value: string, kind?: string): string | undefined {
    if (!/^\d{8}(?:T\d{6}Z?)?$/.test(value)) return undefined;
    const dateOnly = value.length === 8;
    const expected = dateOnly ? /^DATE$/i : /^DATE-TIME$/i;
    if (kind && !expected.test(kind)) return undefined;
    // Validate wall-clock fields without converting them to the host zone.
    const utc = dateOnly ? `${value}T000000Z` : value.replace(/Z?$/, "Z");
    return utcTimestamp(utc) ? parseDate(value) : undefined;
}

export class RecurrenceLimitError extends Error {}

/** Shared by the components of one feed or CalDAV read, never across clients. */
export class RecurrenceZones {
    private remaining = 4096;
    private formats = new Map<string, Intl.DateTimeFormat | undefined>();

    get(timeZone: string) {
        if (this.remaining-- <= 0)
            throw new RecurrenceLimitError("recurrence limit exceeded");
        if (this.formats.has(timeZone)) return this.formats.get(timeZone);
        if (this.formats.size >= 64)
            throw new RecurrenceLimitError("recurrence limit exceeded");
        // Cache invalid zones too so repeated bad TZIDs are cheap.
        const format = zoneFormatter(timeZone);
        this.formats.set(timeZone, format);
        return format;
    }
}

function zoneFormatter(timeZone: string) {
    try {
        return new Intl.DateTimeFormat("en-US", {
            timeZone,
            era: "short",
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit",
            hourCycle: "h23",
        });
    } catch {
        return undefined;
    }
}

function zoneOffset(format: Intl.DateTimeFormat, instant: number): number {
    const parts = format.formatToParts(new Date(instant));
    const field = (type: string) =>
        Number(parts.find((part) => part.type === type)?.value);
    const wall = new Date(0);
    const bc = parts.some((part) => part.type === "era" && part.value === "BC");
    wall.setUTCFullYear(
        bc ? 1 - field("year") : field("year"),
        field("month") - 1,
        field("day"),
    );
    wall.setUTCHours(field("hour"), field("minute"), field("second"));
    return wall.getTime() - instant;
}

/** A local wall time in an IANA zone as a UTC timestamp. */
export function zonedInstant(
    wall: number,
    format: Intl.DateTimeFormat,
): number {
    // RFC 5545 section 3.3.5 picks the earlier occurrence in a fold and
    // the pre-transition offset in a gap. Try the prior day's offset first.
    const before = zoneOffset(format, wall - 86_400_000);
    const current = zoneOffset(format, wall - before);
    // If neither candidate maps back to the wall time, it falls in a gap.
    const offset =
        current === before || zoneOffset(format, wall - current) === current
            ? current
            : before;
    return wall - offset;
}

/**
 * Normalize zoned values to UTC unless a detached component supplies its
 * own timeZone for local display. Keep floating, UTC and date-only values.
 */
function zonedDate(
    { params, value }: { params: Record<string, string>; value: string },
    zones: RecurrenceZones,
    referenceZone?: string,
): string | undefined {
    const date = recurrenceDate(value, params.VALUE);
    const zone = params.TZID;
    if (!date || !zone || !LOCAL_DATE_TIME.test(date)) return date;
    const format = zones.get(zone);
    if (!format) return undefined;
    if (zone === referenceZone) return date;
    const converted = new Date(zonedInstant(Date.parse(`${date}Z`), format));
    if (converted.getUTCFullYear() < 0 || converted.getUTCFullYear() > 9999)
        return undefined;
    return converted.toISOString().replace(".000Z", "Z");
}

function dateList(
    { values, first }: Section,
    name: string,
    zones: RecurrenceZones,
    addedEnds?: (string | null)[],
): string[] {
    const duration =
        addedEnds && !first("DTEND") && !first("DUE")
            ? parseDuration(first("DURATION")?.value)
            : undefined;
    const dates: string[] = [];
    for (const { params, value } of values.get(name) ?? []) {
        for (const part of value.split(",")) {
            const date = zonedDate({ params, value: part }, zones);
            if (!date) continue;
            // Keep the original wall time and TZID until nominal days have
            // been applied. The public date list contains UTC instants.
            if (addedEnds && duration?.days)
                addedEnds.push(
                    durationEnd(
                        parseDate(part),
                        duration,
                        params.TZID,
                        zones,
                    ) ?? null,
                );
            dates.push(date);
        }
    }
    return dates;
}

function parseDuration(duration?: string) {
    if (!duration) return undefined;
    const parts =
        /^\+?P(?=\d|T\d)(?:(\d+)W|(?:(\d+)D)?(?:T(?=\d)(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/i.exec(
            duration,
        );
    if (!parts) return undefined;
    const [
        ,
        weeks = "0",
        days = "0",
        hours = "0",
        minutes = "0",
        seconds = "0",
    ] = parts;
    return {
        days: Number(weeks) * 7 + Number(days),
        timed: /T/i.test(duration),
        elapsed:
            ((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds)) *
            1000,
    };
}

/** Add nominal weeks/days on the local calendar, then exact elapsed time. */
function durationEnd(
    start: string,
    duration: NonNullable<ReturnType<typeof parseDuration>>,
    zone: string | undefined,
    zones: RecurrenceZones,
): string | undefined {
    const dateOnly = DATE_ONLY.test(start);
    if (dateOnly && duration.timed) return undefined;
    const local = LOCAL_DATE_TIME.test(start);
    if (!local && !dateOnly && !DATE_TIME_WITH_ZONE.test(start))
        return undefined;
    const wall =
        Date.parse(local ? `${start}Z` : start) + duration.days * 86_400_000;
    if (!Number.isFinite(new Date(wall).getTime())) return undefined;
    const format = local && zone ? zones.get(zone) : undefined;
    if (local && zone && !format) return undefined;
    const base = format ? zonedInstant(wall, format) : wall;
    const end = new Date(base + duration.elapsed);
    if (!(end.getUTCFullYear() >= 0 && end.getUTCFullYear() <= 9999))
        return undefined;
    const iso = end.toISOString();
    if (dateOnly) return iso.slice(0, 10);
    return iso.slice(0, 19) + (local && !zone ? "" : "Z");
}

function componentFields(
    { component, first }: Section,
    zones: RecurrenceZones,
    detached = false,
) {
    const item: Omit<CalendarOverride, "recurrenceId"> = {};
    const start = first("DTSTART");
    const endpoint = first(component === "event" ? "DTEND" : "DUE");
    const temporal = start ?? (component === "task" ? endpoint : undefined);
    if (first("DESCRIPTION"))
        item.content = unescapeText(first("DESCRIPTION")?.value ?? "");
    if (first("LOCATION"))
        item.location = unescapeText(first("LOCATION")?.value ?? "");
    const zone = temporal?.params.TZID;
    const startTime =
        start &&
        (detached ? zonedDate(start, zones, zone) : parseDate(start.value));
    if (startTime) item.startTime = startTime;
    const duration = parseDuration(first("DURATION")?.value);
    let finish: string | undefined;
    if (endpoint) {
        // Only one zone fits on the item. Preserve a different endpoint as UTC.
        const otherZone = endpoint.params.TZID && endpoint.params.TZID !== zone;
        finish =
            detached || otherZone
                ? zonedDate(endpoint, zones, zone)
                : parseDate(endpoint.value);
    } else if (startTime && duration) {
        finish = durationEnd(startTime, duration, zone, zones);
    }
    if (finish) item[component === "event" ? "endTime" : "due"] = finish;
    if (temporal && (temporal === start ? startTime : finish)) {
        if (temporal.params.VALUE?.toUpperCase() === "DATE") item.allDay = true;
        if (temporal.params.TZID) item.timeZone = temporal.params.TZID;
    }
    const status = first("STATUS")?.value.toLowerCase();
    // Keep only values valid for this component so a fetched item still passes update validation.
    if (status && STATUSES[component].includes(status))
        item.status = status as CalendarItem["status"];
    return item;
}

function addExceptions(
    item: CalendarItem,
    master: Section,
    sections: Section[],
    zones: RecurrenceZones,
) {
    // Recurrence keys have no per-value timeZone. Reserve bare times for
    // floating values even when a TZID matches the series.
    const exceptions = dateList(master, "EXDATE", zones);
    const addedEnds: (string | null)[] = [];
    const recurrenceDates = dateList(master, "RDATE", zones, addedEnds);
    if (addedEnds.length) item.recurrenceDateEnds = addedEnds;
    if (exceptions.length) item.exceptions = exceptions;
    if (recurrenceDates.length) item.recurrenceDates = recurrenceDates;
    const uid = master.first("UID")?.value;
    for (const section of sections) {
        if (section.component !== item.type) continue;
        const { first } = section;
        const original = first("RECURRENCE-ID");
        if (!original || first("UID")?.value !== uid) continue;
        const recurrenceId = zonedDate(original, zones);
        if (!recurrenceId) continue;
        const override: CalendarOverride = {
            recurrenceId,
            ...componentFields(section, zones, true),
        };
        if (original.params.RANGE?.toUpperCase() === "THISANDFUTURE")
            override.range = "thisandfuture";
        const summary = first("SUMMARY")?.value;
        if (summary) override.name = unescapeText(summary);
        item.overrides ??= [];
        item.overrides.push(override);
    }
}

/** Parse the interoperable item fields returned by CalDAV multiget/query responses. */
export function parseICalendar(
    body: string,
    id: string,
    etag?: string,
    zones = new RecurrenceZones(),
    source: "resource" | "feed" = "resource",
): CalendarItem {
    const unfolded = body.replace(/\r?\n[ \t]/g, "");
    // Collect disjoint sections, each delimited by its own END line,
    // with one forward pass. A lazy BEGIN/END regex retries from every
    // unclosed BEGIN and is quadratic on hostile input; choosing the type by
    // searching the whole body also let an unclosed BEGIN:VTODO inside an
    // event reclassify it.
    const lines = unfolded.split(/\r?\n/);
    let begin = -1;
    let hasMethod = false;
    const sections: Section[] = [];
    let componentName: "VEVENT" | "VTODO" = "VEVENT";
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        if (begin === -1) {
            if (/^METHOD[;:]/i.test(line)) hasMethod = true;
            if (line === "BEGIN:VEVENT" || line === "BEGIN:VTODO") {
                begin = index;
                componentName = line === "BEGIN:VTODO" ? "VTODO" : "VEVENT";
            }
        } else if (line === `END:${componentName}`) {
            sections.push(
                parseSection(
                    componentName === "VTODO" ? "task" : "event",
                    lines.slice(begin + 1, index).join("\n"),
                ),
            );
            begin = -1;
        }
    }
    // Published feeds also parse detached components on their own.
    const master =
        sections.find(({ values }) => !values.has("RECURRENCE-ID")) ??
        sections[0];
    if (!master) throw new Error("invalid calendar data");
    const { component, values, first, alarmBlocks } = master;
    const uid = first("UID")?.value;
    if (!uid) throw new Error("calendar item is missing UID");
    // SUMMARY is optional in RFC 5545. Dropping the resource, or failing the
    // whole query or sync, hides every other item in the calendar. Use the
    // UID so a nameless event or task still round-trips.
    const detachedOnly = source === "resource" && first("RECURRENCE-ID");
    const summary = first("SUMMARY")?.value || uid;
    const item: CalendarItem = {
        id,
        etag,
        type: component,
        uid: unescapeText(uid),
        name: unescapeText(summary),
        updateSupported: isUpdateSupported(body),
    };
    const created = utcTimestamp(first("CREATED")?.value);
    // DTSTAMP is the last revision time only when the resource carries no
    // METHOD; in a scheduling message it is when the message was sent.
    const lastModified =
        utcTimestamp(first("LAST-MODIFIED")?.value) ??
        (hasMethod ? undefined : utcTimestamp(first("DTSTAMP")?.value));
    if (created) item.created = created;
    if (lastModified) item.lastModified = lastModified;
    Object.assign(item, componentFields(master, zones));
    if (first("URL")?.value) item.url = first("URL")?.value;
    addExceptions(item, master, source === "feed" ? [] : sections, zones);
    if (detachedOnly && component === "event" && !item.startTime) {
        item.startTime = zonedDate(detachedOnly, zones);
        if (item.startTime && DATE_ONLY.test(item.startTime))
            item.allDay = true;
    }
    if (component === "task" && first("COMPLETED")) {
        // RFC 5545 COMPLETED is a UTC date-time. Other forms would fail the
        // response schema and drop the whole query or sync collection.
        const completedTime = parseDate(first("COMPLETED")?.value ?? "");
        if (DATE_TIME_WITH_ZONE.test(completedTime)) {
            item.completedTime = completedTime;
            item.status = "completed";
        }
    }
    const percentComplete = Number(first("PERCENT-COMPLETE")?.value);
    if (
        component === "task" &&
        Number.isInteger(percentComplete) &&
        percentComplete >= 0 &&
        percentComplete <= 100
    )
        item.percentComplete = percentComplete;
    const sequence = Number(first("SEQUENCE")?.value);
    if (Number.isInteger(sequence) && sequence >= 0 && sequence <= 2147483647)
        item.sequence = sequence;
    const rule = first("RRULE")?.value;
    if (rule) {
        const parts = Object.fromEntries(
            rule.split(";").map((part) => {
                const [key, value] = part.split("=", 2);
                return [key.toUpperCase(), value];
            }),
        );
        if (parts.FREQ) {
            const byDay = parts.BYDAY?.split(",")
                .map((day) => day.toUpperCase())
                .filter((day) => BYDAY_PART.test(day));
            const until = parts.UNTIL ? parseDate(parts.UNTIL) : undefined;
            // Keep only values the item schema accepts. A date-only UNTIL is
            // required for all-day events; anything else would fail response
            // validation and drop the whole collection.
            const validUntil =
                until &&
                (DATE_ONLY.test(until) || DATE_TIME_WITH_ZONE.test(until))
                    ? until
                    : undefined;
            const recurrence = readableRecurrence({
                frequency:
                    parts.FREQ.toLowerCase() as RecurrenceInput["frequency"],
                ...(parts.INTERVAL ? { interval: Number(parts.INTERVAL) } : {}),
                ...(parts.COUNT ? { count: Number(parts.COUNT) } : {}),
                ...(validUntil ? { until: validUntil } : {}),
                ...(parts.WKST && /^(?:MO|TU|WE|TH|FR|SA|SU)$/i.test(parts.WKST)
                    ? {
                          weekStart:
                              parts.WKST.toUpperCase() as RecurrenceInput["weekStart"],
                      }
                    : {}),
                ...(byDay?.length ? { byDay } : {}),
                ...(parts.BYMONTHDAY
                    ? { byMonthDay: parts.BYMONTHDAY.split(",").map(Number) }
                    : {}),
            });
            if (recurrence) item.recurrence = recurrence;
        }
    }
    const parsePerson = ({
        params,
        value,
    }: {
        params: Record<string, string>;
        value: string;
    }): PersonInput => {
        const role = ATTENDEE_ROLE_TOKENS[params.ROLE?.toUpperCase() ?? ""];
        const status = params.PARTSTAT?.toLowerCase() as
            | PersonInput["status"]
            | undefined;
        return {
            email: value.replace(/^mailto:/i, ""),
            ...(params.CN ? { name: params.CN } : {}),
            ...(role ? { role } : {}),
            ...(status && ATTENDEE_STATUSES.has(status) ? { status } : {}),
            ...(params.RSVP ? { rsvp: params.RSVP === "TRUE" } : {}),
        };
    };
    if (first("ORGANIZER")) {
        const organizer = readablePerson(
            parsePerson(
                first("ORGANIZER") as {
                    params: Record<string, string>;
                    value: string;
                },
            ),
        );
        if (organizer) item.organizer = organizer;
    }
    if (values.get("ATTENDEE")?.length) {
        const attendees = values
            .get("ATTENDEE")
            ?.map(parsePerson)
            .map(readablePerson)
            .filter((person) => person !== undefined)
            .slice(0, 1000);
        if (attendees?.length) item.attendees = attendees;
    }
    if (values.get("ATTACH")?.length) {
        const attachments = values
            .get("ATTACH")
            ?.map(({ params, value }) => {
                const binary = params.VALUE === "BINARY";
                const mediaType = params.FMTTYPE;
                const filename = params.FILENAME;
                return {
                    ...(binary ? { data: value } : { url: value }),
                    ...(mediaType && mediaType.length <= 255
                        ? { mediaType }
                        : {}),
                    ...(filename && filename.length <= 1024
                        ? { filename }
                        : {}),
                };
            })
            .filter((attachment) =>
                attachment.data
                    ? attachment.data.length <= 1048576
                    : typeof attachment.url === "string" &&
                      isUri(attachment.url),
            )
            .slice(0, 100);
        if (attachments?.length) item.attachments = attachments;
    }
    if (alarmBlocks.length) {
        const reminders = alarmBlocks.map((block) => {
            const entries = block
                .split(/\r?\n/)
                .map(parseContentLine)
                .filter((entry) => entry !== undefined);
            const value = (name: string) =>
                entries.find((entry) => entry.name === name)?.value;
            const action = value("ACTION")?.toLowerCase();
            const trigger = value("TRIGGER");
            if (!trigger) return undefined;
            const recipients = entries
                .filter((entry) => entry.name === "ATTENDEE")
                .map((entry) => entry.value.replace(/^mailto:/i, ""))
                .filter(isEmail);
            const parsedTrigger = DURATION.test(trigger)
                ? trigger
                : parseDate(trigger);
            if (parsedTrigger.length < 2 || parsedTrigger.length > 64)
                return undefined;
            if (action === "email" && !recipients.length) return undefined;
            return {
                trigger: parsedTrigger,
                ...(action === "email"
                    ? { action: "email" as const }
                    : { action: "display" as const }),
                ...(value("DESCRIPTION") &&
                unescapeText(value("DESCRIPTION") ?? "").length <= 4096
                    ? { description: unescapeText(value("DESCRIPTION") ?? "") }
                    : {}),
                ...(recipients.length ? { recipients } : {}),
            };
        });
        const present = reminders
            .filter((entry) => entry !== undefined)
            .slice(0, 100);
        if (present.length) item.reminders = present;
    }
    if (item.url && !isUri(item.url)) delete item.url;
    return item;
}

/** Whether rewriting this resource can preserve all recurrence semantics. */
export function isUpdateSupported(body: string): boolean {
    const unfolded = body.replace(/\r?\n[ \t]/g, "");
    // Count closed components with one forward scan rather than a lazy
    // BEGIN/END regex, which is quadratic on unclosed BEGIN lines.
    let components = 0;
    let open: string | undefined;
    let supported = true;
    for (const line of unfolded.split(/\r?\n/)) {
        if (open) {
            if (line === `END:${open}`) {
                components += 1;
                open = undefined;
            } else if (/^(?:RECURRENCE-ID|EXDATE|RDATE)(?:;|:)/i.test(line))
                supported = false;
        } else if (line === "BEGIN:VEVENT" || line === "BEGIN:VTODO")
            open = line.slice("BEGIN:".length);
    }
    return components === 1 && supported;
}

/** Keep unmodelled RRULE parts intact when updating other item fields. */
export function isRecurrenceUpdateSupported(
    stored: string,
    replacement: string,
): boolean {
    const rules = (body: string): string[] => {
        const result: string[] = [];
        let component: string | undefined;
        for (const line of body.replace(/\r?\n[ \t]/g, "").split(/\r?\n/)) {
            if (line === "BEGIN:VEVENT" || line === "BEGIN:VTODO")
                component = line.slice("BEGIN:".length);
            else if (component && line === `END:${component}`)
                component = undefined;
            else if (component && /^RRULE(?:;|:)/i.test(line))
                result.push(line.slice(line.indexOf(":") + 1));
        }
        return result;
    };
    const original = rules(stored);
    const modelled = new Set([
        "FREQ",
        "INTERVAL",
        "COUNT",
        "UNTIL",
        "BYDAY",
        "BYMONTHDAY",
        "WKST",
    ]);
    if (
        original.every((rule) =>
            rule.split(";").every((part) => {
                const key = part.split("=", 1)[0].toUpperCase();
                return (
                    modelled.has(key) &&
                    (key !== "WKST" ||
                        /^WKST=(?:MO|TU|WE|TH|FR|SA|SU)$/i.test(part))
                );
            }),
        )
    )
        return true;
    return JSON.stringify(original) === JSON.stringify(rules(replacement));
}
