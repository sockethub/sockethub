import { describe, expect, it } from "bun:test";
import { validatePlatformSchema } from "@sockethub/schemas";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { parseICalendar } from "./ical.js";
import { PlatformCalDavSchema } from "./schema.js";

const ajv = new Ajv({ strict: false, allErrors: true });
const validateCredentials = ajv.compile(PlatformCalDavSchema.credentials);
const validateObject = ajv.compile(
    PlatformCalDavSchema.messages.properties.object,
);
const validateMessage = ajv.compile({
    allOf: [
        { type: "object", ...PlatformCalDavSchema.messages },
        PlatformCalDavSchema.messageConstraints,
    ],
});
const formatted = new Ajv({ strict: false, allErrors: true });
addFormats(formatted);
const validateResponse = formatted.compile(PlatformCalDavSchema.responses);
const actor = { id: "caldav:alice", type: "person" };

describe("CalDAV schema", () => {
    it("is a valid Sockethub platform schema", () => {
        expect(validatePlatformSchema(PlatformCalDavSchema)).toBe("");
    });

    it("accepts HTTP and HTTPS credentials for server policy enforcement", () => {
        expect(
            validateCredentials({
                actor: { id: "caldav:alice", type: "person" },
                object: {
                    type: "credentials",
                    url: "https://calendar.example/dav/",
                    username: "alice",
                    password: "app-password",
                },
            }),
        ).toBeTrue();
        expect(
            validateCredentials({
                actor: { id: "caldav:alice", type: "person" },
                object: {
                    type: "credentials",
                    url: "http://calendar.example/dav/",
                    username: "alice",
                    password: "app-password",
                },
            }),
        ).toBeTrue();
        expect(
            validateCredentials({
                actor: { id: "caldav:alice", type: "person" },
                object: {
                    type: "credentials",
                    url: "https://calendar.example/dav/",
                    token: "oauth-access-token",
                },
            }),
        ).toBeTrue();
    });

    it("accepts events and completed tasks", () => {
        expect(
            validateObject({
                type: "event",
                name: "Meeting",
                startTime: "2026-08-03T15:00:00Z",
            }),
        ).toBeTrue();
        expect(
            validateObject({
                type: "event",
                name: "Recurring meeting",
                startTime: "2026-08-03T15:00:00",
                timeZone: "Europe/Prague",
                recurrence: { frequency: "weekly", byDay: ["MO"] },
                attendees: [{ email: "person@example.test", rsvp: true }],
                reminders: [{ action: "email", trigger: "-PT15M", recipients: ["person@example.test"] }],
                attachments: [{ url: "https://example.test/agenda.pdf" }],
            }),
        ).toBeTrue();
        expect(
            validateObject({
                type: "task",
                name: "Ship",
                status: "completed",
                completedTime: "2026-08-03T15:00:00Z",
            }),
        ).toBeTrue();
    });

    it("rejects incomplete completion state and unknown fields", () => {
        expect(
            validateObject({ type: "task", name: "Ship", status: "completed" }),
        ).toBeFalse();
        expect(
            validateResponse({
                "@context": [],
                type: "collection",
                totalItems: 1,
                items: [
                    {
                        type: "task",
                        name: "Ship",
                        status: "completed",
                    },
                ],
            }),
        ).toBeTrue();
        expect(
            validateObject({ type: "event", name: "Meeting", startTime: "x", alarm: true }),
        ).toBeFalse();
    });

    it("accepts event statuses and rejects task-only statuses on events", () => {
        const event = { type: "event", name: "Meeting", startTime: "2026-08-03T15:00:00Z" };
        for (const status of ["tentative", "confirmed", "cancelled"])
            expect(validateObject({ ...event, status })).toBeTrue();
        for (const status of ["completed", "needs-action", "in-process"])
            expect(validateObject({ ...event, status })).toBeFalse();
    });

    it("reads published iCalendar feeds without a calendar target", () => {
        expect(
            validateMessage({
                type: "read",
                actor,
                target: { id: "webcal://example.test/holidays.ics", type: "feed" },
                object: { type: "event", startTime: "2026-01-01T00:00:00Z" },
            }),
        ).toBeTrue();
        expect(
            validateMessage({
                type: "read",
                actor,
                target: { id: "https://example.test/holidays.ics", type: "feed" },
            }),
        ).toBeTrue();
        expect(
            validateMessage({
                type: "read",
                actor,
                target: { id: "https://example.test/holidays.ics", type: "calendar" },
            }),
        ).toBeFalse();
        expect(
            validateMessage({
                type: "query",
                actor,
                target: { id: "https://example.test/holidays.ics", type: "feed" },
            }),
        ).toBeFalse();
        expect(
            validateMessage({
                type: "read",
                actor,
                target: { id: "ftp://example.test/holidays.ics", type: "feed" },
            }),
        ).toBeFalse();
    });

    it("allows page sizes only on initial and incremental sync reports", () => {
        const target = { id: "https://calendar.example/dav/work/", type: "calendar" };
        const valid = (object: unknown) => validateMessage({ type: "sync", actor, target, object });
        expect(valid({ pageSize: 1 })).toBeTrue();
        expect(valid({ pageSize: 10, syncToken: "t1" })).toBeTrue();
        expect(valid({ pageSize: 1, tokenOnly: true })).toBeFalse();
        for (const pageSize of [0, -1, 1.5, "1", 1e20]) expect(valid({ pageSize })).toBeFalse();
    });

    it("accepts sync with or without a token", () => {
        const target = { id: "https://calendar.example/dav/work/", type: "calendar" };
        expect(validateMessage({ type: "sync", actor, target })).toBeTrue();
        expect(
            validateMessage({ type: "sync", actor, target, object: { syncToken: "t1" } }),
        ).toBeTrue();
        expect(
            validateMessage({ type: "sync", actor, target, object: { syncToken: "" } }),
        ).toBeFalse();
        expect(
            validateMessage({ type: "sync", actor, target, object: { tokenOnly: true } }),
        ).toBeTrue();
        expect(
            validateMessage({
                type: "sync",
                actor,
                target,
                object: { tokenOnly: true, syncToken: "t1" },
            }),
        ).toBeFalse();
        expect(
            validateMessage({ type: "sync", actor, target, object: { tokenOnly: false } }),
        ).toBeFalse();
        expect(
            validateMessage({ type: "sync", actor, target, object: { type: "task" } }),
        ).toBeFalse();
        expect(validateMessage({ type: "sync", actor })).toBeFalse();
    });

    it("accepts a fetched all-day series whose UNTIL is a date", () => {
        const validateUpdate = formatted.compile({
            allOf: [
                { type: "object", ...PlatformCalDavSchema.messages },
                PlatformCalDavSchema.messageConstraints,
            ],
        });
        const item = parseICalendar(
            [
                "BEGIN:VCALENDAR",
                "BEGIN:VEVENT",
                "UID:trip-1",
                "SUMMARY:Trip",
                "DTSTART;VALUE=DATE:20260105",
                "DTEND;VALUE=DATE:20260106",
                "RRULE:FREQ=WEEKLY;WKST=SU;UNTIL=20260330;BYDAY=MO,WE,FR",
                "END:VEVENT",
                "END:VCALENDAR",
                "",
            ].join("\r\n"),
            "https://calendar.example/cal/trip.ics",
            '"1"',
        );
        expect(item.recurrence?.until).toBe("2026-03-30");
        expect(
            validateResponse({
                "@context": [
                    "https://sockethub.org/ns/context/platform/caldav/v1.jsonld",
                ],
                type: "collection",
                summary: "CalDAV items",
                totalItems: 1,
                items: [item],
            }),
        ).toBeTrue();
        expect(
            validateUpdate({
                type: "update",
                actor,
                target: {
                    id: "https://calendar.example/cal/",
                    type: "calendar",
                },
                object: { ...item, name: "School run" },
            }),
        ).toBeTrue();
        expect(
            formatted.compile(PlatformCalDavSchema.messages.properties.object)({
                type: "event",
                name: "Trip",
                startTime: "2026-01-05",
                allDay: true,
                recurrence: { frequency: "weekly", until: "March 30" },
            }),
        ).toBeFalse();
    });
});

