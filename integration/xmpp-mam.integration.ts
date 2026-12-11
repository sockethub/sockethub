/**
 * XEP-0313 MAM integration test against a real Prosody (muc_mam enabled).
 *
 * Drives the platform directly (no Sockethub server): connect as the Prosody
 * test user, join the conference room, send a message, then page the room
 * archive and assert the round trip end to end — including the archived marker
 * (`object["xmpp:mam"]`) and the stanza-id the completion's paging refers to.
 *
 * Requires a running Prosody with the fixture TLS certificate, e.g.:
 *   bash scripts/setup-xmpp-test-tls.sh && bun run docker:start:xmpp
 * Run with:
 *   NODE_EXTRA_CA_CERTS=integration/prosody/certs/test.crt \
 *     bun test ./integration/xmpp-mam.integration.ts
 */
import { afterAll, describe, expect, test } from "bun:test";
import type { ActivityStream } from "@sockethub/schemas";

import XMPP from "../packages/platform-xmpp/src/index.js";

const XMPP_HOST = process.env.XMPP_HOST || "127.0.0.1";
const XMPP_DOMAIN = process.env.XMPP_DOMAIN || "localhost";
const XMPP_PORT = Number(process.env.XMPP_PORT || 5222);
const USER = process.env.XMPP_USER || "jimmy";
const PASS = process.env.XMPP_PASS || "passw0rd";
const RESOURCE = "SockethubMam";
const ROOM = process.env.XMPP_ROOM || "testroom@conference.prosody";

const actor = {
    id: `${USER}@${XMPP_DOMAIN}/${RESOURCE}`,
    type: "person",
    name: RESOURCE,
};

const received: ActivityStream[] = [];

function createPlatform(): XMPP {
    const xp = new XMPP({
        id: actor.id,
        log: {
            debug: () => {},
            error: () => {},
            warn: () => {},
            info: () => {},
        },
        sendToClient: (msg: ActivityStream) => {
            received.push(msg);
        },
        updateActor: async () => {},
    } as never);
    // Sockethub's CI config enables this; a direct client needs it for loopback.
    (xp.config as { allowPrivateAddresses?: boolean }).allowPrivateAddresses =
        true;
    return xp;
}

function call(
    xp: XMPP,
    method: "connect" | "join" | "send" | "query",
    job: ActivityStream,
    credentials?: unknown,
): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        const done = (err?: unknown) =>
            err ? reject(new Error(String(err))) : resolve();
        if (method === "connect") {
            xp.connect(job as never, credentials as never, done as never);
        } else {
            (xp[method] as (j: never, d: never) => void)(
                job as never,
                done as never,
            );
        }
    });
}

async function waitFor<T>(
    predicate: () => T | undefined,
    timeoutMs = 15000,
): Promise<T> {
    const start = Date.now();
    for (;;) {
        const result = predicate();
        if (result !== undefined) return result;
        if (Date.now() - start > timeoutMs) {
            throw new Error("timed out waiting for the expected activity");
        }
        await new Promise((r) => setTimeout(r, 100));
    }
}

const xp = createPlatform();

afterAll(() => {
    xp.cleanup(() => {});
});

describe("XEP-0313 MAM integration (real Prosody)", () => {
    test("joins a room, sends a message, and pages it back from the archive", async () => {
        await call(
            xp,
            "connect",
            {
                "@context": [],
                type: "connect",
                actor,
            } as ActivityStream,
            {
                actor,
                object: {
                    type: "credentials",
                    userAddress: `${USER}@${XMPP_DOMAIN}`,
                    password: PASS,
                    resource: RESOURCE,
                    server: XMPP_HOST,
                    port: XMPP_PORT,
                },
            },
        );

        await call(xp, "join", {
            "@context": [],
            type: "join",
            actor,
            target: { id: ROOM, type: "room" },
            object: { type: "join", history: false },
        } as ActivityStream);

        // Let the room finish the presence handshake before speaking.
        await new Promise((r) => setTimeout(r, 1000));

        const content = `mam-itest-${Date.now()}`;
        await call(xp, "send", {
            "@context": [],
            type: "send",
            actor,
            target: { id: ROOM, type: "room" },
            object: { type: "message", id: `itest-${Date.now()}`, content },
        } as ActivityStream);

        // Give Prosody a moment to archive the message.
        await new Promise((r) => setTimeout(r, 1000));

        received.length = 0;
        const queryId = `itest-${Date.now()}`;
        await call(xp, "query", {
            "@context": [],
            type: "query",
            actor,
            target: { id: ROOM, type: "room" },
            object: { type: "mam", max: 20, before: true, queryId },
        } as ActivityStream);

        const completion = await waitFor(() =>
            received.find(
                (m) =>
                    m.type === "query" &&
                    (m.object as { type?: string })?.type === "mam" &&
                    (m.object as { queryId?: string })?.queryId === queryId,
            ),
        );

        expect(completion.error).toBeUndefined();
        const object = completion.object as {
            complete?: boolean;
            first?: string;
        };
        // A bounded `max` page need not exhaust the archive (the room may hold
        // more than `max` messages), so accept either completion state and rely
        // on the message assertions below.
        expect(typeof object.complete).toBe("boolean");
        expect(typeof object.first).toBe("string");

        const archived = received.find(
            (m) =>
                m.type === "send" &&
                (m.object as { content?: string })?.content === content,
        );
        expect(archived).toBeDefined();
        // The result is marked as archived and tied to the client query.
        expect(
            (archived?.object as { "xmpp:mam"?: { queryId?: string } })?.[
                "xmpp:mam"
            ],
        ).toEqual({ queryId });
        // The stanza-id the completion's `first` refers to is present.
        expect(
            (archived?.object as { "xmpp:stanza-id"?: string })?.[
                "xmpp:stanza-id"
            ],
        ).toBeDefined();
        expect(archived?.target).toEqual({ id: ROOM, type: "room" });
    }, 30000);
});
