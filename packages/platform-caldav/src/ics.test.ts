import { describe, expect, it } from "bun:test";
import { matchesRange, parseICalendarFeed } from "./ics.js";
import type { CalendarItem } from "./types.js";

const feed = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Example//Holidays//EN",
    "X-WR-CALNAME:Public Holidays\\, 2026",
    "BEGIN:VEVENT",
    "UID:new-year@example",
    "DTSTAMP:20251201T000000Z",
    "DTSTART;VALUE=DATE:20260101",
    "DTEND;VALUE=DATE:20260102",
    "SUMMARY:New Year's Day",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:standup@example",
    "DTSTAMP:20251201T000000Z",
    "DTSTART:20260105T090000Z",
    "DTEND:20260105T091500Z",
    "RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20260330T090000Z",
    "SUMMARY:Standup",
    "BEGIN:VALARM",
    "ACTION:DISPLAY",
    "TRIGGER:-PT5M",
    "END:VALARM",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:standup@example",
    "RECURRENCE-ID:20260112T090000Z",
    "DTSTAMP:20251201T000000Z",
    "DTSTART:20260112T100000Z",
    "DTEND:20260112T101500Z",
    "SUMMARY:Standup (moved)",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "UID:no-summary@example",
    "DTSTART:20260201T100000Z",
    "END:VEVENT",
    "BEGIN:VTODO",
    "UID:task@example",
    "DUE:20260301T120000Z",
    "SUMMARY:File taxes",
    "STATUS:NEEDS-ACTION",
    "END:VTODO",
    "END:VCALENDAR",
    "",
].join("\r\n");
const source = "https://example.test/holidays.ics";

