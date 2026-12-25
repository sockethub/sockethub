import { describe, expect, it } from "bun:test";
import { buildICalendar, foldLine, isRecurrenceUpdateSupported, isUpdateSupported, parseICalendar } from "./ical.js";

describe("iCalendar generation", () => {
    it("creates a UTC VEVENT with escaped text", () => {
        const result = buildICalendar(
            {
                type: "event",
                uid: "event-1@example.test",
                name: "Review, plan; ship",
                content: "first\nsecond",
                startTime: "2026-08-03T15:00:00+02:00",
                endTime: "2026-08-03T15:30:00+02:00",
            },
            new Date("2026-08-01T10:00:00Z"),
        );
        expect(result.body).toContain("BEGIN:VEVENT\r\n");
        expect(result.body).toContain("DTSTART:20260803T130000Z\r\n");
        expect(result.body).toContain("DTEND:20260803T133000Z\r\n");
        expect(result.body).toContain("SUMMARY:Review\\, plan\\; ship\r\n");
        expect(result.body).toContain("DESCRIPTION:first\\nsecond\r\n");
        expect(result.body.endsWith("\r\n")).toBeTrue();
        expect(
            parseICalendar(result.body, "https://calendar.example/item.ics")
                .content,
        ).toBe("first\nsecond");
    });

    it("creates an all-day event with an exclusive end date", () => {
        const { body } = buildICalendar({
            type: "event",
            name: "Holiday",
            startTime: "2026-08-03",
            endTime: "2026-08-04",
            allDay: true,
        });
        expect(body).toContain("DTSTART;VALUE=DATE:20260803");
        expect(body).toContain("DTEND;VALUE=DATE:20260804");
    });

    it("writes a date-only UNTIL for an all-day series", () => {
        const dated = buildICalendar({
            type: "event",
            name: "Trip",
            allDay: true,
            startTime: "2026-01-05",
            endTime: "2026-01-06",
            recurrence: {
                frequency: "weekly",
                until: "2026-03-30",
                byDay: ["MO"],
            },
        });
        expect(dated.body).toContain("RRULE:FREQ=WEEKLY;UNTIL=20260330;BYDAY=MO");
        const fromDateTime = buildICalendar({
            type: "event",
            name: "Trip",
            allDay: true,
            startTime: "2026-01-05",
            endTime: "2026-01-06",
            recurrence: {
                frequency: "weekly",
                until: "2026-03-29T23:00:00-05:00",
            },
        });
        expect(fromDateTime.body).toContain("RRULE:FREQ=WEEKLY;UNTIL=20260330");
        expect(fromDateTime.body).not.toContain("UNTIL=20260330T");
        const timed = buildICalendar({
            type: "event",
            name: "Standup",
            startTime: "2026-01-05T09:00:00Z",
            endTime: "2026-01-05T09:30:00Z",
            recurrence: { frequency: "daily", until: "2026-03-30T09:00:00Z" },
        });
        expect(timed.body).toContain("UNTIL=20260330T090000Z");
        expect(() =>
            buildICalendar({
                type: "event",
                name: "Standup",
                startTime: "2026-01-05T09:00:00Z",
                endTime: "2026-01-05T09:30:00Z",
                recurrence: { frequency: "daily", until: "2026-03-30" },
            }),
        ).toThrow("recurrence.until must include a UTC offset");
    });

    it("creates a completed VTODO", () => {
        const { body } = buildICalendar({
            type: "task",
            name: "Ship it",
            due: "2026-08-03T15:00:00Z",
            status: "completed",
            completedTime: "2026-08-03T14:00:00Z",
            percentComplete: 100,
        });
        expect(body).toContain("BEGIN:VTODO");
        expect(body).toContain("DUE:20260803T150000Z");
        expect(body).toContain("STATUS:COMPLETED");
        expect(body).toContain("COMPLETED:20260803T140000Z");
        expect(body).toContain("PERCENT-COMPLETE:100");
    });

    it("rejects invalid ranges and UID injection", () => {
        expect(() => buildICalendar({ type: "event", name: "x", startTime: "2026-08-04", endTime: "2026-08-03", allDay: true })).toThrow();
        expect(() => buildICalendar({ type: "task", uid: "bad\r\nUID:other", name: "x" })).toThrow();
        for (const uid of ["path/item", String.raw`path\item`, "%2F", "%252F"]) {
            expect(() => buildICalendar({ type: "task", uid, name: "x" })).toThrow(
                "invalid uid",
            );
        }
    });

    it("folds UTF-8 lines at the byte limit", () => {
        const folded = foldLine(`SUMMARY:${"é".repeat(50)}`);
        const lines = folded.split("\r\n");
        expect(Buffer.byteLength(lines[0], "utf8")).toBeLessThanOrEqual(75);
        expect(Buffer.byteLength(lines[1], "utf8")).toBeLessThanOrEqual(75);
        expect(lines[1].startsWith(" ")).toBeTrue();
    });

    it("supports named time zones, recurrence, people, reminders, and attachments", () => {
        const result = buildICalendar({
            type: "event", uid: "advanced@example.test", name: "Planning",
            startTime: "2026-08-03T15:00:00", endTime: "2026-08-03T16:00:00",
            timeZone: "Europe/Prague",
            recurrence: { frequency: "weekly", count: 4, byDay: ["MO"] },
            organizer: { email: "owner@example.test", name: "Owner" },
            attendees: [{ email: "guest@example.test", role: "required", rsvp: true }],
            reminders: [{ trigger: "-PT15M" }],
            attachments: [{ url: "https://example.test/agenda.pdf", mediaType: "application/pdf" }],
        });
        expect(result.body).toContain("DTSTART;TZID=Europe/Prague:20260803T150000");
        expect(result.body).toContain("BEGIN:VTIMEZONE\r\n");
        expect(result.body).toContain("TZID:Europe/Prague\r\n");
        expect(Buffer.byteLength(result.body)).toBeLessThan(10_000);
        expect(result.body).toContain("RRULE:FREQ=WEEKLY;COUNT=4;BYDAY=MO");
        expect(result.body).toContain("ORGANIZER;CN=Owner:mailto:owner@example.test");
        expect(result.body).toContain(
            "ATTENDEE;ROLE=REQ-PARTICIPANT;RSVP=TRUE:mailto:guest@example.test",
        );
        expect(result.body).toContain("BEGIN:VALARM");
        expect(result.body).toContain("ATTACH;FMTTYPE=application/pdf:https://example.test/agenda.pdf");
        expect(parseICalendar(result.body, "https://calendar.example/item.ics")).toMatchObject({
            timeZone: "Europe/Prague",
            recurrence: { frequency: "weekly", count: 4, byDay: ["MO"] },
            organizer: { email: "owner@example.test", name: "Owner" },
            attendees: [{ email: "guest@example.test", role: "required", rsvp: true }],
            reminders: [{ trigger: "-PT15M", action: "display" }],
            attachments: [{ url: "https://example.test/agenda.pdf", mediaType: "application/pdf" }],
        });
    });

    it("keeps an event an event when it is padded with unclosed task markers", () => {
        const body = `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:one\r\nSUMMARY:One\r\nDTSTART:20260803T130000Z\r\n${"BEGIN:VTODO\r\n".repeat(20_000)}END:VEVENT\r\nEND:VCALENDAR\r\n`;
        const started = performance.now();
        const item = parseICalendar(body, "https://calendar.example/one.ics");
        expect(performance.now() - started).toBeLessThan(1000);
        expect(item.type).toBe("event");
        expect(item.name).toBe("One");
        expect(() =>
            parseICalendar(
                `BEGIN:VCALENDAR\r\n${"BEGIN:VEVENT\r\n".repeat(20_000)}END:VCALENDAR\r\n`,
                "https://calendar.example/one.ics",
            ),
        ).toThrow("invalid calendar data");
    });

    it("parses a component with many unclosed alarm markers in linear time", () => {
        const body = `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:one\r\nSUMMARY:One\r\nDTSTART:20260803T130000Z\r\n${"BEGIN:VALARM\r\n".repeat(20_000)}BEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT5M\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
        const started = performance.now();
        const item = parseICalendar(body, "https://calendar.example/one.ics");
        expect(performance.now() - started).toBeLessThan(1000);
        expect(item.name).toBe("One");
        expect(item.reminders).toEqual([{ trigger: "-PT5M", action: "display" }]);
        const unclosedStarted = performance.now();
        expect(
            isUpdateSupported(
                `BEGIN:VCALENDAR\r\n${"BEGIN:VEVENT\r\n".repeat(20_000)}END:VCALENDAR\r\n`,
            ),
        ).toBeFalse();
        expect(performance.now() - unclosedStarted).toBeLessThan(1000);
    });

    it("quotes parameters and preserves absolute alarm triggers", () => {
        const result = buildICalendar({
            type: "event",
            name: "Review",
            startTime: "2026-08-03T13:00:00Z",
            attendees: [{ email: "guest@example.test", name: "Smith; John" }],
            reminders: [{ trigger: "2026-08-03T12:45:00Z" }],
        });
        expect(result.body).toContain('ATTENDEE;CN="Smith; John":mailto:guest@example.test');
        expect(result.body).toContain("TRIGGER;VALUE=DATE-TIME:20260803T124500Z");
        expect(parseICalendar(result.body, "https://calendar.example/item.ics")).toMatchObject({
            attendees: [{ email: "guest@example.test", name: "Smith; John" }],
            reminders: [{ trigger: "2026-08-03T12:45:00Z" }],
        });
    });

    it("rejects content-line injection in direct values", () => {
        expect(() =>
            buildICalendar({
                type: "event",
                name: "Injected",
                startTime: "2026-08-03T13:00:00Z",
                attachments: [
                    { data: "QUFB\r\nATTENDEE:mailto:evil@example.test" },
                ],
            }),
        ).toThrow("invalid attachment.data");
        expect(() =>
            buildICalendar({
                type: "event",
                name: "Injected",
                startTime: "2026-08-03T13:00:00Z",
                attendees: [{ email: "safe@example.test\r\nBEGIN:VALARM" }],
            }),
        ).toThrow("invalid attendee.email");
    });

    it("skips malformed optional properties instead of fabricating values", () => {
        const body = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:one\r\nSUMMARY:One\r\nDTSTART:20260803T130000Z\r\nDUE:20260804T130000Z\r\nSTATUS:CONFIRMED\r\nSEQUENCE:nope\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nEND:VALARM\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        expect(
            parseICalendar(body, "https://calendar.example/one.ics"),
        ).toEqual({
            id: "https://calendar.example/one.ics",
            type: "event",
            uid: "one",
            name: "One",
            startTime: "2026-08-03T13:00:00Z",
            status: "confirmed",
            updateSupported: true,
        });
    });

    it("round-trips event STATUS and drops values invalid for the component", () => {
        const { body } = buildICalendar({
            type: "event",
            name: "Cancelled",
            startTime: "2026-08-03T15:00:00Z",
            status: "cancelled",
        });
        expect(body).toContain("STATUS:CANCELLED\r\n");
        expect(parseICalendar(body, "https://calendar.example/c.ics").status).toBe("cancelled");
        expect(
            parseICalendar(body.replace("STATUS:CANCELLED", "STATUS:COMPLETED"), "https://calendar.example/c.ics").status,
        ).toBeUndefined();
    });

    it("round-trips literal text and parameter escape sequences", () => {
        const generated = buildICalendar({
            type: "event",
            name: String.raw`literal \n and slash \\`,
            startTime: "2026-08-03T13:00:00Z",
            attendees: [{ email: "a@example.test", name: `caret ^ and "quote"` }],
        });
        expect(
            parseICalendar(generated.body, "https://calendar.example/one.ics"),
        ).toMatchObject({
            name: String.raw`literal \n and slash \\`,
            attendees: [
                { email: "a@example.test", name: `caret ^ and "quote"` },
            ],
        });
    });

    it("marks resources unsafe to rewrite when recurrence data would be lost", () => {
        const simple = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:one\r\nSUMMARY:One\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        expect(isUpdateSupported(simple)).toBeTrue();
        expect(isUpdateSupported(simple.replace("SUMMARY:One", "EXDATE:20260804T100000Z\r\nSUMMARY:One"))).toBeFalse();
        expect(isUpdateSupported(simple.replace("END:VCALENDAR", "BEGIN:VEVENT\r\nUID:two\r\nSUMMARY:Two\r\nEND:VEVENT\r\nEND:VCALENDAR"))).toBeFalse();
        expect(parseICalendar(simple.replace("SUMMARY:One", "DESCRIPTION:BEGIN:VTODO\r\nSUMMARY:One"), "https://calendar.example/one.ics").type).toBe("event");
        const withTimeZoneRDate = simple.replace(
            "BEGIN:VEVENT",
            "BEGIN:VTIMEZONE\r\nTZID:X\r\nBEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nRDATE:19710101T000000\r\nTZOFFSETFROM:+0000\r\nTZOFFSETTO:+0000\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT",
        );
        expect(isUpdateSupported(withTimeZoneRDate)).toBeTrue();
    });

    it("parses a date-only UNTIL and drops one that is not a date or date-time", () => {
        const event = (rule: string) =>
            parseICalendar(
                [
                    "BEGIN:VCALENDAR",
                    "BEGIN:VEVENT",
                    "UID:trip",
                    "SUMMARY:Trip",
                    "DTSTART;VALUE=DATE:20260105",
                    "DTEND;VALUE=DATE:20260106",
                    `RRULE:${rule}`,
                    "END:VEVENT",
                    "END:VCALENDAR",
                    "",
                ].join("\r\n"),
                "https://calendar.example/trip.ics",
            );
        expect(event("FREQ=WEEKLY;UNTIL=20260330").recurrence?.until).toBe(
            "2026-03-30",
        );
        expect(event("FREQ=WEEKLY;UNTIL=not-a-date").recurrence).not.toHaveProperty(
            "until",
        );
        expect(event("FREQ=WEEKLY;UNTIL=not-a-date").recurrence?.frequency).toBe(
            "weekly",
        );
    });

    it("keeps a completed task that has no COMPLETED stamp", () => {
        const item = parseICalendar(
            "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:done\r\nSUMMARY:Done\r\nSTATUS:COMPLETED\r\nEND:VTODO\r\nEND:VCALENDAR\r\n",
            "https://calendar.example/done.ics",
        );
        expect(item.status).toBe("completed");
        expect(item.completedTime).toBeUndefined();
    });

    it("drops recurrence and contact fields the response schema rejects", () => {
        const item = parseICalendar(
            [
                "BEGIN:VCALENDAR",
                "BEGIN:VEVENT",
                "UID:odd",
                "SUMMARY:Odd",
                "DTSTART:20260803T150000Z",
                "RRULE:FREQ=HOURLY",
                "ORGANIZER:mailto:not-an-email",
                "URL:not a uri",
                "END:VEVENT",
                "END:VCALENDAR",
                "",
            ].join("\r\n"),
            "https://calendar.example/odd.ics",
        );
        expect(item.recurrence).toBeUndefined();
        expect(item.organizer).toBeUndefined();
        expect(item.url).toBeUndefined();
        expect(item.startTime).toBe("2026-08-03T15:00:00Z");
    });

    it("parses items returned by a CalDAV server", () => {
        const generated = buildICalendar({ type: "task", uid: "task-1", name: "Do it", due: "2026-08-04", allDay: true });
        expect(parseICalendar(generated.body, "https://calendar.example/tasks/task-1.ics", '"v1"')).toMatchObject({
            id: "https://calendar.example/tasks/task-1.ics", etag: '"v1"', type: "task", uid: "task-1", name: "Do it", due: "2026-08-04",
        });
    });

    it("stamps CREATED only for new resources and LAST-MODIFIED always", () => {
        const now = new Date("2026-08-01T10:00:00Z");
        const item = { type: "event" as const, uid: "e", name: "E", startTime: "2026-08-03T15:00:00Z" };
        const fresh = buildICalendar(item, now, { created: true }).body;
        expect(fresh).toContain("CREATED:20260801T100000Z\r\n");
        expect(fresh).toContain("LAST-MODIFIED:20260801T100000Z\r\n");
        const rewritten = buildICalendar(item, now).body;
        expect(rewritten).not.toContain("CREATED:");
        expect(rewritten).toContain("LAST-MODIFIED:20260801T100000Z\r\n");
    });

    it("reads created and lastModified, falling back to DTSTAMP", () => {
        const body = (lines: string) =>
            `BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:t\r\nSUMMARY:T\r\nDTSTAMP:20260301T000000Z\r\n${lines}END:VTODO\r\nEND:VCALENDAR\r\n`;
        expect(
            parseICalendar(body("CREATED:20240102T030405Z\r\nLAST-MODIFIED:20250203T040506Z\r\n"), "https://c.example/t.ics"),
        ).toMatchObject({ created: "2024-01-02T03:04:05Z", lastModified: "2025-02-03T04:05:06Z" });
        const fallback = parseICalendar(body(""), "https://c.example/t.ics");
        expect(fallback.created).toBeUndefined();
        expect(fallback.lastModified).toBe("2026-03-01T00:00:00Z");
        // RFC 5545 requires UTC here; other forms are skipped rather than guessed.
        const local = parseICalendar(body("CREATED:20240102T030405\r\nLAST-MODIFIED:garbage\r\n"), "https://c.example/t.ics");
        expect(local.created).toBeUndefined();
        expect(local.lastModified).toBe("2026-03-01T00:00:00Z");
        const impossible = parseICalendar(body("CREATED:20260230T250000Z\r\n"), "https://c.example/t.ics");
        expect(impossible.created).toBeUndefined();
    });

    it("does not treat a scheduling message's DTSTAMP as lastModified", () => {
        const invite =
            "BEGIN:VCALENDAR\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:i\r\nSUMMARY:I\r\nDTSTAMP:20260301T000000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        expect(parseICalendar(invite, "https://c.example/i.ics").lastModified).toBeUndefined();
    });
});

describe("attendee roles and recurrence weekdays", () => {
    const event = (lines: string[]) =>
        parseICalendar(
            ["BEGIN:VCALENDAR", "BEGIN:VEVENT", "UID:meet", "SUMMARY:Meet", "DTSTART:20260803T130000Z", ...lines, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n"),
            "https://calendar.example/meet.ics",
        );

    it("maps standard ROLE tokens and ignores ones the schema cannot store", () => {
        const item = event([
            "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:bob@example.com",
            "ATTENDEE;ROLE=OPT-PARTICIPANT:mailto:carol@example.com",
            "ATTENDEE;ROLE=REQUIRED:mailto:dave@example.com",
            "ATTENDEE;ROLE=X-OWNER;PARTSTAT=X-TENTATIVE:mailto:erin@example.com",
        ]);
        expect(item.attendees).toEqual([
            { email: "bob@example.com", role: "required", status: "accepted" },
            { email: "carol@example.com", role: "optional" },
            { email: "dave@example.com", role: "required" },
            { email: "erin@example.com" },
        ]);
    });

    it("uppercases BYDAY so a fetched rule matches the update schema", () => {
        expect(event(["RRULE:FREQ=WEEKLY;BYDAY=mo,+1tu"]).recurrence?.byDay).toEqual(["MO", "+1TU"]);
        expect(event(["RRULE:FREQ=WEEKLY;BYDAY=notaday"]).recurrence).not.toHaveProperty("byDay");
    });
});

describe("recurrence week start", () => {
    it("round trips WKST and leaves it absent for existing rules", () => {
        const input = {
            type: "event" as const, uid: "weeks", name: "Weeks",
            startTime: "1997-08-05T09:00:00Z",
            recurrence: { frequency: "weekly" as const, interval: 2, byDay: ["TU", "SU"] },
        };
        const plain = buildICalendar(input, new Date("2026-01-01T00:00:00Z")).body;
        expect(plain).toContain("RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,SU\r\n");
        expect(parseICalendar(plain, "").recurrence).not.toHaveProperty("weekStart");
        const withWeekStart = buildICalendar({ ...input, recurrence: { ...input.recurrence, weekStart: "SU" } }, new Date("2026-01-01T00:00:00Z")).body;
        expect(withWeekStart).toBe(plain.replace("BYDAY=TU,SU", "BYDAY=TU,SU;WKST=SU"));
        expect(parseICalendar(withWeekStart, "").recurrence).toEqual({ ...input.recurrence, weekStart: "SU" });
        expect(isUpdateSupported(withWeekStart)).toBeTrue();
    });
});

it("protects each unmodelled RRULE part without treating timezone rules as item recurrence", () => {
    for (const part of ["BYSETPOS=-1", "BYMONTH=1", "BYWEEKNO=2", "BYYEARDAY=3", "BYHOUR=9", "BYMINUTE=30", "BYSECOND=0"]) {
        const stored = `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nRRULE:FREQ=YEARLY;${part}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
        expect(isRecurrenceUpdateSupported(stored, stored)).toBeTrue();
        expect(isRecurrenceUpdateSupported(stored, stored.replace(`;${part}`, ""))).toBeFalse();
        expect(isRecurrenceUpdateSupported(stored, stored.replace(`RRULE:FREQ=YEARLY;${part}\r\n`, ""))).toBeFalse();
    }
    const zoned = "BEGIN:VCALENDAR\r\nBEGIN:VTIMEZONE\r\nBEGIN:STANDARD\r\nRRULE:FREQ=YEARLY;BYMONTH=10\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\nBEGIN:VEVENT\r\nRRULE:FREQ=WEEKLY;WKST=SU\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    expect(isRecurrenceUpdateSupported(zoned, zoned.replace("WKST=SU", "WKST=MO"))).toBeTrue();
});


it("normalizes valid WKST and preserves invalid WKST without exposing it", () => {
    for (const weekStart of ["su", "XX", "1MO", ""]) {
        const stored = `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:weeks\r\nSUMMARY:Weeks\r\nDTSTART:19970805T090000Z\r\nRRULE:FREQ=WEEKLY;WKST=${weekStart}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
        const item = parseICalendar(stored, "");
        expect(item.recurrence?.weekStart).toBe(weekStart === "su" ? "SU" : undefined);
        expect(isRecurrenceUpdateSupported(stored, stored)).toBeTrue();
        expect(isRecurrenceUpdateSupported(stored, stored.replace("FREQ=WEEKLY", "FREQ=DAILY"))).toBe(weekStart === "su");
    }
});

describe("recurrence exceptions on reads", () => {
    const id = "https://calendar.example/series.ics";
    const event = (fields: string) =>
        `BEGIN:VEVENT\nUID:weekly\n${fields}\nEND:VEVENT`;
    const master = "SUMMARY:Review\nDTSTART:20260803T090000Z\nRRULE:FREQ=WEEKLY;BYDAY=MO";

    it("keeps the original occurrence identifier when a meeting moves", () => {
        const item = parseICalendar([
            "BEGIN:VCALENDAR",
            event(`${master}\nEXDATE:20260817T090000Z`),
            event("RECURRENCE-ID:20260824T090000Z\nDTSTART:20260824T140000Z\nDTEND:20260824T150000Z\nSUMMARY:Later\nLOCATION:Room 2\nDESCRIPTION:Review"),
            event("RECURRENCE-ID:20260831T090000Z\nSTATUS:CANCELLED"),
            event("RECURRENCE-ID;RANGE=THISANDFUTURE:20260907T090000Z\nDTSTART:20260907T140000Z"),
            "END:VCALENDAR",
        ].join("\r\n"), id);
        expect(item.recurrence).toEqual({ frequency: "weekly", byDay: ["MO"] });
        expect(item.exceptions).toEqual(["2026-08-17T09:00:00Z"]);
        expect(item.overrides).toEqual([
            {
                recurrenceId: "2026-08-24T09:00:00Z",
                startTime: "2026-08-24T14:00:00Z",
                endTime: "2026-08-24T15:00:00Z",
                name: "Later",
                location: "Room 2",
                content: "Review",
            },
            { recurrenceId: "2026-08-31T09:00:00Z", status: "cancelled" },
            {
                recurrenceId: "2026-09-07T09:00:00Z",
                range: "thisandfuture",
                startTime: "2026-09-07T14:00:00Z",
            },
        ]);
        expect(item.updateSupported).toBeFalse();
    });

    it("reads repeated and folded date lists without a rule", () => {
        const item = parseICalendar(event([
            "SUMMARY:Days",
            "DTSTART;VALUE=date:20260801",
            "EXDATE;VALUE=DATE:20260802,",
            " 20260803",
            "EXDATE;TZID=Europe/Paris:20260804T093000",
            "RDATE;TZID=Europe/Paris:20260805T093000,",
            "\t20260806T093000",
            "RDATE;VALUE=DATE:20260807",
        ].join("\r\n")), id);
        expect(item.exceptions).toEqual(["2026-08-02", "2026-08-03", "2026-08-04T07:30:00Z"]);
        expect(item.recurrenceDates).toEqual(["2026-08-05T07:30:00Z", "2026-08-06T07:30:00Z", "2026-08-07"]);
        expect(item.allDay).toBeTrue();
        expect(item.recurrence).toBeUndefined();
        expect(item.updateSupported).toBeFalse();
    });

    it("uses the pre-transition offset for repeated and skipped times", () => {
        const item = parseICalendar(event([
            master,
            "EXDATE;TZID=Europe/Paris:20261025T023000,20260329T023000",
            "RDATE;TZID=America/New_York:20261101T013000,20260308T023000",
        ].join("\n")), id);
        expect(item.exceptions).toEqual(["2026-10-25T00:30:00Z", "2026-03-29T01:30:00Z"]);
        expect(item.recurrenceDates).toEqual(["2026-11-01T05:30:00Z", "2026-03-08T07:30:00Z"]);
    });

    it("skips recurrence values converted outside the four-digit year range", () => {
        const late = ";TZID=America/New_York:99991231T230000";
        const item = parseICalendar([
            event(`${master}\nRDATE${late}\nEXDATE${late}`),
            event(`RECURRENCE-ID${late}\nSTATUS:CANCELLED`),
            event(`RECURRENCE-ID:20260810T090000Z\nDTEND${late}`),
        ].join("\n"), id);
        expect(item.exceptions).toBeUndefined();
        expect(item.recurrenceDates).toBeUndefined();
        expect(item.overrides).toEqual([{ recurrenceId: "2026-08-10T09:00:00Z" }]);
    });

    it("preserves years below 100 when converting a zoned date", () => {
        const item = parseICalendar(event(`${master}\nRDATE;TZID=UTC:00500101T090000`), id);
        expect(item.recurrenceDates).toEqual(["0050-01-01T09:00:00Z"]);
    });

    it("skips an unknown override zone without losing the recurrence id", () => {
        const item = parseICalendar([
            event(master),
            event("RECURRENCE-ID:20260824T090000Z\nDTSTART;TZID=Mars/Olympus:20260824T140000"),
        ].join("\n"), id);
        expect(item.overrides).toEqual([{ recurrenceId: "2026-08-24T09:00:00Z" }]);
    });

    it("distinguishes floating and series-zone values at the same wall time", () => {
        const item = parseICalendar([
            event([
                "SUMMARY:Review",
                "DTSTART;TZID=Europe/Paris:20260803T090000",
                "RRULE:FREQ=WEEKLY",
                "EXDATE;TZID=Europe/Paris:20260810T090000",
                "EXDATE:20260810T090000",
                "RDATE;TZID=Europe/Paris:20260810T090000",
                "RDATE:20260810T090000",
            ].join("\n")),
            event("RECURRENCE-ID;TZID=Europe/Paris:20260810T090000\nSTATUS:CANCELLED"),
            event("RECURRENCE-ID:20260810T090000\nSTATUS:CANCELLED"),
        ].join("\n"), id);
        const expected = ["2026-08-10T07:00:00Z", "2026-08-10T09:00:00"];
        expect(item.exceptions).toEqual(expected);
        expect(item.recurrenceDates).toEqual(expected);
        expect(item.overrides?.map((o) => o.recurrenceId)).toEqual(expected);
    });

    it("normalizes zoned recurrence dates to UTC and keeps override times local", () => {
        const zoned = parseICalendar([
            "BEGIN:VCALENDAR",
            event([
                "SUMMARY:Review",
                "DTSTART;TZID=Europe/Paris:20260803T090000",
                "RRULE:FREQ=WEEKLY",
                "EXDATE;TZID=Europe/Paris:20260810T090000",
                "EXDATE;TZID=America/New_York:20260817T030000",
                "EXDATE:20260824T090000",
                "EXDATE;TZID=Mars/Olympus:20260831T090000",
                "RDATE;TZID=Europe/Paris:20261101T090000",
            ].join("\n")),
            event([
                "RECURRENCE-ID;TZID=America/New_York:20260907T030000",
                "DTSTART;TZID=Asia/Tokyo:20260907T170000",
                "DTEND;TZID=Europe/Paris:20260907T110000",
            ].join("\n")),
            "END:VCALENDAR",
        ].join("\r\n"), id);
        expect(zoned.timeZone).toBe("Europe/Paris");
        expect(zoned.exceptions).toEqual([
            "2026-08-10T07:00:00Z",
            "2026-08-17T07:00:00Z",
            "2026-08-24T09:00:00",
        ]);
        expect(zoned.recurrenceDates).toEqual(["2026-11-01T08:00:00Z"]);
        expect(zoned.overrides).toEqual([
            {
                recurrenceId: "2026-09-07T07:00:00Z",
                startTime: "2026-09-07T17:00:00",
                endTime: "2026-09-07T09:00:00Z",
                timeZone: "Asia/Tokyo",
            },
        ]);

        const utc = parseICalendar([
            event(`${master}\nEXDATE;TZID=Europe/Paris:20260810T110000\nRDATE;TZID=Europe/Paris:20261102T100000`),
            event("RECURRENCE-ID;TZID=Europe/Paris:20260824T110000\nSTATUS:CANCELLED"),
        ].join("\n"), id);
        expect(utc.exceptions).toEqual(["2026-08-10T09:00:00Z"]);
        expect(utc.recurrenceDates).toEqual(["2026-11-02T09:00:00Z"]);
        expect(utc.overrides).toEqual([
            { recurrenceId: "2026-08-24T09:00:00Z", status: "cancelled" },
        ]);
    });

    it("resolves durations on overrides and tasks, respecting explicit endpoints", () => {
        const item = parseICalendar([
            event(master),
            event("RECURRENCE-ID:20260810T090000Z\nDTSTART:20260810T100000Z\nDURATION:PT2H"),
            event("RECURRENCE-ID:20260817T090000Z\nDTSTART:20260817T100000Z\nDTEND:20260817T103000Z\nDURATION:PT2H"),
        ].join("\n"), id);
        expect(item.overrides?.map((o) => o.endTime)).toEqual(["2026-08-10T12:00:00Z", "2026-08-17T10:30:00Z"]);
        const task = parseICalendar("BEGIN:VTODO\nUID:task\nSUMMARY:File\nDTSTART;VALUE=DATE:20260803\nDURATION:P1W\nEND:VTODO", id);
        expect(task.due).toBe("2026-08-10");
    });

    it("adds calendar days before elapsed hours across a clock change", () => {
        const start = "SUMMARY:Trip\nDTSTART;TZID=Europe/Paris:20261024T013000";
        expect(parseICalendar(event(`${start}\nDURATION:P1DT2H`), id).endTime).toBe("2026-10-25T01:30:00Z");
        expect(parseICalendar(event(`${start}\nDURATION:P99999999999D`), id).endTime).toBeUndefined();
    });

    it("returns all matching overrides even when the first is a cancellation and no master exists", () => {
        const item = parseICalendar([
            event("RECURRENCE-ID:20260810T090000Z\nSTATUS:CANCELLED"),
            event("RECURRENCE-ID:20260817T090000Z\nDTSTART:20260817T110000Z\nSUMMARY:Moved"),
        ].join("\n"), id);
        expect(item.startTime).toBe("2026-08-10T09:00:00Z");
        expect(item.overrides).toEqual([
            { recurrenceId: "2026-08-10T09:00:00Z", status: "cancelled" },
            { recurrenceId: "2026-08-17T09:00:00Z", startTime: "2026-08-17T11:00:00Z", name: "Moved" },
        ]);
    });

    it("matches earlier task overrides by component and UID", () => {
        const item = parseICalendar([
            "BEGIN:VTODO\nUID:weekly\nRECURRENCE-ID;VALUE=DATE:20260817\nDUE;VALUE=date:20260818\nEND:VTODO",
            "BEGIN:VTODO\nUID:weekly\nSUMMARY:Pay bills\nRRULE:FREQ=WEEKLY\nEND:VTODO",
            event("RECURRENCE-ID:20260817\nSTATUS:CANCELLED"),
            "BEGIN:VTODO\nUID:other\nRECURRENCE-ID:20260817\nSTATUS:CANCELLED\nEND:VTODO",
        ].join("\n"), id);
        expect(item.name).toBe("Pay bills");
        expect(item.overrides).toEqual([
            { recurrenceId: "2026-08-17", due: "2026-08-18", allDay: true },
        ]);
    });

    it("skips invalid dates, periods, alarm properties and incomplete components", () => {
        const item = parseICalendar([
            event([master, "EXDATE:bad,20260230,20260817T090000Z",
                "RDATE;VALUE=PERIOD:20260818T090000Z/PT1H",
                "RDATE:20260819T250000Z,20260820",
                "BEGIN:VALARM\nEXDATE:20260821\nEND:VALARM"].join("\n")),
            event("RECURRENCE-ID:invalid\nSTATUS:CANCELLED"),
            "BEGIN:VEVENT\nUID:weekly\nRECURRENCE-ID:20260822\nEND:VTODO",
        ].join("\n"), id);
        expect(item.exceptions).toEqual(["2026-08-17T09:00:00Z"]);
        expect(item.recurrenceDates).toEqual(["2026-08-20"]);
        expect(item.overrides).toBeUndefined();
    });

    it("preserves ordinary series and single detached resources", () => {
        expect(JSON.parse(JSON.stringify(parseICalendar(event(master), id)))).toEqual({
            id, type: "event", uid: "weekly", name: "Review", updateSupported: true,
            startTime: "2026-08-03T09:00:00Z",
            recurrence: { frequency: "weekly", byDay: ["MO"] },
        });
        const single = parseICalendar(event("RECURRENCE-ID:20260824T090000Z\nSUMMARY:Moved\nDTSTART:20260824T140000Z"), id);
        expect(single.name).toBe("Moved");
        expect(single.overrides?.[0].recurrenceId).toBe("2026-08-24T09:00:00Z");
        expect(() => parseICalendar("BEGIN:VEVENT\nEND:VTODO", id)).toThrow("invalid calendar data");
    });

    it("keeps an event or task that has no SUMMARY", () => {
        const eventItem = parseICalendar(
            "BEGIN:VEVENT\nUID:nameless\nDTSTART:20260803T090000Z\nEND:VEVENT",
            id,
        );
        expect(eventItem.name).toBe("nameless");
        expect(eventItem.startTime).toBe("2026-08-03T09:00:00Z");
        const taskItem = parseICalendar(
            "BEGIN:VTODO\nUID:todo-1\nDUE:20260804T120000Z\nEND:VTODO",
            id,
        );
        expect(taskItem.name).toBe("todo-1");
        expect(taskItem.due).toBe("2026-08-04T12:00:00Z");
        expect(() =>
            parseICalendar(
                "BEGIN:VEVENT\nSUMMARY:No UID\nDTSTART:20260803T090000Z\nEND:VEVENT",
                id,
            ),
        ).toThrow("calendar item is missing UID");
    });
});
