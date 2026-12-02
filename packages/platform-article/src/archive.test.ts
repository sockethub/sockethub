import { describe, expect, it } from "bun:test";
import { availabilityUrl, parseAvailability } from "./archive";

const PAGE = "https://example.com/a?b=c";
const answer = (closest: unknown) =>
    JSON.stringify({ url: PAGE, archived_snapshots: { closest } });

describe("archive", () => {
    it("encodes the page URL in the availability request", () => {
        expect(availabilityUrl("https://archive.org/wayback/available", PAGE)).toBe(
            "https://archive.org/wayback/available?url=https%3A%2F%2Fexample.com%2Fa%3Fb%3Dc",
        );
    });

    it("builds the raw and viewable snapshot URLs and the capture time", () => {
        expect(
            parseAvailability(
                answer({ available: true, status: "200", timestamp: "20240102030405", url: "x" }),
                PAGE,
                "https://web.archive.org/web",
            ),
        ).toEqual({
            rawUrl: `https://web.archive.org/web/20240102030405id_/${PAGE}`,
            url: `https://web.archive.org/web/20240102030405/${PAGE}`,
            time: "2024-01-02T03:04:05Z",
        });
    });

    it("ignores a missing, unavailable, non-200 or malformed snapshot", () => {
        const base = "https://web.archive.org/web";
        for (const body of [
            "not json",
            JSON.stringify({ archived_snapshots: {} }),
            answer({ available: false, status: "200", timestamp: "20240102030405" }),
            answer({ available: true, status: "404", timestamp: "20240102030405" }),
            answer({ available: true, status: "200", timestamp: "2024" }),
        ]) {
            expect(parseAvailability(body, PAGE, base)).toBeUndefined();
        }
    });
});