it("accepts an update of a fetched event that uses standard attendee roles and lowercase weekdays", () => {
    const item = parseICalendar(
        [
            "BEGIN:VCALENDAR",
            "BEGIN:VEVENT",
            "UID:meet-1",
            "SUMMARY:Standup",
            "DTSTART:20260803T130000Z",
            "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED;RSVP=TRUE:mailto:bob@example.com",
            "RRULE:FREQ=WEEKLY;BYDAY=mo,tu",
            "END:VEVENT",
            "END:VCALENDAR",
            "",
        ].join("\r\n"),
        "https://calendar.example/cal/meet.ics",
        '"1"',
    );
    expect(
        validateMessage({
            type: "update",
            actor,
            target: { id: "https://calendar.example/cal/", type: "calendar" },
            object: { ...item, name: "Daily sync" },
        }),
    ).toBeTrue();
});

it("validates recurrence weekStart as an unnumbered weekday", () => {
    for (const weekStart of ["MO", "TU", "WE", "TH", "FR", "SA", "SU", "1MO", "Sunday", ""]) {
        expect(validateObject({ type: "event", name: "Weeks", startTime: "2026-08-03T09:00:00Z", recurrence: { frequency: "weekly", weekStart } })).toBe(/^(MO|TU|WE|TH|FR|SA|SU)$/.test(weekStart));
    }
});

