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


/**
 * Pages measured on 2026-12-02 (article text through extractArticle, links
 * and headings after Readability). Listings that set og:type article, a
 * page without html/head/body tags, a paywall teaser and Chinese, German and
 * Japanese text are included.
 */
const CORPUS: Array<[string, ClassifySignals, "high" | "low"]> = [
    ["expats.cz pub ranking", { ogType: "article", jsonLdTypes: ["NewsArticle"], wordCount: 1113, linkDensity: 0.02, paragraphs: 35, headings: 11, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["Guardian news article", { ogType: "article", jsonLdTypes: ["NewsArticle", "WebPage"], wordCount: 785, linkDensity: 0.02, paragraphs: 15, headings: 0, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["Ars Technica article", { ogType: "article", jsonLdTypes: ["WebSite", "WebPage", "NewsArticle"], wordCount: 936, linkDensity: 0.04, paragraphs: 19, headings: 2, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["The Verge article", { ogType: "article", jsonLdTypes: ["NewsArticle", "BreadcrumbList"], wordCount: 411, linkDensity: 0.04, paragraphs: 7, headings: 0, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["BBC News article", { ogType: "article", jsonLdTypes: ["ReportageNewsArticle"], wordCount: 659, linkDensity: 0.01, paragraphs: 25, headings: 0, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["Spiegel paywall teaser (German)", { ogType: "article", jsonLdTypes: ["NewsArticle", "BreadcrumbList"], wordCount: 178, linkDensity: 0, paragraphs: 3, headings: 0, teaserHeadings: 0, leadWords: 0 }, "low"],
    ["Smashing Magazine tutorial", { ogType: "article", jsonLdTypes: [], wordCount: 3857, linkDensity: 0.02, paragraphs: 47, headings: 21, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["GitHub blog post", { ogType: "article", jsonLdTypes: ["WebSite", "Organization", "BlogPosting", "BreadcrumbList"], wordCount: 1330, linkDensity: 0.05, paragraphs: 28, headings: 6, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["NHK article behind a consent notice (Japanese)", { ogType: "article", jsonLdTypes: ["Organization", "NewsArticle"], wordCount: 742, linkDensity: 0.67, paragraphs: 104, headings: 13, teaserHeadings: 1, leadWords: 304 }, "low"],
    ["BBC Chinese article", { ogType: "article", jsonLdTypes: ["ReportageNewsArticle"], wordCount: 1081, linkDensity: 0.02, paragraphs: 37, headings: 4, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["Al Jazeera article", { ogType: "article", jsonLdTypes: ["NewsMediaOrganization", "NewsArticle", "WebPage", "VideoObject", "BreadcrumbList"], wordCount: 424, linkDensity: 0.11, paragraphs: 12, headings: 1, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["New Yorker essay", { ogType: "article", jsonLdTypes: ["NewsArticle", "BreadcrumbList"], wordCount: 1653, linkDensity: 0.01, paragraphs: 10, headings: 0, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["Cloudflare blog post", { ogType: "article", jsonLdTypes: ["BlogPosting"], wordCount: 758, linkDensity: 0.05, paragraphs: 14, headings: 4, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["jvns.ca post (og:type website)", { ogType: "website", jsonLdTypes: [], wordCount: 1631, linkDensity: 0.06, paragraphs: 34, headings: 9, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["ProPublica investigation", { ogType: "article", jsonLdTypes: ["Article", "WebPage", "ImageObject", "BreadcrumbList", "WebSite", "Organization", "Person"], wordCount: 3842, linkDensity: 0.02, paragraphs: 89, headings: 2, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["Quanta article (no article type)", { ogType: "article", jsonLdTypes: ["WebSite", "WebPage"], wordCount: 2039, linkDensity: 0.03, paragraphs: 42, headings: 3, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["danluu.com essay (no markup)", { jsonLdTypes: [], wordCount: 7307, linkDensity: 0.08, paragraphs: 59, headings: 2, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["Substack post", { ogType: "article", jsonLdTypes: ["NewsArticle", "BreadcrumbList"], wordCount: 562, linkDensity: 0.03, paragraphs: 10, headings: 0, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["Guardian World section", { jsonLdTypes: [], wordCount: 1069, linkDensity: 0.27, paragraphs: 84, headings: 68, teaserHeadings: 65, leadWords: 0 }, "low"],
    ["Ars Technica homepage", { ogType: "website", jsonLdTypes: ["WebSite", "WebPage", "Organization"], wordCount: 156, linkDensity: 0.28, paragraphs: 4, headings: 0, teaserHeadings: 0, leadWords: 0 }, "low"],
    ["The Verge homepage", { ogType: "website", jsonLdTypes: ["NewsMediaOrganization", "WebSite"], wordCount: 1729, linkDensity: 0.06, paragraphs: 148, headings: 0, teaserHeadings: 0, leadWords: 0 }, "low"],
    ["Spiegel homepage", { ogType: "website", jsonLdTypes: ["WebPage"], wordCount: 173, linkDensity: 0.15, paragraphs: 40, headings: 19, teaserHeadings: 3, leadWords: 132 }, "low"],
    ["Le Monde homepage", { ogType: "website", jsonLdTypes: ["NewsMediaOrganization"], wordCount: 1555, linkDensity: 0.43, paragraphs: 157, headings: 96, teaserHeadings: 85, leadWords: 220 }, "low"],
    ["GitHub blog index", { ogType: "website", jsonLdTypes: ["WebSite", "Organization"], wordCount: 398, linkDensity: 0.39, paragraphs: 36, headings: 14, teaserHeadings: 13, leadWords: 2 }, "low"],
    ["danluu.com index (a bare link list)", { jsonLdTypes: [], wordCount: 1458, linkDensity: 0.86, paragraphs: 0, headings: 0, teaserHeadings: 0, leadWords: 0 }, "low"],
    ["Al Jazeera News index (og:type article)", { ogType: "article", jsonLdTypes: ["BreadcrumbList", "CollectionPage"], wordCount: 321, linkDensity: 0.37, paragraphs: 13, headings: 12, teaserHeadings: 11, leadWords: 4 }, "low"],
    ["Smashing articles index (og:type article)", { ogType: "article", jsonLdTypes: [], wordCount: 597, linkDensity: 0.24, paragraphs: 10, headings: 10, teaserHeadings: 10, leadWords: 0 }, "low"],
    ["NHK News homepage", { ogType: "website", jsonLdTypes: ["WebSite"], wordCount: 1513, linkDensity: 0.85, paragraphs: 235, headings: 27, teaserHeadings: 11, leadWords: 464 }, "low"],
    // Measured 2026-12-04, from the review of sockethub#1434.
    ["simonwillison.net front page (full posts)", { jsonLdTypes: [], wordCount: 3643, linkDensity: 0.12, paragraphs: 113, headings: 17, teaserHeadings: 5, leadWords: 0, homePage: true }, "low"],
    // No teaser headings, so rated like /wiki/Main_Page; see the README.
    ["Wikipedia front page, requested as en.wikipedia.org/", { ogType: "website", jsonLdTypes: ["Article"], wordCount: 1009, linkDensity: 0.33, paragraphs: 31, headings: 10, teaserHeadings: 0, leadWords: 0, homePage: true }, "high"],
    ["Wikipedia article (same markup as its front page)", { ogType: "website", jsonLdTypes: ["Article"], wordCount: 3021, linkDensity: 0.27, paragraphs: 46, headings: 2, teaserHeadings: 0, leadWords: 0 }, "high"],
    // Signals from the second review of sockethub#1434, 2026-12-05.
    ["grugbrain.dev essay at the site's root", { jsonLdTypes: [], wordCount: 4711, linkDensity: 0.03, paragraphs: 224, headings: 0, teaserHeadings: 0, leadWords: 0, homePage: true }, "high"],
    ["motherfuckingwebsite.com essay at the site's root", { jsonLdTypes: [], wordCount: 575, linkDensity: 0, paragraphs: 10, headings: 0, teaserHeadings: 0, leadWords: 0, homePage: true }, "high"],
    ["simonwillison.net front page, second measurement", { jsonLdTypes: [], wordCount: 3328, linkDensity: 0.14, paragraphs: 113, headings: 17, teaserHeadings: 4, leadWords: 0, homePage: true }, "low"],
    ["go.dev blog post", { jsonLdTypes: [], wordCount: 1760, linkDensity: 0.01, paragraphs: 50, headings: 7, teaserHeadings: 0, leadWords: 0 }, "high"],
    ["RFC 9110", { jsonLdTypes: [], wordCount: 65588, linkDensity: 0.11, paragraphs: 2055, headings: 292, teaserHeadings: 0, leadWords: 0 }, "high"],
];

describe("classify", () => {
    for (const [name, signals, expected] of SAMPLE) {
        it(`rates the ${name} ${expected}`, () => {
            expect(classify(signals)).toBe(expected);
        });
    }

    for (const [name, signals, expected] of CORPUS) {
        it(`rates the ${name} ${expected}`, () => {
            expect(classify(signals)).toBe(expected);
        });
    }

    it("keeps an article with a related-posts block, or ranked entries in a list, high", () => {
        const article = { jsonLdTypes: [], linkDensity: 0.05, paragraphs: 40 };
        // Five related-post headings after 300 words of prose; the same
        // headings at the top make a listing.
        const teasers = { ...article, wordCount: 450, paragraphs: 20, headings: 5, teaserHeadings: 5 };
        expect(classify({ ...teasers, leadWords: 300 })).toBe("high");
        expect(classify({ ...teasers, leadWords: 0 })).toBe("low");
        // Ten ranked entries, each a heading in an <li> with a paragraph.
        expect(
            classify({ ...article, wordCount: 1500, headings: 10, teaserHeadings: 10 }),
        ).toBe("high");
    });

    it("lets teasers or a front page outweigh a JSON-LD article type", () => {
        const marked = { jsonLdTypes: ["NewsArticle"], linkDensity: 0.2, paragraphs: 30 };
        expect(
            classify({ ...marked, wordCount: 400, headings: 10, teaserHeadings: 10, leadWords: 0 }),
        ).toBe("low");
        expect(
            classify({ ...marked, wordCount: 2000, homePage: true, teaserHeadings: 1 }),
        ).toBe("low");
        // An essay at the site's root has no teasers.
        expect(classify({ ...marked, wordCount: 2000, homePage: true })).toBe("high");
        expect(classify({ ...marked, wordCount: 2000 })).toBe("high");
    });

    it("does not let a secondary ItemList outweigh og:type article", () => {
        expect(
            classify({
                ogType: "article",
                jsonLdTypes: ["ItemList"],
                wordCount: 800,
                linkDensity: 0,
                paragraphs: 20,
            }),
        ).toBe("high");
    });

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
