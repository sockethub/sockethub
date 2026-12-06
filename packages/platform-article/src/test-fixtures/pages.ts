/** Synthetic pages shaped like the sample in sockethub#1432. */

/** `n` distinct words. */
export function words(n: number, prefix = "word"): string {
    return Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(" ");
}

/** `count` paragraphs of `perParagraph` words each. */
export function paragraphs(count: number, perParagraph: number): string {
    return Array.from(
        { length: count },
        (_, i) => `<p>${words(perParagraph, `p${i}w`)}</p>`,
    ).join("\n");
}

export interface PageOptions {
    title?: string;
    head?: string;
    body: string;
    lang?: string;
}

export function page({
    title = "A post",
    head = "",
    body,
    lang = "en",
}: PageOptions) {
    return `<!doctype html>
<html lang="${lang}">
<head><meta charset="utf-8"><title>${title}</title>${head}</head>
<body>
<header><nav><a href="/">Home</a> <a href="/about">About</a></nav></header>
<main>${body}</main>
<footer><p>Copyright notice for the site.</p></footer>
</body>
</html>`;
}

export function jsonLd(data: unknown): string {
    return `<script type="application/ld+json">${JSON.stringify(data)}</script>`;
}

export const ogType = (type: string) =>
    `<meta property="og:type" content="${type}">`;

/** An explicitly marked news article (like Wired or Wikipedia in the sample). */
export const markedArticle = page({
    head:
        ogType("article") +
        jsonLd({
            "@context": "https://schema.org",
            "@type": "NewsArticle",
            headline: "A post",
            author: [{ "@type": "Person", name: "Ada Example" }],
            datePublished: "2026-03-01T09:00:00Z",
        }) +
        '<meta property="og:site_name" content="Example Blog">',
    body: `<article><h1>A post</h1>${paragraphs(6, 60)}</article>`,
});

/** An unmarked long essay (like paulgraham.com in the sample). */
export const unmarkedEssay = page({
    title: "How to do great work",
    body: `<table><tr><td>${paragraphs(20, 50).replaceAll("<p>", "<br><br>").replaceAll("</p>", "")}</td></tr></table>`,
});

/** A section front marked as a listing (like BBC in the sample). */
export const markedListing = page({
    title: "Technology",
    head:
        ogType("website") +
        jsonLd({ "@context": "https://schema.org", "@type": "WebPage" }),
    body: `<section>${Array.from(
        { length: 40 },
        (_, i) =>
            `<h3><a href="/news/${i}">Headline ${i}</a></h3><p>${words(6, `s${i}w`)}, briefly.</p>`,
    ).join("")}</section>`,
});

/** A link list with no paragraphs (like Hacker News in the sample). */
export const linkList = page({
    title: "News",
    body: `<table class="itemlist">${Array.from(
        { length: 60 },
        (_, i) =>
            `<tr><td>${i}.</td><td><a href="https://example.org/${i}">Story title number ${i} here</a> (example.org)</td></tr><tr><td></td><td>12 points by someone</td></tr>`,
    ).join("")}</table>`,
});

/** Fewer than 50 words. */
export const shortPage = page({
    title: "Short",
    body: `<article><p>${words(30)}</p></article>`,
});
