import { describe, expect, it } from "bun:test";
import { liveBudgetMs, MAX_ARTICLE_BYTES, resolveArticleConfig } from "./config";

describe("resolveArticleConfig", () => {
    it("uses the defaults for unset or invalid keys", () => {
        expect(resolveArticleConfig(undefined)).toEqual({
            maxBytes: 5 * 1024 * 1024,
            timeoutMs: 12_000,
            archiveFallback: true,
        });
        expect(resolveArticleConfig({ maxBytes: -1, timeoutMs: "x" })).toEqual(
            resolveArticleConfig({}),
        );
    });

    it("caps maxBytes and reads archiveFallback", () => {
        const config = resolveArticleConfig({
            maxBytes: 50 * 1024 * 1024,
            timeoutMs: 3000,
            archiveFallback: false,
        });
        expect(config).toEqual({
            maxBytes: MAX_ARTICLE_BYTES,
            timeoutMs: 3000,
            archiveFallback: false,
        });
    });
});

describe("liveBudgetMs", () => {
    it("keeps five seconds back for the archive, or half a short deadline", () => {
        expect(liveBudgetMs(12_000, false)).toBe(12_000);
        expect(liveBudgetMs(12_000, true)).toBe(7_000);
        expect(liveBudgetMs(6_000, true)).toBe(3_000);
    });
});
