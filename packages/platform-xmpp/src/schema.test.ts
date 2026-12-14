import { describe, expect, test } from "bun:test";
import Ajv from "ajv";
import { validatePlatformSchema } from "@sockethub/schemas";

import { PlatformSchema } from "./schema.js";

const ajv = new Ajv({ strictTypes: false });
const validate = ajv.compile(PlatformSchema.credentials);
const validateMessages = ajv.compile(PlatformSchema.messages);

const base = {
    actor: { id: "user@jabber.net", type: "person" },
    object: {
        type: "credentials",
        userAddress: "user@jabber.net",
        resource: "home",
    },
};

function withObject(extra: Record<string, unknown>) {
    return { ...base, object: { ...base.object, ...extra } };
}

describe("PlatformSchema.credentials", () => {
    test("is a valid Sockethub platform schema", () => {
        expect(validatePlatformSchema(PlatformSchema)).toBe("");
    });

    test("accepts password-only credentials", () => {
        expect(validate(withObject({ password: "hunter2" }))).toBe(true);
    });

    test("rejects credentials without a password", () => {
        expect(validate(base)).toBe(false);
    });
});

describe("PlatformSchema.messages", () => {
    test("accepts a MAM history query from the most recent page", () => {
        expect(
            validateMessages({
                type: "query",
                object: { type: "mam", before: true, max: 20 },
            }),
        ).toBe(true);
    });

    test("accepts a MAM query bounded by an RSM id", () => {
        expect(
            validateMessages({
                type: "query",
                object: { type: "mam", before: "arch-1" },
            }),
        ).toBe(true);
    });

    test("rejects a MAM query with an unknown field", () => {
        expect(
            validateMessages({
                type: "query",
                object: { type: "mam", bogus: 1 },
            }),
        ).toBe(false);
    });

    test("rejects an empty MAM with field", () => {
        expect(
            validateMessages({
                type: "query",
                object: { type: "mam", with: "" },
            }),
        ).toBe(false);
    });

    test("rejects a resource-only MAM with field", () => {
        expect(
            validateMessages({
                type: "query",
                object: { type: "mam", with: "/res" },
            }),
        ).toBe(false);
    });

    test("rejects a with with a localpart but no domain", () => {
        for (const value of ["user@", "user@/nick", "@x"]) {
            expect(
                validateMessages({
                    type: "query",
                    object: { type: "mam", with: value },
                }),
            ).toBe(false);
        }
    });

    test("accepts a peer JID and a MUC occupant filter as with", () => {
        expect(
            validateMessages({
                type: "query",
                object: { type: "mam", with: "user@example.org" },
            }),
        ).toBe(true);
        expect(
            validateMessages({
                type: "query",
                object: { type: "mam", with: "partyroom@jabber.net/ms tut" },
            }),
        ).toBe(true);
    });

    test("accepts a localpart-less component/gateway JID as with", () => {
        expect(
            validateMessages({
                type: "query",
                object: { type: "mam", with: "conference.example.org" },
            }),
        ).toBe(true);
    });

    test("accepts a MAM query with a correlation queryId", () => {
        expect(
            validateMessages({
                type: "query",
                object: { type: "mam", queryId: "tok-1" },
            }),
        ).toBe(true);
    });

    test("accepts a join with a history option", () => {
        expect(
            validateMessages({
                type: "join",
                object: { type: "join", history: false },
            }),
        ).toBe(true);
    });

    test("accepts a join without options", () => {
        expect(validateMessages({ type: "join" })).toBe(true);
    });

    test("rejects a join with an unknown field", () => {
        expect(
            validateMessages({
                type: "join",
                object: { type: "join", bogus: 1 },
            }),
        ).toBe(false);
    });
    test("accepts a displayed publish", () => {
        expect(
            validateMessages({
                type: "update",
                object: { type: "displayed", stanzaId: "sid-1", publishOptions: true },
            }),
        ).toBe(true);
    });

    test("accepts a displayed publish naming a group chat", () => {
        expect(
            validateMessages({
                type: "update",
                object: {
                    type: "displayed",
                    stanzaId: "sid-1",
                    room: "room@conference.example.org",
                    publishOptions: true,
                },
            }),
        ).toBe(true);
    });

    test("accepts a displayed catch-up query", () => {
        expect(
            validateMessages({ type: "query", object: { type: "displayed" } }),
        ).toBe(true);
    });

    test("rejects a displayed request with an unknown field", () => {
        expect(
            validateMessages({
                type: "update",
                object: { type: "displayed", bogus: 1 },
            }),
        ).toBe(false);
    });

    test("accepts a server-info query", () => {
        expect(
            validateMessages({ type: "query", object: { type: "server-info" } }),
        ).toBe(true);
    });
});
