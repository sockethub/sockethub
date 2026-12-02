import { describe, expect, it } from "bun:test";
import { type ClassifySignals, classify } from "./classify";

/** The eleven sample pages from sockethub#1432, as measured there. */
const SAMPLE: Array<[string, ClassifySignals, "high" | "low"]> = [
    ["Wikipedia article", { jsonLdTypes: ["Article"], wordCount: 575, linkDensity: 0.18, paragraphs: 5 }, "high"],
    ["paulgraham.com essay", { jsonLdTypes: [], wordCount: 11619, linkDensity: 0, paragraphs: 232 }, "high"],
    ["simonwillison.net post", { ogType: "article", jsonLdTypes: [], wordCount: 6836, linkDensity: 0.18, paragraphs: 167 }, "high"],
    ["overreacted.io post", { jsonLdTypes: [], wordCount: 10198, linkDensity: 0.02, paragraphs: 249 }, "high"],
    ["MDN reference page", { jsonLdTypes: [], wordCount: 371, linkDensity: 0.25, paragraphs: 16 }, "high"],
    ["Wired article", { jsonLdTypes: ["NewsArticle"], wordCount: 3523, linkDensity: 0.02, paragraphs: 46 }, "high"],
    ["GitHub repository page", { ogType: "object", jsonLdTypes: [], wordCount: 974, linkDensity: 0.02, paragraphs: 16 }, "high"],
    ["BBC section front", { ogType: "website", jsonLdTypes: ["WebPage"], wordCount: 328, linkDensity: 0.01, paragraphs: 94 }, "low"],
    ["Ars Technica homepage", { ogType: "website", jsonLdTypes: ["WebPage"], wordCount: 154, linkDensity: 0.26, paragraphs: 4 }, "low"],
    ["Hacker News front page", { jsonLdTypes: [], wordCount: 501, linkDensity: 0.81, paragraphs: 0 }, "low"],
    ["Guardian section front", { jsonLdTypes: [], wordCount: 794, linkDensity: 0.32, paragraphs: 107 }, "low"],
];

describe("classify", () => {
    for (const [name, signals, expected] of SAMPLE) {
        it(`rates the ${name} ${expected}`, () => {
            expect(classify(signals)).toBe(expected);
        });
    }

    it("lets an article marker outweigh a WebPage type", () => {
        expect(
            classify({
                ogType: "website",
                jsonLdTypes: ["WebPage", "BlogPosting"],
                wordCount: 400,
                linkDensity: 0,
                paragraphs: 100,
            }),
        ).toBe("high");
    });
});
