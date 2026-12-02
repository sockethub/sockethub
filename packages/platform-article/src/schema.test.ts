import { describe, expect, it } from "bun:test";
import {
    addPlatformContext,
    addPlatformSchema,
    validateActivityStream,
    validateActivityStreamResponse,
} from "@sockethub/schemas";
import { PlatformArticleSchema } from "./schema";

addPlatformSchema(PlatformArticleSchema.responses, "article/responses");
addPlatformSchema(PlatformArticleSchema.messages, "article/messages");
addPlatformContext("article", PlatformArticleSchema.contextUrl);

const CONTEXT = [
    "https://www.w3.org/ns/activitystreams",
    "https://sockethub.org/ns/context/v1.jsonld",
    PlatformArticleSchema.contextUrl,
];
const actor = { id: "https://example.com/blog/a-post", type: "website" };
const article = {
    type: "article",
    url: "https://example.com/blog/a-post",
    title: "A post",
    mediaType: "text/markdown",
    content: "# A post\n\nText.",
    wordCount: 2,
    confidence: "high",
    source: "live",
};

describe("article platform schema", () => {
    it("accepts a fetch with no object, or an article object with archive", () => {
        for (const object of [
            undefined,
            { type: "article" },
            { type: "article", archive: true },
        ]) {
            expect(
                validateActivityStream({
                    "@context": CONTEXT,
                    type: "fetch",
                    actor,
                    ...(object ? { object } : {}),
                }),
            ).toEqual("");
        }
    });

    it("rejects an actor that is not a website", () => {
        expect(
            validateActivityStream({
                "@context": CONTEXT,
                type: "fetch",
                actor: { id: "https://example.com/blog/a-post", type: "person" },
            }),
        ).not.toEqual("");
    });

    it("rejects any other object", () => {
        for (const object of [
            { type: "page" },
            { type: "article", archive: "yes" },
            { type: "article", images: true },
        ]) {
            expect(
                validateActivityStream({
                    "@context": CONTEXT,
                    type: "fetch",
                    actor,
                    object,
                }),
            ).not.toEqual("");
        }
    });

    it("accepts the echo of every request it accepts", () => {
        const request = {
            "@context": CONTEXT,
            type: "fetch",
            actor: { ...actor, url: "https://example.com/blog/a-post" },
            target: { id: "https://example.com/", type: "website" },
            published: "2026-12-02T10:00:00Z",
            object: { type: "article", archive: true },
        };
        expect(validateActivityStream(request)).toEqual("");
        expect(
            validateActivityStreamResponse({ ...request, object: article } as never),
        ).toEqual("");
    });

    it("accepts a live or archived article, and nothing extra", () => {
        const response = (object: unknown) =>
            validateActivityStreamResponse({
                "@context": CONTEXT,
                type: "fetch",
                actor,
                object,
            } as never);
        expect(response(article)).toEqual("");
        expect(response({ ...article, partial: true, author: "Ada" })).toEqual(
            "",
        );
        expect(
            response({
                ...article,
                source: "archive",
                archived: { url: "https://web.archive.org/web/1/x", time: "2024-01-02T03:04:05Z" },
            }),
        ).toEqual("");
        expect(response({ ...article, source: "archive" })).not.toEqual("");
        expect(
            response({ ...article, archived: { url: "x", time: "y" } }),
        ).not.toEqual("");
        expect(response({ ...article, html: "<p>" })).not.toEqual("");
        expect(response({ ...article, confidence: "medium" })).not.toEqual("");
    });
});
