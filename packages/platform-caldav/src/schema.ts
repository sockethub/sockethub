import packageJson from "../package.json" with { type: "json" };

const actor = {
    type: "object",
    required: ["id", "type"],
    additionalProperties: false,
    properties: {
        id: { type: "string", minLength: 1, maxLength: 1024 },
        type: { enum: ["person"] },
    },
};
const target = {
    type: "object",
    required: ["id", "type"],
    additionalProperties: false,
    properties: {
        id: { type: "string", format: "uri", maxLength: 4096 },
        type: { enum: ["calendar"] },
    },
};
// A published iCalendar (.ics) file read without CalDAV credentials.
const feedTarget = {
    type: "object",
    required: ["id", "type"],
    additionalProperties: false,
    properties: {
        id: {
            type: "string",
            format: "uri",
            pattern: "^(?:https?|webcal)://",
            maxLength: 4096,
        },
        type: { enum: ["feed"] },
    },
};
const person = {
    type: "object",
    required: ["email"],
    additionalProperties: false,
    properties: {
        email: { type: "string", format: "email", maxLength: 1024 },
        name: { type: "string", maxLength: 1024 },
        role: { enum: ["chair", "required", "optional", "non-participant"] },
        status: {
            enum: [
                "needs-action",
                "accepted",
                "declined",
                "tentative",
                "delegated",
            ],
        },
        rsvp: { type: "boolean" },
    },
};
const recurrence = {
    type: "object",
    required: ["frequency"],
    additionalProperties: false,
    properties: {
        frequency: { enum: ["daily", "weekly", "monthly", "yearly"] },
        interval: { type: "integer", minimum: 1, maximum: 999 },
        count: { type: "integer", minimum: 1, maximum: 99999 },
        // A date for an all-day event, where RFC 5545 requires a date-only
        // UNTIL, and a date-time for every other recurrence.
        until: {
            anyOf: [
                { type: "string", format: "date" },
                { type: "string", format: "date-time" },
            ],
        },
        weekStart: { enum: ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] },
        byDay: {
            type: "array",
            uniqueItems: true,
            maxItems: 31,
            items: {
                type: "string",
                pattern: "^(?:[+-]?[1-5])?(?:MO|TU|WE|TH|FR|SA|SU)$",
            },
        },
        byMonthDay: {
            type: "array",
            uniqueItems: true,
            maxItems: 62,
            items: {
                type: "integer",
                minimum: -31,
                maximum: 31,
                not: { const: 0 },
            },
        },
    },
    not: { required: ["count", "until"] },
};
const reminder = {
    type: "object",
    required: ["trigger"],
    additionalProperties: false,
    properties: {
        trigger: { type: "string", minLength: 2, maxLength: 64 },
        action: { enum: ["display", "email"] },
        description: { type: "string", maxLength: 4096 },
        recipients: {
            type: "array",
            minItems: 1,
            maxItems: 100,
            items: { type: "string", format: "email" },
        },
    },
};
const attachment = {
    type: "object",
    additionalProperties: false,
    properties: {
        url: { type: "string", format: "uri", maxLength: 4096 },
        data: { type: "string", maxLength: 1048576 },
        mediaType: { type: "string", maxLength: 255 },
        filename: { type: "string", maxLength: 1024 },
    },
    oneOf: [{ required: ["url"] }, { required: ["data"] }],
};
const shared = {
    id: { type: "string", format: "uri", maxLength: 4096 },
    etag: { type: "string", minLength: 1, maxLength: 1024 },
    uid: { type: "string", minLength: 1, maxLength: 255 },
    sequence: { type: "integer", minimum: 0, maximum: 2147483647 },
    name: { type: "string", minLength: 1, maxLength: 4096 },
    content: { type: "string", maxLength: 65536 },
    location: { type: "string", maxLength: 4096 },
    url: { type: "string", format: "uri", maxLength: 4096 },
    timeZone: { type: "string", minLength: 1, maxLength: 255 },
    recurrence,
    organizer: person,
    attendees: { type: "array", maxItems: 1000, items: person },
    reminders: { type: "array", maxItems: 100, items: reminder },
    attachments: { type: "array", maxItems: 100, items: attachment },
    // Output only; accepted on input so a client can send back a fetched item.
    updateSupported: { type: "boolean" },
    created: { type: "string", format: "date-time" },
    lastModified: { type: "string", format: "date-time" },
};
const eventObject = {
    type: "object",
    required: ["type", "name", "startTime"],
    additionalProperties: false,
    properties: {
        ...shared,
        type: { enum: ["event"] },
        startTime: { type: "string", minLength: 10, maxLength: 64 },
        endTime: { type: "string", minLength: 10, maxLength: 64 },
        allDay: { type: "boolean", default: false },
        status: { enum: ["tentative", "confirmed", "cancelled"] },
    },
};
const taskObject = {
    type: "object",
    required: ["type", "name"],
    additionalProperties: false,
    properties: {
        ...shared,
        type: { enum: ["task"] },
        startTime: { type: "string", minLength: 10, maxLength: 64 },
        due: { type: "string", minLength: 10, maxLength: 64 },
        allDay: { type: "boolean", default: false },
        status: {
            enum: ["needs-action", "in-process", "completed", "cancelled"],
        },
        completedTime: { type: "string", format: "date-time" },
        percentComplete: { type: "integer", minimum: 0, maximum: 100 },
    },
    allOf: [
        {
            if: {
                properties: { status: { const: "completed" } },
                required: ["status"],
            },
            // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword
            then: { required: ["completedTime"] },
        },
        {
            if: { required: ["completedTime"] },
            // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword
            then: {
                properties: { status: { const: "completed" } },
                required: ["status"],
            },
        },
    ],
};
const deleteObject = {
    type: "object",
    required: ["id", "type", "etag"],
    additionalProperties: false,
    properties: {
        id: shared.id,
        type: { enum: ["event", "task"] },
        etag: shared.etag,
    },
};
const queryObject = {
    type: "object",
    additionalProperties: false,
    properties: {
        type: { enum: ["event", "task"] },
        startTime: { type: "string", format: "date-time" },
        endTime: { type: "string", format: "date-time" },
    },
};
const syncToken = { type: "string", minLength: 1, maxLength: 4096 };
// `tokenOnly` asks for the current token without listing any items.
const syncObject = {
    type: "object",
    additionalProperties: false,
    properties: {
        syncToken,
        pageSize: {
            type: "integer",
            minimum: 1,
            maximum: Number.MAX_SAFE_INTEGER,
        },
        tokenOnly: { const: true },
    },
    not: { required: ["tokenOnly"], minProperties: 2 },
};
const calendarItem = { oneOf: [eventObject, taskObject] };
// AJV's date-time format requires a zone. Validate floating times separately.
const localDate =
    "(?:\\d{4}-(?:(?:0[13578]|1[02])-31|" +
    "(?:0[13-9]|1[0-2])-(?:29|30)|" +
    "(?:0[1-9]|1[0-2])-(?:0[1-9]|1\\d|2[0-8]))|" +
    "(?:\\d{2}(?:0[48]|[2468][048]|[13579][26])|(?:[02468][048]|[13579][26])00)-02-29)";
