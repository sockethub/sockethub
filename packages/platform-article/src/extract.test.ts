import { Readability } from "@mozilla/readability";
import { describe, expect, it, spyOn } from "bun:test";
import {
    countWords,
    extractArticle,
    extractPage,
    MAX_DEPTH,
    MAX_ELEMENTS,
    PageLimitError,
} from "./extract";
import {
    jsonLd,
    ogType,
    linkList,
    markedArticle,
    markedListing,
    page,
    paragraphs,
    shortPage,
    unmarkedEssay,
    words,
} from "./test-fixtures/pages";

const URL_ = "https://example.com/blog/a-post";

function extract(html: string, url = URL_) {
    const article = extractArticle(html, url);
    if (!article) throw new Error("no article");
    return article;
}

describe("extractArticle", () => {
    it("returns the title, metadata and markdown of a marked article", () => {
        const article = extract(markedArticle);
        expect(article.title).toBe("A post");
        expect(article.author).toBe("Ada Example");
        expect(article.published).toBe("2026-03-01T09:00:00Z");
        expect(article.siteName).toBe("Example Blog");
        expect(article.language).toBe("en");
        expect(article.summary).toStartWith("p0w0 p0w1");
        expect(article.wordCount).toBe(360);
        expect(article.confidence).toBe("high");
        expect(article.paywalled).toBe(false);
        // The page's own <h1> is not repeated under the title.
        expect(article.content).toStartWith("# A post\n\np0w0 p0w1");
        expect(article.content.match(/^# /gm)).toHaveLength(1);
        // Navigation and footer are not part of the article.
        expect(article.content).not.toContain("Home");
        expect(article.content).not.toContain("Copyright");
    });

    it("removes <template> and <style> text before Readability reads the page", () => {
        const body = `<article>${paragraphs(4, 40)}</article>`;
        const shadow = `<article><template shadowrootmode="open"><style>${words(140, "css")}</style></template>${paragraphs(4, 40)}<style>.x { color: red }</style><script>var tracking = "x";</script><noscript>enable javascript please</noscript></article>`;
        const clean = extract(page({ body }));
        const dirty = extract(page({ body: shadow }));
        expect(dirty.wordCount).toBe(clean.wordCount);
        expect(dirty.content).not.toContain("css0");
        expect(dirty.content).not.toContain("tracking");
        expect(dirty.content).not.toContain("javascript");
    });

    it("makes relative links absolute against the page URL or its <base href>", () => {
        const body = `<article><p>${words(60)} <a href="next/page">a relative link</a>, <a href="/root">a root link</a>, <a href="other#notes">another page's fragment</a>.</p>${paragraphs(3, 40)}</article>`;
        const plain = extract(page({ body }));
        expect(plain.content).toContain(
            "[a relative link](https://example.com/blog/next/page)",
        );
        expect(plain.content).toContain("[a root link](https://example.com/root)");
        expect(plain.content).toContain(
            "[another page's fragment](https://example.com/blog/other#notes)",
        );
        const based = extract(
            page({ head: '<base href="https://cdn.example.net/docs/">', body }),
        );
        expect(based.content).toContain(
            "[a relative link](https://cdn.example.net/docs/next/page)",
        );
    });

    it("turns links to the page itself into text, as the markdown has no anchors", () => {
        const body = `<article><p>${words(60)} A claim.<sup><a href="#fn1">[1]</a></sup> <a href="https://example.com/blog/a-post">this page</a> <a href="?page=2#top">page two</a>.</p>${paragraphs(3, 40)}<ol><li id="fn1">The source.</li></ol></article>`;
        const { content } = extract(page({ body }), `${URL_}#intro`);
        expect(content).toContain("A claim.\\[1\\] this page");
        expect(content).not.toContain("a-post#fn1");
        expect(content).not.toContain("(https://example.com/blog/a-post)");
        expect(content).toContain(
            "[page two](https://example.com/blog/a-post?page=2#top)",
        );
    });

    it("keeps a table whose class names its header, as Wikipedia's lists do", () => {
        const body = `<article>${paragraphs(3, 40)}<h2>List of laureates</h2><table class="wikitable sticky-header plainrowheaders"><tr><th>Year</th><th>Laureate</th></tr><tr><td>1901</td><td>Röntgen</td></tr></table>${paragraphs(2, 40)}</article>`;
        const { content } = extract(page({ body }));
        expect(content).toContain("| 1901 | Röntgen |");
        const sidebar = body.replace("wikitable sticky-header", "sidebar sticky-header");
        expect(extract(page({ body: sidebar })).content).not.toContain("Röntgen");
    });

    it("keeps http(s) and mailto links and turns others into text", () => {
        const body = `<article><p>${words(60)} <a href="mailto:ada@example.com">write</a> <a href="javascript:alert(1)">script</a> <a href="ftp://example.com/f">ftp</a> <a href="data:text/html,x">data</a> <a>bare</a>.</p>${paragraphs(3, 40)}</article>`;
        const { content } = extract(page({ body }));
        expect(content).toContain("[write](mailto:ada@example.com)");
        for (const text of ["script", "ftp", "data", "bare"]) {
            expect(content).toContain(` ${text}`);
            expect(content).not.toContain(`[${text}]`);
        }
        expect(content).not.toContain("javascript:");
    });

    it("removes images without leaving empty links, and keeps captions", () => {
        const body = `<article>${paragraphs(2, 40)}<figure><a href="/full.jpg"><img src="/hero.jpg" alt="hero"></a><figcaption>The caption stays</figcaption></figure><p>Inline <img src="/x.png"> image and <a href="/p"><picture><source srcset="/y.webp"><img src="/y.png"></picture></a> picture.</p>${paragraphs(2, 40)}</article>`;
        const { content } = extract(page({ body }));
        expect(content).toContain("The caption stays");
        expect(content).not.toContain("![");
        expect(content).not.toContain("[]");
        expect(content).not.toContain(".jpg");
        expect(content).not.toContain(".png");
        expect(content).toContain("Inline image and picture.");
    });

    it("converts tables to GFM and keeps a code block's language", () => {
        const body = `<article>${paragraphs(3, 40)}<table><thead><tr><th>Name</th><th>Size</th></tr></thead><tbody><tr><td>alpha</td><td>1</td></tr><tr><td>beta</td><td>2</td></tr></tbody></table><pre><code class="language-python">print("hi")</code></pre>${paragraphs(2, 40)}</article>`;
        const { content } = extract(page({ body }));
        expect(content).toContain(
            "| Name | Size |\n| --- | --- |\n| alpha | 1 |\n| beta | 2 |",
        );
        expect(content).toContain('```python\nprint("hi")\n```');
    });

    it("prefers a JSON-LD articleBody at least 1.3 times longer than the visible text", () => {
        const visible = paragraphs(2, 50);
        const body = `${words(150, "full")}\n\n${words(150, "rest")}`;
        const head = jsonLd({
            "@context": "https://schema.org",
            "@type": "NewsArticle",
            headline: "Full",
            articleBody: body,
        });
        const article = extract(
            page({ head, body: `<article>${visible}</article>` }),
        );
        expect(article.wordCount).toBe(300);
        expect(article.content).toContain(`${words(150, "full")}\n\n${words(150, "rest")}`);

        const close = jsonLd({
            "@type": "NewsArticle",
            articleBody: words(120, "body"),
        });
        const kept = extract(
            page({ head: close, body: `<article>${visible}</article>` }),
        );
        expect(kept.content).not.toContain("body0");
        expect(kept.wordCount).toBe(100);
    });

    it("reads the JSON-LD article the page is about, not a related one listed first", () => {
        const visible = `<article>${paragraphs(2, 50)}</article>`;
        const related = {
            "@type": "NewsArticle",
            "@id": "https://example.com/other#article",
            url: "https://example.com/other",
            author: { name: "Other Writer" },
            articleBody: words(300, "other"),
        };
        const main = {
            "@type": "NewsArticle",
            "@id": `${URL_}#article`,
            author: { name: "Alice Doe" },
        };
        // Named by the page's mainEntity.
        const byMainEntity = extract(
            page({
                head: jsonLd({
                    "@graph": [
                        related,
                        main,
                        { "@type": "WebPage", mainEntity: { "@id": `${URL_}#article` } },
                    ],
                }),
                body: visible,
            }),
        );
        expect(byMainEntity.author).toBe("Alice Doe");
        expect(byMainEntity.content).not.toContain("other0");
        // Or by its URL.
        const byUrl = extract(
            page({
                head: jsonLd({ "@graph": [related, { ...main, url: URL_ }] }),
                body: visible,
            }),
        );
        expect(byUrl.author).toBe("Alice Doe");
        // Records sharing its @id are read together.
        const merged = extract(
            page({
                head: jsonLd({
                    "@graph": [
                        { ...main, url: URL_ },
                        { "@id": `${URL_}#article`, articleBody: words(300, "full") },
                    ],
                }),
                body: visible,
            }),
        );
        expect(merged.author).toBe("Alice Doe");
        expect(merged.content).toContain("full0");
        // Embedded in this page's mainEntity, with a related article listed
        // separately.
        const embedded = extract(
            page({
                head: jsonLd({
                    "@graph": [
                        related,
                        {
                            "@type": "WebPage",
                            url: URL_,
                            mainEntity: { "@type": "NewsArticle", author: { name: "Alice Doe" } },
                        },
                    ],
                }),
                body: visible,
            }),
        );
        expect(embedded.author).toBe("Alice Doe");
        expect(embedded.content).not.toContain("other0");
        // This page's mainEntity, not another page's listed first.
        const twoPages = extract(
            page({
                head: jsonLd({
                    "@graph": [
                        {
                            "@type": "WebPage",
                            url: "https://example.com/other",
                            mainEntity: { "@id": "https://example.com/other#article" },
                        },
                        related,
                        main,
                        { "@type": "WebPage", url: URL_, mainEntity: { "@id": "#article" } },
                    ],
                }),
                body: visible,
            }),
        );
        expect(twoPages.author).toBe("Alice Doe");
        expect(twoPages.content).not.toContain("other0");
        // This page's record without a mainEntity: the article with its URL,
        // not the one another page's record names.
        const ownWithout = extract(
            page({
                head: jsonLd({
                    "@graph": [
                        {
                            "@type": "WebPage",
                            url: "https://example.com/other",
                            mainEntity: { "@id": "https://example.com/other#article" },
                        },
                        related,
                        { ...main, url: URL_ },
                        { "@type": "WebPage", url: URL_ },
                    ],
                }),
                body: visible,
            }),
        );
        expect(ownWithout.author).toBe("Alice Doe");
        expect(ownWithout.content).not.toContain("other0");
        // A node named by a fragment of the page URL is not the page's record.
        const fragmentNode = extract(
            page({
                head: jsonLd({
                    "@graph": [
                        related,
                        { ...main, "@id": "https://example.com/id/42" },
                        { "@type": "Person", "@id": "#author", name: "Alice Doe" },
                        {
                            "@type": "WebPage",
                            mainEntity: { "@id": "https://example.com/id/42" },
                        },
                    ],
                }),
                body: visible,
            }),
        );
        expect(fragmentNode.author).toBe("Alice Doe");
        expect(fragmentNode.content).not.toContain("other0");
        // A relative @id is the same record as its absolute form.
        const relative = extract(
            page({
                head: jsonLd({
                    "@graph": [
                        related,
                        { ...main, "@id": "#article", url: URL_ },
                        { "@id": `${URL_}#article`, articleBody: words(300, "full") },
                    ],
                }),
                body: visible,
            }),
        );
        expect(relative.author).toBe("Alice Doe");
        expect(relative.content).toContain("full0");
    });

    it("compares articleBody with the text left after card labels are removed", () => {
        const card = `<div class="article-link"><strong>RECOMMENDED ARTICLE</strong><div class="article"><a href="/other/1"><img src="/t1.jpg"></a><h3><a href="/other/1">Another story</a></h3></div></div>`;
        const article = extract(
            page({
                head: jsonLd({ "@type": "NewsArticle", articleBody: words(131, "body") }),
                body: `<article>${paragraphs(2, 50)}${card}</article>`,
            }),
        );
        expect(article.content).toContain("body0");
        expect(article.wordCount).toBe(131);
    });

    it("flags a page that declares itself not free", () => {
        const head = jsonLd({
            "@context": "https://schema.org",
            "@graph": [
                {
                    "@type": "NewsArticle",
                    headline: "Paid",
                    isAccessibleForFree: "False",
                },
            ],
        });
        const article = extract(
            page({ head, body: `<article>${paragraphs(4, 40)}</article>` }),
        );
        expect(article.paywalled).toBe(true);
        expect(article.title).toBe("Paid");
    });

    it("reads a page whose JSON-LD is broken", () => {
        const head =
            '<script type="application/ld+json">{ not json</script>' +
            jsonLd({ "@type": "schema:BlogPosting", headline: "Still here" });
        const article = extract(
            page({ head, body: `<article>${paragraphs(6, 40)}</article>` }),
        );
        expect(article.title).toBe("Still here");
        expect(article.confidence).toBe("high");
    });

    it("picks the JSON-LD name or headline that the page title contains", () => {
        const html = (title: string) =>
            page({
                title,
                head: jsonLd({
                    "@type": "Article",
                    name: "Readability (service)",
                    headline: "service for cleaning up web pages for reading",
                }),
                body: `<article>${paragraphs(4, 40)}</article>`,
            });
        expect(extract(html("Readability (service) - Wikipedia")).title).toBe(
            "Readability (service)",
        );
        expect(
            extract(html("Service for cleaning up web pages for reading | Site"))
                .title,
        ).toBe("service for cleaning up web pages for reading");
        expect(extract(html("Something else")).title).toBe(
            "Readability (service)",
        );
    });

    it("reads a page that leaves out its <head> and <body> tags", () => {
        const html = `<!DOCTYPE html><html lang=en><meta charset=utf-8><title>An essay</title><style>p{}</style><header><a href=/>Home</a><hr></header><main>${paragraphs(5, 40).replaceAll("</p>", "")}</main><footer>footer</footer>`;
        const article = extract(html);
        expect(article.title).toBe("An essay");
        expect(article.wordCount).toBe(200);
        expect(article.confidence).toBe("high");
    });

    it("reads a page that leaves out its <html> tag too, and returns nothing for an empty one", () => {
        const html = `<!doctype html><title>An essay</title><article>${paragraphs(5, 40)}</article>`;
        expect(extract(html).wordCount).toBe(200);
        for (const empty of ["", "<!-- nothing -->", "   "]) {
            expect(extractArticle(empty, URL_)).toBeUndefined();
        }
    });

    it("keeps linked entries that Readability keeps, such as a venue guide", () => {
        const entry = (i: number) =>
            `<div class="venue"><h3><a href="https://v${i}.example/">Café ${i}</a></h3><p><img src="/v${i}.jpg">Address: Old Town Square ${i}, Prague</p></div>`;
        const { content } = extract(
            page({
                head: ogType("article"),
                body: `<article>${Array.from({ length: 4 }, (_, i) => paragraphs(1, 50).replaceAll("p0", `p${i}`) + entry(i)).join("")}</article>`,
            }),
        );
        for (let i = 0; i < 4; i++) {
            expect(content).toContain(`### [Café ${i}](https://v${i}.example/)`);
            expect(content).toContain(`Address: Old Town Square ${i}, Prague`);
        }
    });

    it("keeps the details beside a linked heading that repeats the page title", () => {
        const venue = page({
            title: "Café Louvre | Prague Guide",
            head: ogType("article"),
            body: `<article><div class="venue-head"><h1><a href="https://cafelouvre.example/">Café Louvre</a></h1><img src="/l.jpg"><p>Národní 22, Prague</p></div>${paragraphs(5, 50)}</article>`,
        });
        expect(extract(venue).content).toContain("Národní 22, Prague");

        // The same, titled only by og:title, which Readability prefers.
        const ogTitled = page({
            title: "Prague Guide",
            head: `${ogType("article")}<meta property="og:title" content="Café Louvre">`,
            body: `<article><div class="venue-head"><h1><a href="https://cafelouvre.example/">Café Louvre</a></h1><img src="/l.jpg"><p>Národní 22, Prague</p></div>${paragraphs(5, 50)}</article>`,
        });
        expect(extract(ogTitled).content).toContain("Národní 22, Prague");

        // Titles that Readability matches loosely, or reads from DC.title.
        for (const head of [
            '<meta property="og:title" content="Louvre Café">',
            '<meta name="DC.title" content="Café Louvre">',
        ]) {
            const variant = page({
                title: "Prague Guide",
                head: ogType("article") + head,
                body: `<article><div class="venue-head"><h1><a href="https://cafelouvre.example/">Café Louvre</a></h1><img src="/l.jpg"><p>Národní 22, Prague</p></div>${paragraphs(5, 50)}</article>`,
            });
            expect(extract(variant).content).toContain("Národní 22, Prague");
        }
    });

    it("counts links to the same script with another query as teasers", () => {
        const body = `<section>${Array.from(
            { length: 10 },
            (_, i) =>
                `<h2><a href="/index.php?p=${i}">Post number ${i}</a></h2><p>${words(30, `t${i}w`)}</p>`,
        ).join("")}</section>`;
        const listing = extract(
            page({ head: ogType("article"), body }),
            "https://example.com/index.php?p=99",
        );
        expect(listing.signals.teaserHeadings).toBe(10);
        expect(listing.confidence).toBe("low");
    });

    it("rates a short article followed by related-story links high", () => {
        const related = `<section><h2>Related</h2>${Array.from(
            { length: 5 },
            (_, i) => `<h3><a href="/story/${i}">Related story ${i}</a></h3>`,
        ).join("")}</section>`;
        const article = extract(
            page({
                head: ogType("article"),
                body: `<article>${paragraphs(7, 45)}${related}</article>`,
            }),
        );
        expect(article.signals.teaserHeadings).toBe(5);
        expect(article.wordCount).toBeLessThan(500);
        expect(article.confidence).toBe("high");
    });

    it("removes related-article cards from an article but keeps them on a listing", () => {
        const card = (i: number) =>
            `<div class="article-link"><strong>RECOMMENDED ARTICLE</strong><div class="article"><a href="/other/${i}"><img src="/t${i}.jpg"></a><h3><a href="/other/${i}">Another story ${i}</a></h3></div></div>`;
        const article = extract(
            page({
                head: ogType("article"),
                body: `<article>${paragraphs(2, 40)}${card(1)}${paragraphs(2, 40)}${card(2)}${paragraphs(2, 40)}</article>`,
            }),
        );
        expect(article.content).not.toContain("RECOMMENDED");
        expect(article.content).not.toContain("Another story");
        expect(article.wordCount).toBe(240);

        const teaser = (i: number) =>
            `<li><a href="/other/${i}"><img src="/t${i}.jpg"></a><h3><a href="/other/${i}">Another story ${i}</a></h3><p>${words(15, `t${i}w`)}</p></li>`;
        const listing = extract(
            page({
                head: ogType("article"),
                body: `<section><ul>${Array.from({ length: 12 }, (_, i) => teaser(i)).join("")}</ul></section>`,
            }),
        );
        expect(listing.content).toContain(
            "### [Another story 3](https://example.com/other/3)",
        );
        expect(listing.wordCount).toBeGreaterThanOrEqual(200);
        expect(listing.confidence).toBe("low");
    });

    it("rates a page of linked headings low even when it says og:type article", () => {
        const body = `<section>${Array.from(
            { length: 10 },
            (_, i) =>
                `<h2><a href="/2026/12/post-${i}">Post number ${i}</a></h2><p>${words(30, `t${i}w`)} <a href="/2026/12/post-${i}">Read more</a></p>`,
        ).join("")}</section>`;
        const listing = extract(page({ head: ogType("article"), body }));
        expect(listing.wordCount).toBeGreaterThanOrEqual(200);
        expect(listing.confidence).toBe("low");
    });

    it("rates a marked article that is mostly links low", () => {
        const paragraph = (i: number) =>
            `<p>${words(10, `p${i}w`)} ${Array.from(
                { length: 6 },
                (_, j) => `<a href="/n/${i}-${j}">linked headline words ${i} ${j}</a>`,
            ).join(" ")}</p>`;
        const article = extract(
            page({
                head: jsonLd({ "@type": "NewsArticle", headline: "Teaser" }),
                body: `<article>${Array.from({ length: 8 }, (_, i) => paragraph(i)).join("")}</article>`,
            }),
        );
        expect(article.wordCount).toBeGreaterThanOrEqual(200);
        expect(article.signals.linkDensity).toBeGreaterThan(0.5);
        expect(article.confidence).toBe("low");
    });

    it("drops link titles and escapes backslashes in hrefs, so no markdown is injected", () => {
        const { content } = extract(
            page({
                body: `<article><p><a href="https://ok.example/" title='\\") ![](https://tracker.example/p.gif) [click me](javascript:alert(1)) ("'>harmless</a> and <a href="https://ok.example/?q=\\">one</a></p>${paragraphs(4, 60)}</article>`,
            }),
        );
        expect(content).toContain("[harmless](https://ok.example/)");
        expect(content).toContain("[one](https://ok.example/?q=%5C)");
        expect(content).not.toContain("tracker.example");
        expect(content).not.toContain("javascript:");
        // A `)` in the href, or a space in a mailto: path, cannot end the link.
        const { content: parens } = extract(
            page({
                body: `<article><p><a href="https://ok.example/foo)![x](https://tracker.example/p.gif)">a</a> <a href="https://ok.example/foo)[click](javascript:alert(1))">b</a> <a href="mailto:me@ok.example ![x](https://tracker.example/m.gif)">c</a></p>${paragraphs(4, 60)}</article>`,
            }),
        );
        // Each destination runs to its own `)`: one link each, no image.
        expect(parens.split("\n")[2]).toBe(
            "[a](https://ok.example/foo%29![x]%28https://tracker.example/p.gif%29) " +
                "[b](https://ok.example/foo%29[click]%28javascript:alert%281%29%29) " +
                "[c](mailto:me@ok.example%20![x]%28https://tracker.example/m.gif%29)",
        );
    });

    it("keeps a byline only when it reads like a name", () => {
        const withByline = (byline: string) =>
            extract(
                page({
                    body: `<article><h1>A post</h1><p class="byline">${byline}</p>${paragraphs(6, 60)}</article>`,
                }),
            ).author;
        expect(withByline("Andrew Gerrand 5 January 2011")).toBeUndefined();
        expect(withByline("About the author.")).toBeUndefined();
        expect(
            withByline(
                "[Submitted on 12 Jun 2017 (v1), last revised 2 Aug 2023 (this version, v7)]",
            ),
        ).toBeUndefined();
        expect(withByline("Julia Evans")).toBe("Julia Evans");
        // The page's own author metadata is used as written.
        expect(
            extract(
                page({
                    head: '<meta name="author" content="Studio 54">',
                    body: `<article>${paragraphs(6, 60)}</article>`,
                }),
            ).author,
        ).toBe("Studio 54");
        for (const tag of [
            '<meta name="Author" content="Studio 54">',
            '<meta name="DC.creator" content="Studio 54">',
        ]) {
            expect(
                extract(page({ head: tag, body: `<article>${paragraphs(6, 60)}</article>` }))
                    .author,
            ).toBe("Studio 54");
        }
        // A lazy image's data attribute, which Readability promotes to src.
        expect(() =>
            extractArticle(
                page({
                    head: `<base href="https://example.com/${"d".repeat(2000)}/">`,
                    body: `<article>${paragraphs(5, 60)}${'<img data-lazy="i.png">'.repeat(6000)}</article>`,
                }),
                URL_,
            ),
        ).toThrow(new PageLimitError("page links are too long"));
        // An author tag in <noscript> is not the page's.
        expect(
            extract(
                page({
                    head: '<noscript><meta name="author" content="Fallback"></noscript><meta name="dc.creator" content="Alice Doe">',
                    body: `<article>${paragraphs(6, 60)}</article>`,
                }),
            ).author,
        ).toBe("Alice Doe");
        // An author tag inside the article, as microdata pages have it.
        expect(
            extract(
                page({
                    body: `<article><meta name="author" content="Studio 54">${paragraphs(6, 60)}</article>`,
                }),
            ).author,
        ).toBe("Studio 54");
        // `author` wins over Dublin Core, wherever it is; a URL is no author.
        expect(
            extract(
                page({
                    head: '<meta name="DC.creator" content="Site Editorial Team"><meta name="author" content="Alice Doe">',
                    body: `<article>${paragraphs(6, 60)}</article>`,
                }),
            ).author,
        ).toBe("Alice Doe");
        expect(
            extract(
                page({
                    head: '<meta name="author" content="https://example.com/alice">',
                    body: `<article>${paragraphs(6, 60)}</article>`,
                }),
            ).author,
        ).toBeUndefined();
    });

    it("rates a site's front page with teasers low, even with full posts and an article type", () => {
        const front = page({
            title: "Example Weblog",
            head:
                '<meta property="og:site_name" content="Example Weblog">' +
                jsonLd({ "@type": "Article", name: "Example Weblog" }),
            body: `<article>${[1, 2, 3]
                .map((i) => `<h2><a href="/post-${i}">Post ${i}</a></h2>${paragraphs(4, 60)}`)
                .join("")}</article>`,
        });
        expect(extract(front).confidence).toBe("low");
        expect(extract(front).signals.homePage).toBe(true);
        // An essay published at the site's root has no teasers.
        expect(extract(unmarkedEssay, "https://example.com/").confidence).toBe(
            "high",
        );
        expect(
            extractPage(unmarkedEssay, URL_, "https://example.com/").article
                ?.signals.homePage,
        ).toBe(true);
        expect(extract(unmarkedEssay).confidence).toBe("high");
        // A short-link domain's root redirecting to an article elsewhere.
        expect(
            extractPage(unmarkedEssay, URL_, "https://sho.rt/").article
                ?.confidence,
        ).toBe("high");
    });

    it("reports a Readability exception when the page has no other article", () => {
        const parse = spyOn(Readability.prototype, "parse").mockImplementation(
            () => {
                throw new Error("boom");
            },
        );
        try {
            expect(extractPage(unmarkedEssay, URL_)).toEqual({
                refresh: undefined,
                error: "boom",
            });
            // Also reported when JSON-LD still gives the article.
            const withBody = page({
                head: jsonLd({ "@type": "Article", articleBody: words(300) }),
                body: "<p>x</p>",
            });
            const { article, error } = extractPage(withBody, URL_);
            expect(article?.wordCount).toBe(300);
            expect(error).toBe("boom");
        } finally {
            parse.mockRestore();
        }
    });

    it("returns the target of a meta refresh when the page has no article", () => {
        const redirect = `<html><head><script>location = "/new/"</script><noscript><meta http-equiv="Refresh" content="0; URL='/blog/new/'"></noscript></head><body></body></html>`;
        expect(extractPage(redirect, URL_)).toEqual({
            refresh: "https://example.com/blog/new/",
        });
        expect(
            extractPage(page({ head: '<meta http-equiv="refresh" content="0 url=/new">', body: "" }), URL_),
        ).toEqual({ refresh: "https://example.com/new" });
        for (const content of ["300", " 300", "5;", "0; url=", "0; URL=''", "0;;", "0; url=' ;'"]) {
            expect(
                extractPage(page({ head: `<meta http-equiv="refresh" content="${content}">`, body: "" }), URL_),
            ).toEqual({ refresh: undefined });
        }
    });

    it("refuses a page nested too deeply or with too many elements, quickly", () => {
        const started = Date.now();
        const deep = `${"<div>".repeat(2000)}x${"</div>".repeat(2000)}`;
        expect(() =>
            extractArticle(page({ body: `${paragraphs(5, 60)}${deep}` }), URL_),
        ).toThrow(new PageLimitError(`page is nested more than ${MAX_DEPTH} levels deep`));
        expect(() =>
            extractArticle(
                page({ body: "<p>x y</p>".repeat(MAX_ELEMENTS) }),
                URL_,
            ),
        ).toThrow(PageLimitError);
        // Stray end tags become elements too.
        expect(() =>
            extractArticle(page({ body: "</br>".repeat(MAX_ELEMENTS * 2) }), URL_),
        ).toThrow(PageLimitError);
        expect(Date.now() - started).toBeLessThan(3000);
        // A long <base href> expands every relative link.
        const longBase = `https://example.com/${"d".repeat(2000)}/`;
        const parse = spyOn(Readability.prototype, "parse");
        expect(() =>
            extractArticle(
                page({
                    head: `<base href="${longBase}">`,
                    body: `<article>${paragraphs(5, 60)}<p>${'<a href="x">link</a> '.repeat(6000)}</p></article>`,
                }),
                URL_,
            ),
        ).toThrow(new PageLimitError("page links are too long"));
        // Refused before Readability expands the links.
        expect(parse).not.toHaveBeenCalled();
        parse.mockRestore();
        // Every URL form is overestimated: a scheme-only relative URL, a
        // srcset descriptor, and non-ASCII text.
        for (const url of [
            'href="https:chapter"',
            'srcset="https://cdn.example/i.png 1e0x"',
        ]) {
            expect(() =>
                extractArticle(
                    page({
                        head: `<base href="${longBase}">`,
                        body: `<article>${paragraphs(5, 60)}<p>${`<a ${url}>x</a> `.repeat(6000)}</p></article>`,
                    }),
                    URL_,
                ),
            ).toThrow(new PageLimitError("page links are too long"));
        }
        expect(() =>
            extractArticle(
                page({
                    body: `<article>${paragraphs(5, 60)}<p>${`<a href="https://example.com/${"é".repeat(2000)}">x</a> `.repeat(600)}</p></article>`,
                }),
                URL_,
            ),
        ).toThrow(new PageLimitError("page links are too long"));
        // Readability resolves against a raw <base href> of any scheme.
        expect(() =>
            extractArticle(
                page({
                    head: `<base href="ftp://example.com/${"d".repeat(2000)}/">`,
                    body: `<article>${paragraphs(5, 60)}<p>${'<a href="x">link</a> '.repeat(6000)}</p></article>`,
                }),
                URL_,
            ),
        ).toThrow(new PageLimitError("page links are too long"));
        // A long page URL is charged once per link, not escaped again.
        const longUrl = `https://example.com/article?utm=${"t".repeat(570)}`;
        expect(
            extractArticle(
                page({
                    body: `<article>${paragraphs(5, 60)}<p>${'<a href="/w">link</a> '.repeat(7000)}</p></article>`,
                }),
                longUrl,
            ),
        ).toBeDefined();
        // Nesting below the limit is fine.
        const nested = `${"<div>".repeat(MAX_DEPTH - 10)}${paragraphs(5, 60)}${"</div>".repeat(MAX_DEPTH - 10)}`;
        expect(extractArticle(page({ body: nested }), URL_)).toBeDefined();
    });

    it("falls back to the URL's host when the page has no title", () => {
        const html = `<html><body><article>${paragraphs(4, 40)}</article></body></html>`;
        expect(extract(html).title).toBe("example.com");
    });

    it("escapes text that would render as HTML or markdown", () => {
        const body = `<article><p>${words(60)} &lt;script&gt;alert(1)&lt;/script&gt; and *stars*.</p>${paragraphs(3, 40)}</article>`;
        const { content } = extract(page({ title: "A *bold* <title>", body }));
        expect(content).toContain("\\<script>alert(1)\\</script>");
        expect(content).toContain("\\*stars\\*");
        expect(content).not.toMatch(/(?<!\\)<[a-z/]/i);
    });

    it("returns nothing for a page with fewer than 50 words or no text", () => {
        expect(extractArticle(shortPage, URL_)).toBeUndefined();
        expect(
            extractArticle(
                "<html><body><div id=app></div><script>render()</script></body></html>",
                URL_,
            ),
        ).toBeUndefined();
    });
});

it("counts a Japanese article in the hundreds of words and rates it high", () => {
    const sentence =
        "今日は東京の公園を散歩しながら、新しい図書館の計画について友達と長い時間話し合いました。";
    const body = Array.from(
        { length: 8 },
        () => `<p>${sentence.repeat(3)}</p>`,
    ).join("");
    const article = extract(
        page({
            title: "図書館の計画",
            lang: "ja",
            head: jsonLd({ "@type": "BlogPosting", headline: "図書館の計画" }),
            body: `<article>${body}</article>`,
        }),
    );
    expect(article.wordCount).toBeGreaterThanOrEqual(200);
    expect(article.wordCount).toBeLessThan(1000);
    expect(article.confidence).toBe("high");
    expect(article.language).toBe("ja");
});

describe("confidence", () => {
    it("is high for an explicitly marked article", () => {
        expect(extract(markedArticle).confidence).toBe("high");
    });

    it("is high for an unmarked long essay", () => {
        const article = extract(unmarkedEssay);
        expect(article.wordCount).toBe(1000);
        expect(article.confidence).toBe("high");
    });

    it("is low for a page marked as a listing", () => {
        const article = extract(markedListing);
        expect(article.wordCount).toBeGreaterThanOrEqual(200);
        expect(article.confidence).toBe("low");
    });

    it("is low for a link list", () => {
        const article = extract(linkList);
        expect(article.wordCount).toBeGreaterThanOrEqual(200);
        expect(article.confidence).toBe("low");
    });

    it("is low for a short marked article", () => {
        const html = page({
            head: jsonLd({ "@type": "Article", headline: "Short" }),
            body: `<article>${paragraphs(3, 40)}</article>`,
        });
        const article = extract(html);
        expect(article.wordCount).toBe(120);
        expect(article.confidence).toBe("low");
    });
});

it("counts words in adjacent blocks separately", () => {
    // No whitespace between the paragraphs.
    const html = `<article>${paragraphs(5, 30).replaceAll("\n", "")}</article>`;
    expect(extract(page({ body: html })).wordCount).toBe(150);
});

describe("countWords", () => {
    it("counts words, not punctuation", () => {
        expect(countWords("  one two\n\tthree  ")).toBe(3);
        expect(countWords("Hello, world — it's 3.5 o'clock!")).toBe(5);
        expect(countWords("")).toBe(0);
    });

    it("counts a long text exactly, in pieces", () => {
        const long = Array.from({ length: 50_000 }, (_, i) =>
            i % 7 === 0 ? `w${i}\n` : `w${i}`,
        ).join(" ");
        expect(countWords(long)).toBe(50_000);
    });

    it("stays close to the unsplit count for text without spaces", () => {
        const text = "我们今天去公园散步。".repeat(500);
        const whole = Array.from(
            new Intl.Segmenter(undefined, { granularity: "word" }).segment(text),
        ).filter((segment) => segment.isWordLike).length;
        const pieces = Math.ceil(text.length / 1000);
        // A hard cut can move a word boundary or two either way.
        expect(Math.abs(countWords(text) - whole)).toBeLessThanOrEqual(
            2 * pieces,
        );
    });

    it("counts words in text written without spaces", () => {
        expect(countWords("我们今天去公园散步。")).toBeGreaterThan(3);
        expect(countWords("今日は良い天気ですね。")).toBeGreaterThan(3);
    });
});