describe("read-only recurrence fields", () => {
    const id = "https://calendar.example/cal/series.ics";
    const event = parseICalendar([
        "BEGIN:VEVENT", "UID:event", "SUMMARY:Meeting",
        "DTSTART;TZID=Europe/Paris:20260803T090000",
        "EXDATE:20260810T070000Z", "RDATE;TZID=Europe/Paris:20260811T090000",
        "END:VEVENT", "BEGIN:VEVENT", "UID:event",
        "RECURRENCE-ID;TZID=Europe/Paris:20260817T090000",
        "DTSTART;TZID=Europe/Paris:20260817T140000", "END:VEVENT",
        "BEGIN:VEVENT", "UID:event", "RECURRENCE-ID;RANGE=THISANDFUTURE:20260824T070000Z",
        "STATUS:CANCELLED", "END:VEVENT",
    ].join("\n"), id);
    const task = parseICalendar([
        "BEGIN:VTODO", "UID:task", "SUMMARY:Report", "END:VTODO",
        "BEGIN:VTODO", "UID:task", "RECURRENCE-ID;VALUE=DATE:20260817",
        "DUE;VALUE=DATE:20260818", "STATUS:IN-PROCESS", "END:VTODO",
    ].join("\n"), "https://calendar.example/cal/task.ics");
    const collection = (...items: unknown[]) => ({
        "@context": [], type: "collection", totalItems: items.length, items,
    });

    it("validates parsed event and task exceptions in query and sync results", () => {
        expect(event.overrides).toHaveLength(2);
        expect(task.overrides).toHaveLength(1);
        expect(validateResponse(collection(event, task))).toBeTrue();
        expect(validateResponse({
            ...collection(event, task), removed: [], truncated: false, syncToken: "next",
        })).toBeTrue();
    });

    it("aligns nominal-day ends with added dates on query and sync", () => {
        const item = parseICalendar([
            "BEGIN:VEVENT", "UID:event", "SUMMARY:Trip", "DTSTART;TZID=Europe/Paris:20260101T090000",
            "DURATION:P1D", "RDATE;TZID=Europe/Paris:20260328T090000,bad,20261024T090000",
            "RDATE:99991231T090000Z", "END:VEVENT",
        ].join("\n"), id);
        expect(item.recurrenceDateEnds).toEqual(["2026-03-29T07:00:00Z", "2026-10-25T08:00:00Z", null]);
        expect(item.recurrenceDates).toHaveLength(3);
        expect(validateResponse(collection(item))).toBeTrue();
        expect(validateResponse({ ...collection(item), removed: [], truncated: false, syncToken: "t" })).toBeTrue();
        expect(validateResponse(collection({ ...item, recurrenceDateEnds: ["bad"] }))).toBeFalse();
        expect(event.recurrenceDateEnds).toBeUndefined();
    });

    it("accepts a completed task read without completedTime", () => {
        const item = parseICalendar(
            [
                "BEGIN:VCALENDAR",
                "BEGIN:VTODO",
                "UID:done",
                "SUMMARY:Ship",
                "STATUS:COMPLETED",
                "END:VTODO",
                "END:VCALENDAR",
                "",
            ].join("\r\n"),
            "https://calendar.example/cal/done.ics",
            '"1"',
        );
        expect(item).toMatchObject({ status: "completed", name: "Ship" });
        expect(item.completedTime).toBeUndefined();
        expect(validateResponse(collection(item))).toBeTrue();
        expect(
            validateResponse({
                ...collection(item),
                removed: [],
                truncated: false,
                syncToken: "next",
            }),
        ).toBeTrue();
    });

    it("accepts override text longer than the input limits", () => {
        const recurrenceId = "2026-08-17";
        const override = {
            recurrenceId,
            name: "n".repeat(4097),
            content: "c".repeat(65537),
            location: "l".repeat(4097),
            timeZone: "z".repeat(256),
        };
        expect(validateResponse(collection({ ...event, overrides: [override] }))).toBeTrue();
    });

    it("rejects invalid dates, unknown fields and incompatible overrides", () => {
        const recurrenceId = "2026-08-17";
        for (const override of [
            { status: "cancelled" }, { recurrenceId: "2026-02-30" },
            { recurrenceId, startTime: "2026-08-17T25:30:00" },
            { recurrenceId: "2026-02-29T09:00:00" },
            { recurrenceId, status: "completed" }, { recurrenceId, id },
            { recurrenceId, due: recurrenceId }, { recurrenceId, overrides: [] },
            { recurrenceId, range: "thisandprior" },
        ]) {
            expect(validateResponse(collection({ ...event, overrides: [override] }))).toBeFalse();
        }
        expect(validateResponse(collection({ ...event, exceptions: ["bad"] }))).toBeFalse();
        expect(validateResponse(collection({ ...task, recurrenceDates: ["bad"] }))).toBeFalse();
        expect(validateResponse(collection({
            ...task, overrides: [{ recurrenceId, status: "confirmed" }],
        }))).toBeFalse();
    });

    it("rejects each read-only field on create and update", () => {
        const target = { type: "calendar", id: "https://calendar.example/cal/" };
        const object = { type: "event", name: "Review", id, uid: "event", etag: "1", startTime: "2026-08-03T09:00:00Z" };
        for (const type of ["create", "update"]) {
            expect(validateMessage({ type, actor, target, object })).toBeTrue();
            for (const field of ["exceptions", "recurrenceDates", "recurrenceDateEnds", "overrides"] as const) {
                expect(validateMessage({
                    type, actor, target, object: { ...object, [field]: event[field] ?? ["2026-08-12"] },
                })).toBeFalse();
            }
        }
    });
});