const occurrenceDate = {
    type: "string",
    anyOf: [
        { format: "date", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
        {
            format: "date-time",
            pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}Z$",
        },
        { pattern: `^${localDate}T(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d$` },
    ],
};
const occurrenceDates = { type: "array", items: occurrenceDate };
// Overrides are output only and copy text from detached components as the
// server stored it, so they carry no input length limits. A limit here would
// drop the whole query or sync collection over one long DESCRIPTION.
const overrideFields = {
    recurrenceId: occurrenceDate,
    range: { type: "string", enum: ["thisandfuture"] },
    startTime: occurrenceDate,
    allDay: { type: "boolean" },
    timeZone: { type: "string", minLength: 1 },
    name: { type: "string", minLength: 1 },
    content: { type: "string" },
    location: { type: "string" },
};
function exceptionFields(properties: Record<string, unknown>) {
    return {
        exceptions: occurrenceDates,
        recurrenceDates: occurrenceDates,
        recurrenceDateEnds: {
            type: "array",
            items: { anyOf: [occurrenceDate, { type: "null" }] },
        },
        overrides: {
            type: "array",
            items: {
                type: "object",
                required: ["recurrenceId"],
                additionalProperties: false,
                properties: { ...overrideFields, ...properties },
            },
        },
    };
}
// Reads copy stored calendar text as-is. Input limits on those fields would
// drop the whole query or sync collection over one long SUMMARY or DESCRIPTION.
const responseShared = {
    ...shared,
    uid: { type: "string", minLength: 1 },
    name: { type: "string", minLength: 1 },
    content: { type: "string" },
    location: { type: "string" },
    timeZone: { type: "string", minLength: 1 },
};
// RFC 5545 makes COMPLETED optional even when STATUS is COMPLETED. Requiring
// completedTime on reads would drop the whole collection for that task.
const responseTaskObject = {
    ...taskObject,
    properties: {
        ...taskObject.properties,
        ...responseShared,
    },
    allOf: [
        {
            if: { required: ["completedTime"] },
            // biome-ignore lint/suspicious/noThenProperty: JSON Schema conditional keyword
            then: {
                properties: { status: { const: "completed" } },
                required: ["status"],
            },
        },
    ],
};
const responseItem = {
    oneOf: [
        {
            ...eventObject,
            properties: {
                ...eventObject.properties,
                ...responseShared,
                ...exceptionFields({
                    endTime: occurrenceDate,
                    status: eventObject.properties.status,
                }),
            },
        },
        {
            ...responseTaskObject,
            properties: {
                ...responseTaskObject.properties,
                ...exceptionFields({
                    due: occurrenceDate,
                    status: taskObject.properties.status,
                }),
            },
        },
    ],
};
const mutationObject = {
    type: "object",
    required: ["id", "type"],
    additionalProperties: false,
    properties: {
        id: shared.id,
        type: { enum: ["event", "task"] },
        uid: shared.uid,
        etag: shared.etag,
    },
};

