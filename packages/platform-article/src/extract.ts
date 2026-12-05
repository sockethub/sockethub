/**
 * Extraction, as an ordered list of strategies: the page's own structured
 * data (JSON-LD) first, then Readability on a pre-cleaned DOM. Site-specific
 * resolvers can be added in between later.
 */

import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import {
    type ClassifySignals,
    classify,
    isArticleType,
    MIN_ARTICLE_WORDS,
} from "./classify";
import { escapeMarkdown, toMarkdown } from "./markdown";

/** Use JSON-LD `articleBody` when it is this much longer than Readability's text. */
export const ARTICLE_BODY_PREFERENCE = 1.3;
/** Metadata strings come from an untrusted page; keep them short. */
const MAX_FIELD_LENGTH = 1000;
/**
 * Pages above these are refused before Readability runs: its time grows
 * steeply with nesting, and the recursive steps after it would overflow the
 * stack. The largest real pages measured had about 17,000 elements and were
 * 25 levels deep.
 */
export const MAX_ELEMENTS = 100_000;
export const MAX_DEPTH = 100;
/** A byline from the page text longer than this is not a name. */
const MAX_BYLINE_LENGTH = 60;

/** Never part of the article. Removed before Readability runs. */
const PRECLEAN = "template, style, script, noscript, svg, iframe";
/** Media removed from the extracted content; `<figcaption>` text stays. */
const MEDIA =
    "img, picture, video, audio, source, track, object, embed, canvas, svg, iframe, map, button, input, select, textarea";
const LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** The page is too large or too deeply nested to extract. */
export class PageLimitError extends Error {}

export interface ExtractedArticle {
    title: string;
    author?: string;
    published?: string;
    siteName?: string;
    language?: string;
    summary?: string;
    content: string;
    wordCount: number;
    confidence: "high" | "low";
    /** The page declares itself paywalled; the text may be a preview. */
    paywalled: boolean;
    /** What `confidence` was decided from; not sent to clients. */
    signals: ClassifySignals;
}

export interface ExtractedPage {
    article?: ExtractedArticle;
    /** With no article: where a `<meta http-equiv="refresh">` sends the reader. */
    refresh?: string;
    /** Why Readability failed, when it threw (the article may still come from JSON-LD). */
    error?: string;
}

type JsonLdNode = Record<string, unknown>;

/** Collapse whitespace and cap the length. Linear: no regex over page text. */
function clean(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const text = value.split(/\s+/).filter(Boolean).join(" ");
    return text ? text.slice(0, MAX_FIELD_LENGTH) : undefined;
}

const WORDS = new Intl.Segmenter(undefined, { granularity: "word" });
/**
 * Text is segmented in pieces of about this many characters. Node 20's V8
 * copies the whole input for every segment, so one long string costs
 * quadratic time there (40,000 words took 6 s).
 */
const SEGMENT_CHUNK = 1000;

function isSpace(code: number): boolean {
    return (
        code === 32 ||
        (code >= 9 && code <= 13) ||
        code === 0xa0 ||
        code === 0x3000
    );
}

/** Where to end the piece that starts at `start`: at whitespace when there is some. */
function chunkEnd(text: string, start: number): number {
    const end = start + SEGMENT_CHUNK;
    if (end >= text.length) return text.length;
    for (let i = end; i > start + SEGMENT_CHUNK / 2; i--) {
        if (isSpace(text.charCodeAt(i - 1))) return i;
    }
    // No whitespace (Chinese, Japanese, Thai): cut anywhere but inside a
    // surrogate pair. The count can shift by a word or two at such a cut.
    const code = text.charCodeAt(end - 1);
    return code >= 0xd800 && code <= 0xdbff ? end - 1 : end;
}

/**
 * Words in plain text, by Unicode word segmentation rather than whitespace:
 * Chinese, Japanese and Thai are written without spaces between words.
 */
export function countWords(text: string): number {
    let count = 0;
    for (let start = 0; start < text.length; ) {
        const end = chunkEnd(text, start);
        for (const segment of WORDS.segment(text.slice(start, end))) {
            if (segment.isWordLike) count++;
        }
        start = end;
    }
    return count;
}

