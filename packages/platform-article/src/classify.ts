/**
 * Is this an article? No single signal separates articles from listing
 * pages, so several are combined into a `high` or `low` confidence instead
 * of a failure. The client decides what to do with a `low` result.
 *
 * The thresholds were set from eleven sample pages (sockethub#1432); tune
 * them when more fixtures disagree.
 */

/** Below this many words there is no article at all (`no-article`). */
export const MIN_ARTICLE_WORDS = 50;
/** A `high` result needs at least this many words. */
export const HIGH_CONFIDENCE_MIN_WORDS = 200;
/** Pages above this share of link text are link lists, marked or not. */
export const MAX_LINK_DENSITY = 0.5;
/** Unmarked pages below this many words per `<p>` are teaser grids. */
export const MIN_WORDS_PER_PARAGRAPH = 12;
/**
 * A page with at least this many teaser headings (linking to other pages or
 * in list items), making up at least half of its headings, is a listing.
 * No article in the samples had more than one.
 */
export const MIN_TEASER_HEADINGS = 5;
/**
 * ...and has at most this many words per teaser heading: a headline and a
 * blurb each. Sample listings had 16-60; an article with a few related-post
 * headings, or a ranked list with real entries, has far more.
 */
export const MAX_WORDS_PER_TEASER = 100;

const ARTICLE_TYPE_SUFFIXES = ["Article", "BlogPosting", "Report"];
const LISTING_TYPES = new Set(["WebPage", "CollectionPage", "ItemList"]);

export function isArticleType(type: string): boolean {
    return ARTICLE_TYPE_SUFFIXES.some((suffix) => type.endsWith(suffix));
}

export interface ClassifySignals {
    /** `og:type`, lowercased, if the page has one. */
    ogType?: string;
    /** Every JSON-LD `@type` on the page. */
    jsonLdTypes: string[];
    wordCount: number;
    /** Characters of link text ÷ characters of all text in the content. */
    linkDensity: number;
    /** `<p>` elements in the content. */
    paragraphs: number;
    /** `<h2>`–`<h6>` elements in the content. */
    headings?: number;
    /** Headings that link to another page or sit in a list item. */
    teaserHeadings?: number;
    /** Words before the first teaser heading. */
    leadWords?: number;
    /** The site's front page: the root path, or titled with the site's name. */
    homePage?: boolean;
}

function hasJsonLdArticle(signals: ClassifySignals): boolean {
    return signals.jsonLdTypes.some(isArticleType);
}

/**
 * A listing page: a site's front page with a teaser, one built from teasers, or one marked
 * as a listing (`og:type` `website` with a JSON-LD `WebPage`,
 * `CollectionPage` or `ItemList`). A JSON-LD article type outranks only that
 * marker, which sites add to every page; a listing outranks `og:type`
 * `article`, which some sites also set on every page.
 */
export function hasListingMarker(signals: ClassifySignals): boolean {
    const teasers = signals.teaserHeadings ?? 0;
    return (
        // A front page with even one teaser; an essay published at the
        // site's root has none.
        (signals.homePage === true && teasers > 0) ||
        (!hasJsonLdArticle(signals) &&
            signals.ogType === "website" &&
            signals.jsonLdTypes.some((type) => LISTING_TYPES.has(type))) ||
        (teasers >= MIN_TEASER_HEADINGS &&
            teasers * 2 >= (signals.headings ?? 0) &&
            signals.wordCount <= teasers * MAX_WORDS_PER_TEASER &&
            // On a listing the teasers start near the top; related links
            // come after an article's own text.
            (signals.leadWords ?? 0) * 2 < signals.wordCount)
    );
}

export function classify(signals: ClassifySignals): "high" | "low" {
    if (signals.wordCount < HIGH_CONFIDENCE_MIN_WORDS) return "low";
    // Mostly links is never an article, whatever the page says it is.
    if (signals.linkDensity > MAX_LINK_DENSITY) return "low";
    if (hasListingMarker(signals)) return "low";
    if (hasJsonLdArticle(signals)) return "high";
    if (signals.ogType === "article") return "high";
    const wordsPerParagraph =
        signals.paragraphs > 0 ? signals.wordCount / signals.paragraphs : 0;
    return signals.linkDensity <= MAX_LINK_DENSITY &&
        wordsPerParagraph >= MIN_WORDS_PER_PARAGRAPH
        ? "high"
        : "low";
}