export const PlatformCalDavSchema = {
    name: "caldav",
    version: packageJson.version,
    contextUrl: "https://sockethub.org/ns/context/platform/caldav/v1.jsonld",
    contextVersion: "1",
    schemaVersion: "1",
    messages: {
        required: ["type", "actor"],
        properties: {
            type: {
                type: "string",
                enum: [
                    "fetch",
                    "read",
                    "query",
                    "sync",
                    "create",
                    "update",
                    "delete",
                ],
            },
            actor,
            target: { oneOf: [target, feedTarget] },
            object: {
                oneOf: [
                    eventObject,
                    taskObject,
                    deleteObject,
                    queryObject,
                    // An empty sync object already matches queryObject.
                    { ...syncObject, minProperties: 1 },
                ],
            },
        },
    },
    messageConstraints: {
        oneOf: [
            {
                properties: { type: { const: "fetch" } },
                required: ["type", "actor"],
                not: {
                    anyOf: [{ required: ["target"] }, { required: ["object"] }],
                },
            },
            {
                properties: {
                    type: { const: "read" },
                    target: feedTarget,
                    object: queryObject,
                },
                required: ["type", "actor", "target"],
            },
            {
                properties: {
                    type: { const: "query" },
                    target,
                    object: queryObject,
                },
                required: ["type", "actor", "target"],
            },
            {
                properties: {
                    type: { const: "sync" },
                    target,
                    object: syncObject,
                },
                required: ["type", "actor", "target"],
            },
            {
                properties: {
                    type: { const: "create" },
                    target,
                    object: calendarItem,
                },
                required: ["type", "actor", "target", "object"],
            },
            {
                properties: {
                    type: { const: "update" },
                    target,
                    object: {
                        oneOf: [
                            {
                                ...eventObject,
                                required: [
                                    ...eventObject.required,
                                    "id",
                                    "etag",
                                    "uid",
                                ],
                            },
                            {
                                ...taskObject,
                                required: [
                                    ...taskObject.required,
                                    "id",
                                    "etag",
                                    "uid",
                                ],
                            },
                        ],
                    },
                },
                required: ["type", "actor", "target", "object"],
            },
            {
                properties: {
                    type: { const: "delete" },
                    target,
                    object: deleteObject,
                },
                required: ["type", "actor", "target", "object"],
            },
        ],
    },
    credentials: {
        required: ["object"],
        properties: {
            object: {
                oneOf: [
                    {
                        type: "object",
                        required: ["type", "url", "username", "password"],
                        additionalProperties: false,
                        properties: {
                            type: { enum: ["credentials"] },
                            url: {
                                type: "string",
                                format: "uri",
                                pattern: "^https?://",
                                maxLength: 4096,
                            },
                            username: {
                                type: "string",
                                minLength: 1,
                                maxLength: 1024,
                            },
                            password: {
                                type: "string",
                                minLength: 1,
                                maxLength: 4096,
                            },
                        },
                    },
                    {
                        type: "object",
                        required: ["type", "url", "token"],
                        additionalProperties: false,
                        properties: {
                            type: { enum: ["credentials"] },
                            url: {
                                type: "string",
                                format: "uri",
                                pattern: "^https?://",
                                maxLength: 4096,
                            },
                            token: {
                                type: "string",
                                minLength: 1,
                                maxLength: 8192,
                            },
                        },
                    },
                ],
            },
        },
    },
    responses: {
        oneOf: [
            {
                type: "object",
                required: ["@context", "type", "totalItems", "items"],
                additionalProperties: false,
                properties: {
                    "@context": { type: "array", items: { type: "string" } },
                    id: { type: ["string", "null"] },
                    type: { const: "collection" },
                    summary: { type: "string" },
                    totalItems: { type: "integer", minimum: 0 },
                    items: {
                        type: "array",
                        items: {
                            oneOf: [
                                responseItem,
                                {
                                    type: "object",
                                    required: [
                                        "id",
                                        "type",
                                        "name",
                                        "components",
                                    ],
                                    additionalProperties: false,
                                    properties: {
                                        id: shared.id,
                                        type: { const: "calendar" },
                                        name: { type: "string" },
                                        color: {
                                            type: "string",
                                            maxLength: 64,
                                        },
                                        components: {
                                            type: "array",
                                            uniqueItems: true,
                                            items: { enum: ["event", "task"] },
                                        },
                                    },
                                },
                            ],
                        },
                    },
                },
            },
            {
                type: "object",
                required: [
                    "@context",
                    "type",
                    "totalItems",
                    "items",
                    "removed",
                    "syncToken",
                    "truncated",
                ],
                additionalProperties: false,
                properties: {
                    "@context": { type: "array", items: { type: "string" } },
                    id: { type: ["string", "null"] },
                    type: { const: "collection" },
                    summary: { type: "string" },
                    totalItems: { type: "integer", minimum: 0 },
                    items: { type: "array", items: responseItem },
                    removed: { type: "array", items: shared.id },
                    syncToken,
                    truncated: { type: "boolean" },
                },
            },
            {
                type: "object",
                required: ["@context", "type", "actor", "target", "object"],
                additionalProperties: false,
                properties: {
                    "@context": { type: "array", items: { type: "string" } },
                    id: { type: "string" },
                    type: { enum: ["create", "update", "delete"] },
                    actor,
                    target,
                    object: mutationObject,
                },
            },
        ],
    },
};