/** Elements whose text is separated from its neighbours when read as plain text. */
const BLOCKS = new Set([
    "ADDRESS",
    "ARTICLE",
    "ASIDE",
    "BLOCKQUOTE",
    "BR",
    "DD",
    "DIV",
    "DL",
    "DT",
    "FIGCAPTION",
    "FIGURE",
    "FOOTER",
    "H1",
    "H2",
    "H3",
    "H4",
    "H5",
    "H6",
    "HEADER",
    "HR",
    "LI",
    "MAIN",
    "OL",
    "P",
    "PRE",
    "SECTION",
    "TABLE",
    "TD",
    "TH",
    "TR",
    "UL",
]);

/**
 * The element's text with block elements kept apart. `textContent` runs
 * `<p>a</p><p>b</p>` together as one word.
 */
export function plainText(root: Node): string {
    const parts: string[] = [];
    const walk = (node: Node) => {
        if (node.nodeType === 3) {
            parts.push(node.textContent ?? "");
            return;
        }
        const block = BLOCKS.has(node.nodeName);
        if (block) parts.push(" ");
        for (const child of Array.from(node.childNodes)) walk(child);
        if (block) parts.push(" ");
    };
    walk(root);
    return parts.join("");
}

function nonSpaceLength(text: string): number {
    return text.replace(/\s+/g, "").length;
}

function flattenJsonLd(value: unknown, out: JsonLdNode[], depth = 0) {
    if (depth > 4 || !value || typeof value !== "object") return;
    if (Array.isArray(value)) {
        for (const item of value) flattenJsonLd(item, out, depth + 1);
        return;
    }
    const node = value as JsonLdNode;
    out.push(node);
    if (node["@graph"]) flattenJsonLd(node["@graph"], out, depth + 1);
}

function readJsonLd(document: Document): JsonLdNode[] {
    const nodes: JsonLdNode[] = [];
    for (const script of Array.from(
        document.querySelectorAll('script[type="application/ld+json"]'),
    )) {
        try {
            flattenJsonLd(JSON.parse(script.textContent ?? ""), nodes);
        } catch {
            // A broken block is skipped; the page is still extracted.
        }
    }
    return nodes;
}

/** A JSON-LD reference: a string, or an object's `@id` or `url`. */
function refsOf(value: unknown): string[] {
    const list = Array.isArray(value) ? value : [value];
    return list.flatMap((item) => {
        if (typeof item === "string") return [item];
        if (item && typeof item === "object") {
            const node = item as JsonLdNode;
            return [node["@id"], node.url].filter(
                (ref): ref is string => typeof ref === "string",
            );
        }
        return [];
    });
}

