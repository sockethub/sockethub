import { describe, expect, it } from "bun:test";
import type { PlatformSession } from "@sockethub/schemas";
import CalDav from "./dist/index.js";

describe("standalone CalDAV validators", () => {
    it("checks date-time and URI formats in the built package", async () => {
        const feed = [
            "BEGIN:VCALENDAR",
            "BEGIN:VEVENT",
            "UID:a",
            "DTSTART:20260101T100000Z",
            "URL:https://example.test/event",
            "END:VEVENT",
            "BEGIN:VEVENT",
            "UID:b",
            "DTSTART:20260102T100000Z",
            "URL:https://example.test/straße",
            "END:VEVENT",
            "END:VCALENDAR",
            "",
        ].join("\r\n");
        const platform = new CalDav(
            { log: console } as unknown as PlatformSession,
            async () => new Response(feed),
        );
        const result = await new Promise<{ items: Array<object> }>((resolve, reject) =>
            platform.read(
                {
                    type: "read",
                    actor: { id: "alice" },
                    target: {
                        type: "feed",
                        id: "https://example.test/cal.ics",
                    },
                } as never,
                (error, result) => (error ? reject(error) : resolve(result as never)),
            ),
        );
        expect(result).toMatchObject({
            items: [
                {
                    startTime: "2026-01-01T10:00:00Z",
                    url: "https://example.test/event",
                },
                { startTime: "2026-01-02T10:00:00Z" },
            ],
        });
        // Not a valid URI, so the built validator must drop it.
        expect(result.items[1]).not.toHaveProperty("url");
    });
});
