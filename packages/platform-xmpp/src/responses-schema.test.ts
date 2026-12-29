import { describe, expect, it } from "bun:test";
import {
    addPlatformContext,
    addPlatformSchema,
    buildCanonicalContext,
    validateActivityStream,
    validateActivityStreamResponse,
} from "@sockethub/schemas";
import { stanzas } from "./incoming-handlers.test.data.js";
import { PlatformSchema } from "./schema.js";

addPlatformSchema(PlatformSchema.responses, "xmpp/responses");
addPlatformSchema(PlatformSchema.messages, "xmpp/messages");
addPlatformContext("xmpp", PlatformSchema.contextUrl);

const CTX = [PlatformSchema.contextUrl];
const FULL_CTX = buildCanonicalContext(PlatformSchema.contextUrl);

describe("xmpp responses schema", () => {
    // Every message the incoming handlers emit (the expected `asobject` in the
    // fixtures) must satisfy the strict outbound schema.
    for (const [name, , asobject] of stanzas) {
        if (!asobject || typeof asobject.type !== "string") {
            continue;
        }
        it(`accepts emitted message: ${name}`, () => {
            // biome-ignore lint/suspicious/noExplicitAny: fixture
            expect(validateActivityStreamResponse(asobject as any)).toEqual("");
        });
    }

    it("rejects an unknown message type", () => {
        expect(
            validateActivityStreamResponse({
                "@context": CTX,
                type: "bogus",
                actor: { id: "a@b", type: "person" },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).not.toEqual("");
    });

    it("accepts a disconnect that closed the connection for all sessions", () => {
        expect(
            validateActivityStreamResponse({
                "@context": CTX,
                type: "disconnect",
                actor: { id: "a@b/web", type: "person" },
                object: { type: "disconnect", allSessions: true },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).toEqual("");
    });

    it("rejects an unknown field on a message object", () => {
        expect(
            validateActivityStreamResponse({
                "@context": CTX,
                type: "send",
                actor: { id: "a@b", type: "person" },
                object: { type: "message", content: "x", bogus: "y" },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).not.toEqual("");
    });
});

describe("xmpp messages (inbound) object validation", () => {
    it("accepts a real inbound send (message object)", () => {
        expect(
            validateActivityStream({
                "@context": FULL_CTX,
                type: "send",
                actor: { id: "u@x", type: "person" },
                target: { id: "friend@x", type: "person" },
                object: {
                    type: "message",
                    id: "m1",
                    content: "hi",
                    "xmpp:replace": { id: "m0" },
                },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).toEqual("");
    });

    it("accepts an inbound update (presence object)", () => {
        expect(
            validateActivityStream({
                "@context": FULL_CTX,
                type: "update",
                actor: { id: "u@x", type: "person" },
                object: { type: "presence", presence: "away", content: "brb" },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).toEqual("");
    });

    it("accepts an inbound disconnect for all sessions", () => {
        expect(
            validateActivityStream({
                "@context": FULL_CTX,
                type: "disconnect",
                actor: { id: "u@x/web", type: "person" },
                object: { type: "disconnect", allSessions: true },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).toEqual("");
    });

    it("rejects an inbound disconnect whose allSessions is not a boolean", () => {
        expect(
            validateActivityStream({
                "@context": FULL_CTX,
                type: "disconnect",
                actor: { id: "u@x/web", type: "person" },
                object: { type: "disconnect", allSessions: "yes" },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).not.toEqual("");
    });

    it("rejects an inbound object with an unknown field", () => {
        expect(
            validateActivityStream({
                "@context": FULL_CTX,
                type: "send",
                actor: { id: "u@x", type: "person" },
                target: { id: "friend@x", type: "person" },
                object: { type: "message", content: "hi", bogus: "x" },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).not.toEqual("");
    });
});