/** `url` without its fragment or a trailing slash, for comparing. */
function sameUrl(a: string, b: string): boolean {
    const norm = (url: string) => url.replace(/#.*$/, "").replace(/\/$/, "");
    return norm(a) === norm(b);
}

/**
 * The JSON-LD article this page is about: the one this page's `mainEntity`
 * names or embeds, else one whose URL is the page's, else the first. A
 * graph can list related articles, or describe other pages, before it.
 * Records sharing its `@id` are merged, the first one's fields winning.
 * Relative references are resolved against the page URL.
 */
function primaryArticle(nodes: JsonLdNode[], pageUrl: string): JsonLdNode {
    const resolve = (ref: string) => {
        try {
            return new URL(ref, pageUrl).href;
        } catch {
            return ref;
        }
    };
    const refs = (value: unknown) => refsOf(value).map(resolve);
    const isArticle = (node: unknown): node is JsonLdNode =>
        !!node &&
        typeof node === "object" &&
        typesOf(node as JsonLdNode).some(isArticleType);
    // This page's record when the graph has one, even without a
    // mainEntity; else every record that names one. A record is the page's
    // when its `url` is the page URL, or its `@id` is that URL without a
    // fragment: `#author` names a node on the page, not the page.
    const ownPages = nodes.filter(
        (node) =>
            !isArticle(node) &&
            (refs(node.url).some((ref) => sameUrl(ref, pageUrl)) ||
                (typeof node["@id"] === "string" &&
                    !resolve(node["@id"]).includes("#") &&
                    sameUrl(resolve(node["@id"]), pageUrl))),
    );
    const pages = ownPages.length
        ? ownPages
        : nodes.filter((node) => node.mainEntity != null);
    const mainEntities = pages.flatMap((node) =>
        node.mainEntity == null
            ? []
            : Array.isArray(node.mainEntity)
              ? node.mainEntity
              : [node.mainEntity],
    );
    const main = new Set(mainEntities.flatMap(refs));
    const embedded = mainEntities.filter(isArticle);
    const articles = nodes.filter(isArticle);
    const chosen =
        articles.find((node) => refs(node).some((ref) => main.has(ref))) ??
        embedded[0] ??
        articles.find((node) =>
            [...refs(node), ...refs(node.mainEntityOfPage)].some((ref) =>
                sameUrl(ref, pageUrl),
            ),
        ) ??
        articles[0];
    if (!chosen) return {};
    const id = chosen["@id"];
    if (typeof id !== "string") return chosen;
    const merged: JsonLdNode = {};
    for (const node of [chosen, ...nodes, ...embedded]) {
        if (typeof node["@id"] !== "string") continue;
        if (resolve(node["@id"]) !== resolve(id)) continue;
        for (const [key, value] of Object.entries(node)) {
            if (!(key in merged)) merged[key] = value;
        }
    }
    return merged;
}

/** `@type` values without a vocabulary prefix (`schema:Article`, `https://schema.org/Article`). */
function typesOf(node: JsonLdNode): string[] {
    const raw = node["@type"];
    const list = Array.isArray(raw) ? raw : [raw];
    return list
        .filter((type): type is string => typeof type === "string")
        .map((type) =>
            type.slice(
                Math.max(type.lastIndexOf("/"), type.lastIndexOf(":")) + 1,
            ),
        );
}

function nameOf(value: unknown): string | undefined {
    if (typeof value === "string") return clean(value);
    if (Array.isArray(value)) {
        const names = value.map(nameOf).filter(Boolean);
        return names.length ? clean(names.join(", ")) : undefined;
    }
    if (value && typeof value === "object") {
        return clean((value as JsonLdNode).name);
    }
    return undefined;
}

function isNotFree(value: unknown): boolean {
    return (
        value === false ||
        (typeof value === "string" && value.toLowerCase() === "false")
    );
}

function meta(document: Document, key: string): string | undefined {
    const el = document.querySelector(
        `meta[property="${key}"], meta[name="${key}"]`,
    );
    return clean(el?.getAttribute("content"));
}

/** Elements that belong in `<head>` when a page leaves its tags out. */
const HEAD_ELEMENTS = new Set([
    "BASE",
    "LINK",
    "META",
    "NOSCRIPT",
    "SCRIPT",
    "STYLE",
    "TEMPLATE",
    "TITLE",
]);

/**
 * HTML lets a page leave out `<head>` and `<body>`; a browser puts the
 * content where it belongs, but linkedom leaves it beside an empty body,
 * where Readability cannot find it.
 */
function placeImpliedContent(document: Document) {
    const root = document.documentElement;
    const { head, body } = document;
    if (!root || !head || !body) return;
    for (const node of Array.from(root.childNodes)) {
        if (node === head || node === body) continue;
        if (node.nodeType === 1 && HEAD_ELEMENTS.has(node.nodeName)) {
            head.append(node);
        } else {
            body.append(node);
        }
    }
}

/** The page's base URL: a `<base href>` resolved against the page URL. */
function baseUrl(document: Document, pageUrl: string): string {
    const href = document.querySelector("base[href]")?.getAttribute("href");
    if (!href) return pageUrl;
    try {
        const base = new URL(href, pageUrl);
        return base.protocol === "http:" || base.protocol === "https:"
            ? base.href
            : pageUrl;
    } catch {
        return pageUrl;
    }
}

/** Classes that carry a code block's language, kept through Readability. */
function languageClasses(document: Document): string[] {
    const classes = new Set<string>();
    for (const el of Array.from(document.querySelectorAll("pre, code"))) {
        for (const name of (el.getAttribute("class") ?? "").split(/\s+/)) {
            if (name.startsWith("language-") || name.startsWith("lang-")) {
                classes.add(name);
            }
        }
    }
    return [...classes];
}

function replaceWithChildren(el: Element) {
    el.replaceWith(...Array.from(el.childNodes));
}

/**
 * Characters of absolute URLs a page may expand to. Readability makes every
 * `href`, `src` and `srcset` absolute against the base URL, so a long
 * `<base href>` and many relative links could otherwise fill the heap; no
 * article over the 10 MiB output limit would be returned anyway.
 */
const MAX_LINK_CHARS = 10 * 1024 * 1024;

/**
 * More characters than `token` can take once made absolute: as if it were
 * relative, gaining the base URL (already serialised) and a scheme, with
 * every character of the token escaped (three for ASCII, nine for
 * percent-encoded UTF-8). A deliberate overestimate, so no URL form slips
 * past it.
 */
function expandedLength(token: string, base: string): number {
    let length = base.length + 8;
    for (let i = 0; i < token.length; i++) {
        length += token.charCodeAt(i) > 0x7f ? 9 : 3;
    }
    return length;
}

/**
 * The longest base a link can be resolved against: Readability uses the raw
 * `<base href>` when it is absolute, whatever its scheme, and the article's
 * links are later resolved against `base`. Both come out serialised.
 */
function longestBase(document: Document, base: string): string {
    const href = document.querySelector("base[href]")?.getAttribute("href");
    if (!href) return base;
    try {
        const raw = new URL(href).href;
        return raw.length > base.length ? raw : base;
    } catch {
        return base;
    }
}

/** Attributes Readability makes absolute on any element. */
const URL_ATTRIBUTES = new Set(["href", "src", "srcset", "poster"]);
/** Elements whose every attribute Readability may promote to an image URL. */
const LAZY_IMAGE_ELEMENTS = new Set(["IMG", "PICTURE", "FIGURE"]);

/**
 * Refuse a page whose URLs could expand past {@link MAX_LINK_CHARS}, checked
 * before Readability makes them absolute. Every whitespace- or
 * comma-separated token counts, as Readability resolves `srcset`
 * descriptors too. The largest real page measured, a 2.3 MB Wikipedia
 * article, came to 1.5 MiB.
 */
function checkLinkLength(document: Document, pageBase: string) {
    const base = longestBase(document, pageBase);
    let total = 0;
    for (const el of Array.from(document.querySelectorAll("*"))) {
        const lazy = LAZY_IMAGE_ELEMENTS.has(el.nodeName);
        for (const { name, value } of Array.from(el.attributes)) {
            if (!lazy && !URL_ATTRIBUTES.has(name.toLowerCase())) continue;
            for (const token of value.split(/[\s,]+/)) {
                total += expandedLength(token, base);
            }
        }
        if (total > MAX_LINK_CHARS) {
            throw new PageLimitError("page links are too long");
        }
    }
}

/**
 * Remove media, make links absolute and drop unsafe or empty ones, demote
 * `<h1>`. A link to the page itself (a footnote marker, say) becomes its
 * text: saved markdown has no anchors, so it could only reopen the page.
 */
function tidyContent(content: Element, base: string, pageUrl: string) {
    const page = withoutFragment(new URL(pageUrl).href);
    for (const el of Array.from(content.querySelectorAll(MEDIA))) el.remove();
    for (const link of Array.from(content.querySelectorAll("a"))) {
        let href: URL | undefined;
        try {
            href = new URL(link.getAttribute("href") ?? "", base);
        } catch {
            href = undefined;
        }
        if (!link.textContent?.trim()) {
            link.remove();
        } else if (href && withoutFragment(href.href) === page) {
            replaceWithChildren(link);
        } else if (
            href &&
            link.getAttribute("href") &&
            LINK_PROTOCOLS.has(href.protocol)
        ) {
            // Turndown writes the href as a link destination unescaped, so
            // a `)`, `\` or space left by the URL serialiser (a `mailto:`
            // path keeps all three) could end the link and inject markdown,
            // such as an image.
            link.setAttribute(
                "href",
                href.href.replace(
                    /[\\()<> ]/g,
                    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
                ),
            );
            // Turndown leaves `\` unescaped in a title, so a crafted title
            // could end the link and inject markdown, such as an image.
            link.removeAttribute("title");
        } else {
            replaceWithChildren(link);
        }
    }
    // One `#` heading at most, the title, at the top.
    const document = content.ownerDocument;
    for (const h1 of Array.from(content.querySelectorAll("h1"))) {
        const h2 = document.createElement("h2");
        h2.append(...Array.from(h1.childNodes));
        h1.replaceWith(h2);
    }
}

function withoutFragment(url: string): string {
    const hash = url.indexOf("#");
    return hash === -1 ? url : url.slice(0, hash);
}

/**
 * Readability drops an element whose class names `header` as page chrome.
 * On a table such a class (`sticky-header`, `plainrowheaders`) describes
 * its own header row, so it is removed there: Wikipedia's lists would
 * otherwise lose their main table. The rest of the class stays, so a
 * `table.sidebar` still goes.
 */
function keepHeaderTables(document: Document) {
    for (const table of Array.from(document.querySelectorAll("table"))) {
        const classes = (table.getAttribute("class") ?? "").split(/\s+/);
        if (!classes.some((name) => /header/i.test(name))) continue;
        table.setAttribute(
            "class",
            classes.filter((name) => !/header/i.test(name)).join(" "),
        );
    }
}

/** Does this link go to another page (not a fragment of this one)? */
function linksElsewhere(link: Element | null, page: URL): boolean {
    if (!link) return false;
    try {
        const target = new URL(link.getAttribute("href") ?? "", page);
        return !(
            target.origin === page.origin &&
            target.pathname === page.pathname &&
            target.search === page.search
        );
    } catch {
        return false;
    }
}

/**
 * Headings, and teaser headings: ones that link to another page or sit in a
 * list item, as on a section front or an index of posts.
 */
function headingSignals(content: Element, pageUrl: string) {
    const page = new URL(pageUrl);
    const headings = Array.from(content.querySelectorAll("h2, h3, h4, h5, h6"));
    const teasers = headings.filter(
        (heading) =>
            heading.closest("li") !== null ||
            linksElsewhere(heading.querySelector("a[href]"), page) ||
            linksElsewhere(heading.closest("a[href]"), page),
    );
    return {
        headings: headings.length,
        teaserHeadings: teasers.length,
        leadWords: teasers.length
            ? countWords(plainTextBefore(content, teasers[0]))
            : 0,
    };
}

/** Plain text of `root` that comes before `stop` in document order. */
function plainTextBefore(root: Node, stop: Node): string {
    const parts: string[] = [];
    let found = false;
    const walk = (node: Node) => {
        if (node === stop) {
            found = true;
            return;
        }
        if (node.nodeType === 3) {
            parts.push(node.textContent ?? "");
            return;
        }
        const block = BLOCKS.has(node.nodeName);
        if (block) parts.push(" ");
        for (const child of Array.from(node.childNodes)) {
            walk(child);
            if (found) return;
        }
        if (block) parts.push(" ");
    };
    walk(root);
    return parts.join("");
}

/**
 * Non-space characters in `root`'s text, counting no further than just past
 * `limit`: a heading in a large flat container must not cost a read of the
 * whole container.
 */
function nonSpaceLengthUpTo(root: Node, limit: number): number {
    let count = 0;
    let node: Node | null = root.firstChild;
    while (node) {
        if (node.nodeType === 3) {
            const text = node.textContent ?? "";
            for (let i = 0; i < text.length; i++) {
                if (!isSpace(text.charCodeAt(i)) && ++count > limit) {
                    return count;
                }
            }
        }
        if (node.firstChild) {
            node = node.firstChild;
            continue;
        }
        while (node && node !== root && !node.nextSibling) {
            node = node.parentNode;
        }
        node = node && node !== root ? node.nextSibling : null;
    }
    return count;
}

/**
 * Short text set apart as a label: all bold, or all capitals in a script
 * that has them.
 */
function isLabel(card: Element): boolean {
    const text = (card.textContent ?? "").trim();
    if (!text || nonSpaceLength(text) > CARD_LABEL_CHARS) return false;
    if (text === text.toUpperCase() && text !== text.toLowerCase()) {
        return true;
    }
    const texts: Node[] = [];
    const collect = (node: Node) => {
        if (node.nodeType === 3) {
            if (node.textContent?.trim()) texts.push(node);
            return;
        }
        for (const child of Array.from(node.childNodes)) collect(child);
    };
    collect(card);
    return texts.every((node) => {
        const bold = node.parentElement?.closest("strong, b");
        return bold != null && card.contains(bold);
    });
}

/** Marks a link card found before Readability, so it can be removed after. */
const CARD = "data-sockethub-card";
/** Characters a card may hold besides its heading, such as a "Related" label. */
const CARD_LABEL_CHARS = 40;

/**
 * Mark "related article" cards: a heading that links to another page, in a
 * block holding only that, an image and a short label. Readability keeps
 * some of these (their classes often contain "article") but drops their
 * headings, leaving the label behind; only such leftovers are removed.
 */
function markLinkCards(document: Document, pageUrl: string) {
    const page = new URL(pageUrl);
    for (const heading of Array.from(
        document.querySelectorAll("h1, h2, h3, h4, h5, h6"),
    )) {
        if (
            !linksElsewhere(heading.querySelector("a[href]"), page) &&
            !linksElsewhere(heading.closest("a[href]"), page)
        ) {
            continue;
        }
        const own = nonSpaceLength(heading.textContent ?? "");
        let card: Element = heading;
        let parent = heading.parentElement;
        while (
            parent &&
            parent !== document.body &&
            nonSpaceLengthUpTo(parent, own + CARD_LABEL_CHARS) - own <=
                CARD_LABEL_CHARS
        ) {
            card = parent;
            parent = parent.parentElement;
        }
        const extra = nonSpaceLength(card.textContent ?? "") - own;
        if (
            card !== heading &&
            (extra > 0 || card.querySelector("img, picture"))
        ) {
            card.setAttribute(CARD, "");
        }
    }
}

/**
 * Refuse a page with more tags than twice {@link MAX_ELEMENTS} (a start and
 * an end tag each) before it is parsed. End tags count because the parser
 * makes elements from stray ones such as `</br>` and `</p>`. A DOM of
 * millions of nodes would exhaust the extraction process's heap; refusing
 * it here is quicker.
 */
function checkTagCount(html: string) {
    const limit = MAX_ELEMENTS * 2;
    let tags = 0;
    for (let i = html.indexOf("<"); i !== -1; i = html.indexOf("<", i + 1)) {
        let next = html.charCodeAt(i + 1);
        if (next === 0x2f) next = html.charCodeAt(i + 2);
        next |= 0x20;
        if (next >= 0x61 && next <= 0x7a && ++tags > limit) {
            throw new PageLimitError(
                `page has more than ${MAX_ELEMENTS} elements`,
            );
        }
    }
}

/**
 * Refuse a page over {@link MAX_ELEMENTS} elements or {@link MAX_DEPTH}
 * levels deep. Iterative, so the check itself cannot overflow the stack.
 */
function checkLimits(document: Document) {
    let count = 0;
    let depth = 1;
    let el: Element | null = document.documentElement;
    while (el) {
        if (++count > MAX_ELEMENTS) {
            throw new PageLimitError(
                `page has more than ${MAX_ELEMENTS} elements`,
            );
        }
        if (depth > MAX_DEPTH) {
            throw new PageLimitError(
                `page is nested more than ${MAX_DEPTH} levels deep`,
            );
        }
        if (el.firstElementChild) {
            el = el.firstElementChild;
            depth++;
            continue;
        }
        while (el && !el.nextElementSibling) {
            el = el.parentElement;
            depth--;
        }
        el = el?.nextElementSibling ?? null;
    }
}

/**
 * The target of a `<meta http-equiv="refresh" content="0; url=…">`, as
 * static sites publish moved pages, often inside `<noscript>`.
 */
function refreshTarget(document: Document, base: string): string | undefined {
    for (const el of Array.from(document.querySelectorAll("meta"))) {
        if (el.getAttribute("http-equiv")?.toLowerCase() !== "refresh") {
            continue;
        }
        const content = el.getAttribute("content") ?? "";
        const match = /^\s*[\d.]+(?![\d.])(?:\s*[;,]\s*|\s+)(.*)$/.exec(
            content,
        );
        const raw = match?.[1]
            .replace(/^url\s*=\s*/i, "")
            .trim()
            .replace(/^(['"])(.*)\1$/, "$2")
            .trim();
        if (!raw || raw.startsWith(";") || raw.startsWith(",")) continue;
        try {
            const target = new URL(raw, base);
            if (target.protocol === "http:" || target.protocol === "https:") {
                return target.href;
            }
        } catch {
            // An unparsable target is ignored.
        }
    }
    return undefined;
}

/**
 * A site's front page: the root path, or a `<title>` that is just the
 * site's name. Such a page lists articles even when it shows them in full.
 */
function isHomePage(
    urls: Array<string | undefined>,
    pageTitle: string | undefined,
    siteName: string | undefined,
): boolean {
    const [pageUrl, requestedUrl] = urls.map((href) =>
        href ? new URL(href) : undefined,
    );
    const isRoot = (url: URL | undefined) =>
        url !== undefined && url.pathname === "/" && !url.search;
    if (isRoot(pageUrl)) return true;
    // A root that redirects within its own site (`/` to `/wiki/Main_Page`),
    // not a short-link domain's root redirecting to an article elsewhere.
    if (isRoot(requestedUrl) && requestedUrl?.host === pageUrl?.host) {
        return true;
    }
    return (
        !!pageTitle &&
        !!siteName &&
        normalized(pageTitle) === normalized(siteName)
    );
}

/**
 * A byline taken from the page text, when it reads like a name: short, with
 * no digits (a date) and no "author" (an "About the author" heading).
 */
function plausibleByline(value: string | undefined): string | undefined {
    if (!value || value.length > MAX_BYLINE_LENGTH) return undefined;
    return /\d|\bauthor\b|:\/\//i.test(value) ? undefined : value;
}

/** Meta tags that name the author, `author` first. */
const AUTHOR_META = [
    "author",
    "dc.creator",
    "dc:creator",
    "dcterm:creator",
    "dcterms.creator",
    "parsely-author",
    "article:author",
];

/** The author from the page's meta tags, as written; not a URL. */
function metaAuthor(document: Document): string | undefined {
    const found = new Map<string, string>();
    for (const el of Array.from(document.querySelectorAll("meta"))) {
        // Content the pre-clean discards is not the page's metadata.
        if (el.closest("noscript, template")) continue;
        const key = (
            el.getAttribute("name") ??
            el.getAttribute("property") ??
            ""
        ).toLowerCase();
        const value = clean(el.getAttribute("content"));
        if (value && !found.has(key) && !/^https?:\/\//i.test(value)) {
            found.set(key, value);
        }
    }
    for (const key of AUTHOR_META) {
        const value = found.get(key);
        if (value) return value;
    }
    return undefined;
}

/** `articleBody` as paragraphs: lines grouped on blank lines. */
function paragraphsFrom(document: Document, text: string): Element {
    const container = document.createElement("div");
    let lines: string[] = [];
    const flush = () => {
        if (lines.length) {
            const p = document.createElement("p");
            p.textContent = lines.join(" ");
            container.append(p);
            lines = [];
        }
    };
    for (const line of text.split("\n")) {
        const trimmed = line.trim();
        if (trimmed) lines.push(trimmed);
        else flush();
    }
    flush();
    return container;
}

function normalized(text: string): string {
    return text.toLowerCase().split(/\s+/).filter(Boolean).join(" ");
}

/**
 * The title from JSON-LD. `name` and `headline` should agree, but some sites
 * put a description in `headline` (Wikipedia) or their own name in `name`;
 * use whichever the page's `<title>` contains, else `name`, as Readability
 * does.
 */
function structuredTitle(
    ld: JsonLdNode,
    pageTitle: string | undefined,
): string | undefined {
    const name = clean(ld.name);
    const headline = clean(ld.headline);
    if (!name || !headline || name === headline) return name ?? headline;
    const inTitle = normalized(pageTitle ?? "");
    if (inTitle.includes(normalized(name))) return name;
    if (inTitle.includes(normalized(headline))) return headline;
    return name;
}

/** Remove a leading heading that repeats the title, then put the title on top. */
function withTitle(markdown: string, title: string): string {
    const newline = markdown.indexOf("\n");
    const first = newline === -1 ? markdown : markdown.slice(0, newline);
    const heading = /^#{1,6} (.*)$/.exec(first);
    let body = markdown;
    if (
        heading &&
        normalized(heading[1].replace(/\\(.)/g, "$1")) === normalized(title)
    ) {
        body = (newline === -1 ? "" : markdown.slice(newline)).trimStart();
    }
    return `# ${escapeMarkdown(title)}\n\n${body}`.trim();
}

/**
 * Extract the readable article from a page. Returns `undefined` when there is
 * no readable text, or fewer than {@link MIN_ARTICLE_WORDS} words.
 *
 * `pageUrl` is what links resolve against: the final URL of a live page, or
 * the original page URL for an archived copy.
 */
export function extractArticle(
    html: string,
    pageUrl: string,
): ExtractedArticle | undefined {
    return extractPage(html, pageUrl).article;
}

/**
 * {@link extractArticle}, plus the page's refresh target when it has no
 * article. Throws {@link PageLimitError} for a page over the size limits.
 * `requestedUrl`, the URL the client asked for, also marks a front page
 * when it is the root of the same site the page is on.
 */
export function extractPage(
    html: string,
    pageUrl: string,
    requestedUrl?: string,
): ExtractedPage {
    checkTagCount(html);
    let { document } = parseHTML(html) as unknown as { document: Document };
    // Without an <html> tag linkedom takes the first element as the root.
    if (document.documentElement?.nodeName !== "HTML") {
        ({ document } = parseHTML(`<html>${html}</html>`) as unknown as {
            document: Document;
        });
    }
    if (!document.documentElement) return {};
    checkLimits(document);
    placeImpliedContent(document);
    const base = baseUrl(document, pageUrl);
    // Read before extraction, whose pre-clean removes `<noscript>`.
    const refresh = refreshTarget(document, base);
    const errors: string[] = [];
    const article = extractFrom(document, pageUrl, base, requestedUrl, errors);
    const error = errors.length ? { error: errors[0] } : {};
    return article ? { article, ...error } : { refresh, ...error };
}

function extractFrom(
    document: Document,
    pageUrl: string,
    base: string,
    requestedUrl: string | undefined,
    errors: string[],
): ExtractedArticle | undefined {
    // Signals that live in elements the pre-clean removes.
    const jsonLd = readJsonLd(document);
    const jsonLdTypes = jsonLd.flatMap(typesOf);
    const ld = primaryArticle(jsonLd, pageUrl);
    const ogType = meta(document, "og:type")?.toLowerCase();
    const paywalled = jsonLd.some((node) =>
        isNotFree(node.isAccessibleForFree),
    );
    const htmlLang = clean(document.documentElement?.getAttribute("lang"));
    const pageTitle = clean(document.querySelector("title")?.textContent);
    // Before Readability, which may move a `<meta>` inside the article out
    // of the document.
    const metaAuthorName = metaAuthor(document);
    const homePage = isHomePage(
        [pageUrl, requestedUrl],
        pageTitle,
        meta(document, "og:site_name"),
    );

    // `<style>` inside `<template>` (declarative shadow DOM) would otherwise
    // be read as article text.
    for (const el of Array.from(document.querySelectorAll(PRECLEAN))) {
        el.remove();
    }
    keepHeaderTables(document);
    markLinkCards(document, pageUrl);
    checkLinkLength(document, base);

    let parsed: ReturnType<Readability<Element>["parse"]> = null;
    try {
        parsed = new Readability<Element>(document, {
            classesToPreserve: languageClasses(document),
            disableJSONLD: true,
            serializer: (node) => node as Element,
        }).parse();
    } catch (err) {
        // JSON-LD `articleBody` may still give an article; if not, the
        // caller reports the error.
        errors.push(err instanceof Error ? err.message : String(err));
        parsed = null;
    }

    let content = parsed?.content ?? undefined;
    if (content) {
        tidyContent(content, base, pageUrl);
        // A card whose heading Readability dropped and whose remaining text
        // is a label ("RECOMMENDED ARTICLE") is removed, before the text is
        // compared with `articleBody`. Readability also drops a heading that
        // repeats the page title, so anything else left beside it, such as
        // an address, stays.
        for (const card of Array.from(content.querySelectorAll(`[${CARD}]`))) {
            if (
                !card.querySelector("h1, h2, h3, h4, h5, h6") &&
                isLabel(card)
            ) {
                card.remove();
            }
        }
    }
    const readabilityWords = content ? countWords(plainText(content)) : 0;
    const articleBody =
        typeof ld.articleBody === "string" ? ld.articleBody : "";
    if (
        articleBody &&
        countWords(articleBody) >= readabilityWords * ARTICLE_BODY_PREFERENCE
    ) {
        content = paragraphsFrom(document, articleBody);
    }
    if (!content) return undefined;

    const headings = headingSignals(content, pageUrl);

    const text = plainText(content);
    const wordCount = countWords(text);
    if (wordCount < MIN_ARTICLE_WORDS) return undefined;

    const textLength = nonSpaceLength(text);
    const linkLength = Array.from(content.querySelectorAll("a")).reduce(
        (sum, link) => sum + nonSpaceLength(link.textContent ?? ""),
        0,
    );
    const signals: ClassifySignals = {
        ogType,
        jsonLdTypes,
        wordCount,
        linkDensity: textLength ? linkLength / textLength : 0,
        paragraphs: content.querySelectorAll("p").length,
        ...headings,
        homePage,
    };
    const confidence = classify(signals);

    const title =
        structuredTitle(ld, pageTitle) ??
        clean(parsed?.title) ??
        new URL(pageUrl).host;
    return {
        title,
        author:
            nameOf(ld.author) ??
            metaAuthorName ??
            plausibleByline(clean(parsed?.byline)),
        published: clean(ld.datePublished) ?? clean(parsed?.publishedTime),
        siteName: clean(parsed?.siteName) ?? nameOf(ld.publisher),
        language: clean(parsed?.lang) ?? htmlLang,
        summary: clean(parsed?.excerpt) ?? clean(ld.description),
        content: withTitle(toMarkdown(content.innerHTML), title),
        wordCount,
        confidence,
        paywalled,
        signals,
    };
}
