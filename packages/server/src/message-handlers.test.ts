import { describe, expect, it } from "bun:test";
import type { InternalActivityStream } from "@sockethub/schemas";
import { detachOnDisconnect } from "./message-handlers.js";
import type PlatformInstance from "./platform-instance.js";

function instance({ persist = true, otherSessions = true } = {}) {
    const sessions = new Set(["mine"]);
    const platformInstance = {
        config: { persist },
        hasOtherSessions: () => otherSessions,
        deregisterSession: (sessionId: string) => sessions.delete(sessionId),
        toExternalPayload: (msg: InternalActivityStream) => ({
            ...msg,
            acknowledged: true,
        }),
    } as unknown as PlatformInstance;
    return { platformInstance, sessions };
}

function message(extra: Partial<InternalActivityStream> = {}) {
    return {
        type: "disconnect",
        actor: { id: "me@example.org", type: "person" },
        ...extra,
    } as InternalActivityStream;
}

describe("detachOnDisconnect", () => {
    it("answers the session itself while others use the connection", () => {
        const { platformInstance, sessions } = instance();
        const ack = detachOnDisconnect(platformInstance, "mine", message());
        expect(ack).toMatchObject({ type: "disconnect", acknowledged: true });
        expect(sessions.has("mine")).toEqual(false);
    });

    it("lets the last session's disconnect reach the platform", () => {
        const { platformInstance, sessions } = instance({
            otherSessions: false,
        });
        expect(
            detachOnDisconnect(platformInstance, "mine", message()),
        ).toBeUndefined();
        expect(sessions.has("mine")).toEqual(false);
    });

    it("lets a disconnect for all sessions reach the platform", () => {
        const { platformInstance, sessions } = instance();
        const msg = message({
            object: { type: "disconnect", allSessions: true },
        });
        expect(
            detachOnDisconnect(platformInstance, "mine", msg),
        ).toBeUndefined();
        expect(sessions.has("mine")).toEqual(false);
    });

    it("answers the session itself when allSessions is not true", () => {
        const { platformInstance } = instance();
        const msg = message({
            object: { type: "disconnect", allSessions: false },
        });
        expect(detachOnDisconnect(platformInstance, "mine", msg)).toBeDefined();
    });

    it("keeps a session attached that sent another message behind it", () => {
        const shared = instance();
        expect(
            detachOnDisconnect(shared.platformInstance, "mine", message(), true),
        ).toBeDefined();
        expect(shared.sessions.has("mine")).toEqual(true);

        const last = instance({ otherSessions: false });
        expect(
            detachOnDisconnect(last.platformInstance, "mine", message(), true),
        ).toBeUndefined();
        expect(last.sessions.has("mine")).toEqual(true);
    });

    it("leaves other message types alone", () => {
        const { platformInstance, sessions } = instance();
        expect(
            detachOnDisconnect(
                platformInstance,
                "mine",
                message({ type: "leave" }),
            ),
        ).toBeUndefined();
        expect(sessions.has("mine")).toEqual(true);
    });

    it("leaves a platform without a connection alone", () => {
        const { platformInstance, sessions } = instance({ persist: false });
        expect(
            detachOnDisconnect(platformInstance, "mine", message()),
        ).toBeUndefined();
        expect(sessions.has("mine")).toEqual(true);
    });
});
