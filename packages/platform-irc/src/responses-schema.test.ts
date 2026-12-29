import { describe, expect, it } from "bun:test";
import {
    addPlatformContext,
    addPlatformSchema,
    buildCanonicalContext,
    validateActivityStream,
    validateActivityStreamResponse,
} from "@sockethub/schemas";
// Canonical irc2as translation outputs — the messages the irc platform emits.
import { IrcToActivityStreams } from "../../irc2as/src/index.js";
import { TestData } from "../../irc2as/src/index.test.data.js";
import { PlatformIrcSchema } from "./schema.js";

addPlatformSchema(PlatformIrcSchema.responses, "irc/responses");
addPlatformSchema(PlatformIrcSchema.messages, "irc/messages");
addPlatformContext("irc", PlatformIrcSchema.contextUrl);

const CTX = [PlatformIrcSchema.contextUrl];
const FULL_CTX = buildCanonicalContext(PlatformIrcSchema.contextUrl);

describe("irc responses schema", () => {
    for (const [index, stream] of (
        TestData as Array<Record<string, unknown>>
    ).entries()) {
        if (!stream || typeof stream.type !== "string") {
            continue;
        }
        it(`accepts irc2as output #${index} (${stream.type})`, () => {
            // biome-ignore lint/suspicious/noExplicitAny: fixture
            expect(validateActivityStreamResponse(stream as any)).toEqual("");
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

    it("accepts a channel list that omitted unsupported CHANTYPES rows", () => {
        const irc2as = new IrcToActivityStreams({
            server: "irc.example.net",
            contexts: FULL_CTX,
        });
        let listed: Record<string, unknown> | undefined;
        irc2as.events.on("incoming", (stream: Record<string, unknown>) => {
            listed = stream;
        });
        irc2as.input(":irc.example.net 322 alice #general 4 Welcome");
        irc2as.input(":irc.example.net 322 alice +modeless 1 :no modes");
        irc2as.input(":irc.example.net 323 alice :End of /LIST");
        expect(listed?.object).toEqual({
            type: "channels",
            items: [
                {
                    type: "room",
                    id: "#general@irc.example.net",
                    name: "#general",
                    members: 4,
                    summary: "Welcome",
                },
            ],
        });
        expect(
            validateActivityStreamResponse(
                // biome-ignore lint/suspicious/noExplicitAny: parser output
                listed as any,
            ),
        ).toEqual("");
    });

    it("rejects a channel list when a row is missing required fields", () => {
        expect(
            validateActivityStreamResponse({
                "@context": FULL_CTX,
                type: "query",
                actor: {
                    type: "service",
                    id: "irc.example.net",
                    name: "irc.example.net",
                },
                object: {
                    type: "channels",
                    items: [
                        {
                            type: "room",
                            id: "#general@irc.example.net",
                            name: "#general",
                            members: 4,
                            summary: "Welcome",
                        },
                        {
                            type: "room",
                            id: "#other@irc.example.net",
                            name: "#other",
                        },
                    ],
                },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).not.toEqual("");
    });

    it("accepts a disconnect that closed the connection for all sessions", () => {
        expect(
            validateActivityStreamResponse({
                "@context": CTX,
                type: "disconnect",
                actor: { id: "a@b", type: "person", name: "a" },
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
                target: { id: "#x@localhost", type: "room" },
                object: { type: "message", content: "x", bogus: "y" },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).not.toEqual("");
    });
});

describe("irc messages (inbound) object validation", () => {
    it("accepts a real inbound send (message object)", () => {
        expect(
            validateActivityStream({
                "@context": FULL_CTX,
                type: "send",
                actor: { id: "u@localhost", type: "person" },
                target: { id: "#room@localhost", type: "room" },
                object: { type: "message", content: "har dee dar" },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).toEqual("");
    });

    it("accepts an inbound update (topic object)", () => {
        expect(
            validateActivityStream({
                "@context": FULL_CTX,
                type: "update",
                actor: { id: "u@localhost", type: "person" },
                target: { id: "#room@localhost", type: "room" },
                object: { type: "topic", content: "new topic" },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).toEqual("");
    });

    it("accepts an inbound disconnect for all sessions", () => {
        expect(
            validateActivityStream({
                "@context": FULL_CTX,
                type: "disconnect",
                actor: { id: "u@localhost", type: "person" },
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
                actor: { id: "u@localhost", type: "person" },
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
                actor: { id: "u@localhost", type: "person" },
                target: { id: "#room@localhost", type: "room" },
                object: { type: "message", content: "hi", bogus: "x" },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).not.toEqual("");
    });

    it("rejects a room target that is not server-qualified", () => {
        expect(
            validateActivityStream({
                "@context": FULL_CTX,
                type: "join",
                actor: { id: "u@localhost", type: "person" },
                target: { id: "bare", type: "room" },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).not.toEqual("");
    });

    it("accepts room targets with RFC 2811 channel prefixes", () => {
        for (const id of [
            "&local@localhost",
            "+modeless@localhost",
            "!ABCDESecret@localhost",
        ]) {
            expect(
                validateActivityStream({
                    "@context": FULL_CTX,
                    type: "join",
                    actor: { id: "u@localhost", type: "person" },
                    target: { id, type: "room" },
                    // biome-ignore lint/suspicious/noExplicitAny: test
                } as any),
            ).toEqual("");
        }
    });

    it("rejects a room target with an unknown channel prefix", () => {
        expect(
            validateActivityStream({
                "@context": FULL_CTX,
                type: "join",
                actor: { id: "u@localhost", type: "person" },
                target: { id: "$room@localhost", type: "room" },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).not.toEqual("");
    });

    it("accepts an irc2as room response for a non-# channel", () => {
        const irc2as = new IrcToActivityStreams({
            server: "irc.example.net",
            contexts: FULL_CTX,
        });
        let message: Record<string, unknown> | undefined;
        irc2as.events.on("incoming", (stream: Record<string, unknown>) => {
            message = stream;
        });
        irc2as.input(":alice!user@example.test PRIVMSG &local :hello");
        expect(message?.target).toEqual({
            type: "room",
            id: "&local@irc.example.net",
            name: "&local",
        });
        expect(
            validateActivityStreamResponse(
                // biome-ignore lint/suspicious/noExplicitAny: parser output
                message as any,
            ),
        ).toEqual("");
    });

    it("rejects a room target without a channel prefix", () => {
        expect(
            validateActivityStream({
                "@context": FULL_CTX,
                type: "join",
                actor: { id: "u@localhost", type: "person" },
                target: { id: "room@localhost", type: "room" },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).not.toEqual("");
    });

    it("accepts a room target with multiple leading '#' sigils", () => {
        expect(
            validateActivityStream({
                "@context": FULL_CTX,
                type: "join",
                actor: { id: "u@localhost", type: "person" },
                target: { id: "##room@localhost", type: "room" },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).toEqual("");
    });

    it("accepts a person (PM) target without room qualification", () => {
        expect(
            validateActivityStream({
                "@context": FULL_CTX,
                type: "send",
                actor: { id: "u@localhost", type: "person" },
                target: { id: "friend@localhost", type: "person" },
                object: { type: "message", content: "hi" },
                // biome-ignore lint/suspicious/noExplicitAny: test
            } as any),
        ).toEqual("");
    });
});
