import { describe, expect, it } from "bun:test";
import {
    hasHttpSessions,
    registerHttpSession,
    unregisterHttpSession,
} from "./session-registry.js";

describe("http session registry", () => {
    it("counts each request once and excludes only the caller", () => {
        registerHttpSession("queue", "a");
        registerHttpSession("queue", "a");
        expect(hasHttpSessions("queue")).toBeTrue();
        expect(hasHttpSessions("queue", "a")).toBeFalse();
        expect(hasHttpSessions("queue", "b")).toBeTrue();

        registerHttpSession("queue", "b");
        expect(hasHttpSessions("queue", "a")).toBeTrue();
        unregisterHttpSession("queue", "b");
        expect(hasHttpSessions("queue", "a")).toBeFalse();
        unregisterHttpSession("queue", "a");
        expect(hasHttpSessions("queue")).toBeFalse();
    });

    it("handles unregister for unknown queues", () => {
        unregisterHttpSession("unknown", "a");
        expect(hasHttpSessions("unknown")).toBeFalse();
    });
});
