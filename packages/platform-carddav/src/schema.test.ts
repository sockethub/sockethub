import { describe, expect, it } from "bun:test";
import {
    addPlatformContext,
    addPlatformSchema,
    buildCanonicalContext,
    validateActivityStream,
    validatePlatformSchema,
} from "@sockethub/schemas";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import { omitInvalidFields } from "./readable.js";
import { PlatformCardDavSchema } from "./schema.js";
import { parseVCard } from "./vcard.js";

const ajv = new Ajv({ strict: false, allErrors: true });
const validateObject = ajv.compile(
    PlatformCardDavSchema.messages.properties.object,
);
const formatted = new Ajv({ strict: false, allErrors: true });
addFormats(formatted);
const validateResponse = formatted.compile(PlatformCardDavSchema.responses);

describe("CardDAV schema", () => {
    it("is a valid platform schema", () => {
        expect(validatePlatformSchema(PlatformCardDavSchema)).toBe("");
    });

    it("rejects content-line injection and client preservation data", () => {
        for (const object of [
            {
                type: "person",
                name: "Alice",
                photoUrls: ["https://example.test/a\r\nX-INJECT:1"],
            },
            {
                type: "person",
                name: "Alice",
                birthday: "2000-01-01\nX-INJECT:1",
            },
            {
                type: "person",
                name: "Alice",
                emails: [
                    {
                        value: "alice@example.test",
                        types: ["work;PREF=1"],
                    },
                ],
            },
            {
                type: "person",
                name: "Alice",
                preservedProperties: [{ raw: "X-CLIENT:not-accepted" }],
            },
        ]) {
            expect(validateObject(object)).toBeFalse();
        }
    });

    it("accepts complete activities through the shared and platform schemas", () => {
        addPlatformContext("carddav", PlatformCardDavSchema.contextUrl);
        addPlatformSchema(PlatformCardDavSchema.messages, "carddav/messages");
        const actor = { id: "carddav:alice", type: "person" };
        const target = {
            id: "https://contacts.example/addressbooks/alice/personal/",
            type: "addressBook",
        };
        const contact = { type: "person", name: "Alice" };
        const activities = [
            { type: "fetch", actor },
            {
                type: "query",
                actor,
                target,
                object: { type: "contactQuery", text: "Alice" },
            },
            { type: "create", actor, target, object: contact },
            {
                type: "update",
                actor,
                target,
                object: {
                    ...contact,
                    id: `${target.id}alice.vcf`,
                    uid: "alice",
                    etag: '"one"',
                },
            },
            {
                type: "delete",
                actor,
                target,
                object: {
                    type: "person",
                    id: `${target.id}alice.vcf`,
                    etag: '"one"',
                },
            },
        ];

        for (const activity of activities) {
            expect(
                validateActivityStream({
                    "@context": buildCanonicalContext("carddav"),
                    ...activity,
                }),
            ).toBe("");
        }
    });

    it("accepts sync with or without a token", () => {
        const validateMessage = ajv.compile({
            allOf: [
                { type: "object", ...PlatformCardDavSchema.messages },
                PlatformCardDavSchema.messageConstraints,
            ],
        });
        const actor = { id: "carddav:alice", type: "person" };
        const target = { id: "https://contacts.example/books/alice/", type: "addressBook" };
        expect(validateMessage({ type: "sync", actor, target })).toBeTrue();
        expect(
            validateMessage({ type: "sync", actor, target, object: { syncToken: "t1" } }),
        ).toBeTrue();
        expect(
            validateMessage({ type: "sync", actor, target, object: { text: "a" } }),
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
    });

    const collection = (...items: unknown[]) => ({
        "@context": [],
        type: "collection",
        totalItems: items.length,
        items,
    });
    const read = (...lines: string[]) =>
        omitInvalidFields(
            parseVCard(
                [
                    "BEGIN:VCARD",
                    "VERSION:3.0",
                    "UID:odd",
                    "FN:Odd",
                    ...lines,
                    "END:VCARD",
                    "",
                ].join("\r\n"),
                "https://contacts.example/odd.vcf",
                '"1"',
            ),
        );

    it("accepts stored text longer than the write limits", () => {
        const item = read(`NOTE:${"n".repeat(65537)}`);
        expect(item.note).toHaveLength(65537);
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

    // The server drops the whole collection when one value is invalid.
    for (const [field, line] of [
        ["emails", "EMAIL:"],
        ["telephones", "TEL:"],
        ["photoUrls", "PHOTO;VALUE=URI:HTTP://example.test/a.jpg"],
        ["photoUrls", "PHOTO;VALUE=URI:https://example.test/a b.jpg"],
        ["birthday", "BDAY:x"],
        ["emails", "EMAIL;TYPE=work_home:a@example.test"],
    ] as const) {
        it(`omits ${field} the response schema rejects: ${line}`, () => {
            const item = read(line);
            expect(item).not.toHaveProperty(field);
            expect(item.name).toBe("Odd");
            expect(validateResponse(collection(item))).toBeTrue();
        });
    }

    it("keeps the valid emails next to an empty one", () => {
        const item = read("EMAIL:", "EMAIL:bob@example.test");
        expect(item.emails).toEqual([{ value: "bob@example.test" }]);
        expect(validateResponse(collection(item))).toBeTrue();
    });
});