describe("iCalendar feed parsing", () => {
    it("lists every event and task, naming the calendar", () => {
        const result = parseICalendarFeed(feed, source);
        expect(result.name).toBe("Public Holidays, 2026");
        expect(result.skipped).toBe(0);
        expect(result.items.map((item) => item.id)).toEqual([
            `${source}#new-year%40example`,
            `${source}#standup%40example`,
            `${source}#standup%40example/20260112T090000Z`,
            `${source}#no-summary%40example`,
            `${source}#task%40example`,
        ]);
        expect(result.items[3]).toMatchObject({
            type: "event",
            uid: "no-summary@example",
            name: "no-summary@example",
            startTime: "2026-02-01T10:00:00Z",
        });
        expect(result.items[0]).toMatchObject({
            type: "event",
            name: "New Year's Day",
            startTime: "2026-01-01",
            endTime: "2026-01-02",
            allDay: true,
            updateSupported: false,
        });
        expect(result.items[1]).toMatchObject({
            recurrence: { frequency: "weekly", byDay: ["MO"], until: "2026-03-30T09:00:00Z" },
            reminders: [{ trigger: "-PT5M", action: "display" }],
        });
        expect(result.items[2].overrides).toBeUndefined();
        expect(result.items[4]).toMatchObject({ type: "task", due: "2026-03-01T12:00:00Z", status: "needs-action" });
        for (const item of result.items) expect(item.etag).toBeUndefined();
    });

    it("matches the tail of added dates with a duration or different endpoint zone", () => {
        for (const fields of [
            "DTSTART:20260803T090000Z\nDURATION:PT1H",
            "DTSTART;TZID=America/New_York:20260803T090000\nDTEND;TZID=America/Chicago:20260803T090000",
        ]) {
            const body = [
                "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:trip", "SUMMARY:Trip",
                fields, "RDATE:20260810T090000Z", "END:VEVENT", "END:VCALENDAR",
            ].join("\n");
            const itemsAt = (startTime: string) =>
                parseICalendarFeed(body, source, { startTime }).items;
            expect(itemsAt("2026-08-10T09:30:00Z")).toHaveLength(1);
            expect(itemsAt("2026-08-10T10:00:00Z")).toHaveLength(0);
        }
    });

    it("applies nominal days to each added date across both clock changes", () => {
        for (const [date, end] of [["20260328", "2026-03-29T07:00:00Z"], ["20261024", "2026-10-25T08:00:00Z"]]) {
            const body = [
                "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:day", "SUMMARY:Day",
                "DTSTART;TZID=Europe/Paris:20260101T090000", "DURATION:P1D",
                `RDATE;TZID=Europe/Paris:${date}T090000`, "END:VEVENT", "END:VCALENDAR",
            ].join("\n");
            const before = new Date(Date.parse(end) - 1000).toISOString();
            expect(parseICalendarFeed(body, source, { startTime: before }).items).toHaveLength(1);
            expect(parseICalendarFeed(body, source, { startTime: end }).items).toHaveLength(0);
        }
    });

    it("uses UTC calendar days for UTC additions to a zoned series", () => {
        const body = [
            "BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:day", "SUMMARY:Day",
            "DTSTART;TZID=Europe/Paris:20260328T090000", "DURATION:P1D",
            "RDATE:20260401T080000Z", "END:VEVENT", "END:VCALENDAR",
        ].join("\n");
        const itemsAt = (startTime: string) => parseICalendarFeed(body, source, { startTime }).items;
        expect(itemsAt("2026-04-02T07:30:00Z")).toHaveLength(1);
        expect(itemsAt("2026-04-02T08:00:00Z")).toHaveLength(0);
    });

    it("inherits the full duration when the master starts in a repeated hour", () => {
        const body = [
            "BEGIN:VCALENDAR",
            "BEGIN:VEVENT",
            "UID:fold",
            "SUMMARY:Night shift",
            "DTSTART;TZID=Europe/Paris:20261025T023000",
            "DTEND;TZID=Europe/Paris:20261025T033000",
            "RDATE:20261026T003000Z",
            "END:VEVENT",
            "END:VCALENDAR",
        ].join("\r\n");
        const itemsAt = (startTime: string) =>
            parseICalendarFeed(body, source, { startTime }).items;
        expect(itemsAt("2026-10-26T02:00:00Z")).toHaveLength(1);
        expect(itemsAt("2026-10-26T02:30:00Z")).toHaveLength(0);
    });

    it("includes added dates outside the master and rule with the master duration", () => {
        const body = feed.replace("SUMMARY:Standup", "SUMMARY:Standup\nRDATE;TZID=Europe/Paris:20260803T090000");
        const window = { startTime: "2026-08-03T07:14:59Z", endTime: "2026-08-03T08:00:00Z" };
        for (const input of [body, body.replace(/^RRULE:.*$/m, "")]) {
            expect(parseICalendarFeed(input, source, window).items).toHaveLength(1);
            expect(parseICalendarFeed(input, source, { ...window, startTime: "2026-08-03T07:15:00Z" }).items).toHaveLength(0);
        }
    });

    it("shares the zone limit with range filtering of due-only tasks", () => {
        const tasks = Array.from({ length: 65 }, (_, i) =>
            `BEGIN:VTODO\nUID:${i}\nSUMMARY:Task\nDUE;TZID=Unknown/Zone${i}:20260803T090000\nEND:VTODO`,
        );
        const body = ["BEGIN:VCALENDAR", ...tasks, "END:VCALENDAR"].join("\n");
        expect(parseICalendarFeed(body, source).items).toHaveLength(65);
        expect(() => parseICalendarFeed(body, source, { startTime: "2026-08-01T00:00:00Z" })).toThrow("recurrence limit");
    });

    it("bounds zoned recurrence work across components without returning a partial feed", () => {
        const dates = Array(2049).fill("20260803T090000").join(",");
        const body = feed.replaceAll("BEGIN:VEVENT", `BEGIN:VEVENT\nRDATE;TZID=Europe/Paris:${dates}`);
        expect(() => parseICalendarFeed(body, source)).toThrow("recurrence limit");
    });

    it("filters by component type and time range without expanding recurrences", () => {
        expect(parseICalendarFeed(feed, source, { type: "task" }).items.map((item) => item.uid)).toEqual(["task@example"]);
        const january = parseICalendarFeed(feed, source, {
            startTime: "2026-01-10T00:00:00Z",
            endTime: "2026-02-01T00:00:00Z",
        });
        expect(january.items.map((item) => item.name)).toEqual(["Standup", "Standup (moved)"]);
        const april = parseICalendarFeed(feed, source, { startTime: "2026-04-01T00:00:00Z" });
        expect(april.items).toEqual([]);
    });

    it("keeps a completed task that has no COMPLETED stamp", () => {
        const body = [
            "BEGIN:VCALENDAR",
            "BEGIN:VEVENT",
            "UID:keep@example",
            "DTSTART:20260803T150000Z",
            "SUMMARY:Keep",
            "END:VEVENT",
            "BEGIN:VTODO",
            "UID:done@example",
            "SUMMARY:Done",
            "STATUS:COMPLETED",
            "END:VTODO",
            "END:VCALENDAR",
            "",
        ].join("\r\n");
        const result = parseICalendarFeed(body, source);
        expect(result.skipped).toBe(0);
        expect(result.items.map((item) => [item.uid, item.status, item.completedTime])).toEqual([
            ["keep@example", undefined, undefined],
            ["done@example", "completed", undefined],
        ]);
    });

    it("rejects documents that are not iCalendar", () => {
        expect(() => parseICalendarFeed("<html></html>", source)).toThrow("not an iCalendar document");
        expect(() =>
            parseICalendarFeed("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:cut@example\r\n", source),
        ).toThrow("not an iCalendar document");
        expect(parseICalendarFeed("BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n", source)).toEqual({ items: [], skipped: 0 });
    });

    it("still reads a later component when earlier begin lines are unclosed", () => {
        const unclosed = "BEGIN:VEVENT\r\n".repeat(30_000);
        const body = [
            "BEGIN:VCALENDAR",
            unclosed.trimEnd(),
            "BEGIN:VTODO",
            "UID:task@example",
            "SUMMARY:File taxes",
            "DUE:20260301T120000Z",
            "END:VTODO",
            "END:VCALENDAR",
            "",
        ].join("\r\n");
        const started = Date.now();
        const result = parseICalendarFeed(body, source);
        expect(Date.now() - started).toBeLessThan(1000);
        expect(result.skipped).toBe(0);
        expect(result.items.map((item) => item.uid)).toEqual(["task@example"]);
    });

    it("places a zoned event in its absolute window", () => {
        const body = [
            "BEGIN:VCALENDAR",
            "BEGIN:VEVENT",
            "UID:meet@example",
            "SUMMARY:Morning",
            "DTSTART;TZID=America/Los_Angeles:20260615T100000",
            "DTEND;TZID=America/Los_Angeles:20260615T110000",
            "END:VEVENT",
            "END:VCALENDAR",
        ].join("\r\n");
        expect(
            parseICalendarFeed(body, source, {
                startTime: "2026-06-15T17:00:00Z",
                endTime: "2026-06-15T18:00:00Z",
            }).items.map((item) => item.uid),
        ).toEqual(["meet@example"]);
        expect(
            parseICalendarFeed(body, source, {
                startTime: "2026-06-15T10:00:00Z",
                endTime: "2026-06-15T11:00:00Z",
            }).items,
        ).toEqual([]);
    });
});

