import packageJson from "../package.json" with { type: "json" };

export const PlatformArticleSchema = {
    name: "article",
    version: packageJson.version,
    contextUrl: "https://sockethub.org/ns/context/platform/article/v1.jsonld",
    contextVersion: "1",
    schemaVersion: "1",
    messages: {
        required: ["type"],
        properties: {
            type: { type: "string", enum: ["fetch"] },
            // The reply echoes the actor, and replies require `website`.
            actor: {
                type: "object",
                properties: { type: { const: "website" } },
            },
            // `actor.id` is the page URL. `object` is optional; `archive`
            // allows the Wayback Machine fallback.
            object: {
                type: "object",
                required: ["type"],
                additionalProperties: false,
                properties: {
                    type: { const: "article" },
                    archive: { type: "boolean" },
                },
            },
        },
    },
    // Outbound (platform -> client): the request with `object` replaced by
    // the article.
    responses: {
        type: "object",
        required: ["type", "actor", "object"],
        additionalProperties: false,
        properties: {
            "@context": { type: "array", items: { type: "string" } },
            id: { type: "string" },
            type: { enum: ["fetch"] },
            // The request is echoed, so every envelope field a request may
            // carry is allowed here; only `object` is the platform's own.
            actor: {
                type: "object",
                required: ["id", "type"],
                properties: {
                    id: { type: "string" },
                    type: { enum: ["website"] },
                },
            },
            target: { type: "object" },
            published: { type: "string" },
            object: {
                type: "object",
                required: [
                    "type",
                    "url",
                    "title",
                    "mediaType",
                    "content",
                    "wordCount",
                    "confidence",
                    "source",
                ],
                additionalProperties: false,
                properties: {
                    type: { const: "article" },
                    url: { type: "string" },
                    title: { type: "string" },
                    author: { type: "string" },
                    published: { type: "string" },
                    siteName: { type: "string" },
                    language: { type: "string" },
                    summary: { type: "string" },
                    mediaType: { const: "text/markdown" },
                    content: { type: "string" },
                    wordCount: { type: "integer", minimum: 0 },
                    confidence: { enum: ["high", "low"] },
                    source: { enum: ["live", "archive"] },
                    archived: {
                        type: "object",
                        required: ["url", "time"],
                        additionalProperties: false,
                        properties: {
                            url: { type: "string" },
                            time: { type: "string" },
                        },
                    },
                    partial: { const: true },
                },
                if: { properties: { source: { const: "archive" } } },
                // biome-ignore lint/suspicious/noThenProperty: JSON Schema keyword
                then: { required: ["archived"] },
                else: { not: { required: ["archived"] } },
            },
        },
    },
};