describe("time-range matching", () => {
    const base: CalendarItem = { id: "x", uid: "x", type: "event", name: "x", updateSupported: false };
    const timed = { ...base, startTime: "2026-01-05T09:00:00Z", endTime: "2026-01-05T10:00:00Z" };

    it("follows CalDAV overlap semantics", () => {
        expect(matchesRange(timed, { startTime: "2026-01-05T10:00:00Z" })).toBeFalse();
        expect(matchesRange(timed, { startTime: "2026-01-05T09:59:00Z" })).toBeTrue();
        expect(matchesRange(timed, { endTime: "2026-01-05T09:00:00Z" })).toBeFalse();
        expect(matchesRange(timed, { endTime: "2026-01-05T09:01:00Z" })).toBeTrue();
        const instant = { ...base, startTime: "2026-01-05T09:00:00Z" };
        expect(matchesRange(instant, { startTime: "2026-01-05T09:00:00Z" })).toBeTrue();
        expect(matchesRange(instant, { startTime: "2026-01-05T09:00:01Z" })).toBeFalse();
    });

    it("handles tasks with only a due date and items without dates", () => {
        const task: CalendarItem = { ...base, type: "task", due: "2026-03-01T12:00:00Z" };
        expect(matchesRange(task, { startTime: "2026-03-01T00:00:00Z" })).toBeTrue();
        expect(matchesRange(task, { endTime: "2026-03-01T00:00:00Z" })).toBeFalse();
        expect(matchesRange(base, {})).toBeTrue();
        expect(matchesRange(base, { startTime: "2026-01-01T00:00:00Z" })).toBeFalse();
    });

    it("gives all-day events without an end a one-day duration", () => {
        const holiday = { ...base, startTime: "2026-01-01", allDay: true };
        expect(matchesRange(holiday, { startTime: "2026-01-01T12:00:00Z" })).toBeTrue();
        expect(matchesRange(holiday, { startTime: "2026-01-02T00:00:00Z" })).toBeFalse();
        const bounded = { ...holiday, endTime: "2026-01-01" };
        expect(matchesRange(bounded, { startTime: "2026-01-01T12:00:00Z" })).toBeFalse();
    });

    it("keeps open-ended recurring items inside any later range", () => {
        const weekly = { ...timed, recurrence: { frequency: "weekly" as const } };
        expect(matchesRange(weekly, { startTime: "2030-01-01T00:00:00Z" })).toBeTrue();
        expect(matchesRange(weekly, { endTime: "2026-01-05T09:00:00Z" })).toBeFalse();
    });

    it("stops matching a COUNT-bounded rule after its last possible occurrence", () => {
        const fourWeeks = {
            ...timed,
            recurrence: { frequency: "weekly" as const, count: 4, byDay: ["MO"] },
        };
        expect(matchesRange(fourWeeks, { startTime: "2026-01-26T09:30:00Z" })).toBeTrue();
        expect(matchesRange(fourWeeks, { startTime: "2026-01-26T10:00:00Z" })).toBeFalse();
        expect(matchesRange(fourWeeks, { startTime: "2026-02-15T00:00:00Z" })).toBeFalse();
        const everyOtherMonth = {
            ...timed,
            recurrence: { frequency: "monthly" as const, interval: 2, count: 3 },
        };
        expect(matchesRange(everyOtherMonth, { startTime: "2026-05-05T00:00:00Z" })).toBeTrue();
        expect(matchesRange(everyOtherMonth, { startTime: "2026-05-07T00:00:00Z" })).toBeFalse();
        const forever = { ...timed, recurrence: { frequency: "daily" as const } };
        expect(matchesRange(forever, { startTime: "2030-01-01T00:00:00Z" })).toBeTrue();
    });

    it("advances daily and weekly COUNT bounds on the local clock across a fold", () => {
        for (const [frequency, day] of [["daily", "2026-10-26"], ["weekly", "2026-11-01"]] as const) {
            const series: CalendarItem = {
                ...base, startTime: "2026-10-25T02:30:00", timeZone: "Europe/Paris",
                recurrence: { frequency, count: 2 },
            };
            expect(matchesRange(series, { startTime: `${day}T01:15:00Z` })).toBeTrue();
            expect(matchesRange(series, { startTime: `${day}T01:30:01Z` })).toBeFalse();
        }
    });

    it("keeps the last bounded occurrence while it is still in progress", () => {
        const daily = {
            ...timed,
            recurrence: { frequency: "daily" as const, until: "2026-01-05T09:00:00Z" },
        };
        expect(matchesRange(daily, { startTime: "2026-01-05T09:30:00Z" })).toBeTrue();
        expect(matchesRange(daily, { startTime: "2026-01-05T10:00:00Z" })).toBeFalse();
        const allDay: CalendarItem = {
            ...base,
            startTime: "2026-03-30",
            endTime: "2026-03-31",
            allDay: true,
            recurrence: { frequency: "daily", until: "2026-03-30" },
        };
        expect(matchesRange(allDay, { startTime: "2026-03-30T15:00:00Z" })).toBeTrue();
        expect(matchesRange(allDay, { startTime: "2026-03-31T00:00:00Z" })).toBeFalse();
    });

    it("compares zoned local times as absolute instants", () => {
        const morning: CalendarItem = {
            ...base,
            startTime: "2026-06-15T10:00:00",
            endTime: "2026-06-15T11:00:00",
            timeZone: "America/Los_Angeles",
        };
        expect(
            matchesRange(morning, {
                startTime: "2026-06-15T17:00:00Z",
                endTime: "2026-06-15T18:00:00Z",
            }),
        ).toBeTrue();
        expect(
            matchesRange(morning, {
                startTime: "2026-06-15T10:00:00Z",
                endTime: "2026-06-15T11:00:00Z",
            }),
        ).toBeFalse();
        const winter: CalendarItem = {
            ...morning,
            startTime: "2026-01-15T10:00:00",
            endTime: "2026-01-15T11:00:00",
        };
        expect(
            matchesRange(winter, {
                startTime: "2026-01-15T18:00:00Z",
                endTime: "2026-01-15T19:00:00Z",
            }),
        ).toBeTrue();
        const midnight: CalendarItem = {
            ...base,
            startTime: "2026-06-15T00:00:00",
            endTime: "2026-06-15T01:00:00",
            timeZone: "Asia/Tokyo",
        };
        expect(
            matchesRange(midnight, {
                startTime: "2026-06-14T15:00:00Z",
                endTime: "2026-06-14T16:00:00Z",
            }),
        ).toBeTrue();
        const unknownZone: CalendarItem = {
            ...base,
            startTime: "2026-01-05T09:00:00",
            endTime: "2026-01-05T10:00:00",
            timeZone: "Not/AZone",
        };
        expect(matchesRange(unknownZone, { startTime: "2026-01-05T09:30:00Z" })).toBeTrue();
        expect(() =>
            matchesRange(
                {
                    ...base,
                    startTime: "2026-03-08T02:30:00",
                    endTime: "2026-03-08T03:30:00",
                    timeZone: "America/Los_Angeles",
                },
                { startTime: "2026-03-08T00:00:00Z" },
            ),
        ).not.toThrow();
    });
});
