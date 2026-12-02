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

const ARTICLE_TYPE_SUFFIXES = ["Article", "BlogPosting", "Report"];
const LISTING_TYPES = new Set(["CollectionPage", "ItemList"]);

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
}

function hasJsonLdArticle(signals: ClassifySignals): boolean {
    return signals.jsonLdTypes.some(isArticleType);
}

/**
 * A listing page. A JSON-LD article type outranks every listing sign; a
 * listing outranks `og:type` `article`, which some sites set on every page.
 */
export function hasListingMarker(signals: ClassifySignals): boolean {
    if (hasJsonLdArticle(signals)) return false;
    const teasers = signals.teaserHeadings ?? 0;
    return (
        signals.jsonLdTypes.some((type) => LISTING_TYPES.has(type)) ||
        (signals.ogType === "website" &&
            signals.jsonLdTypes.includes("WebPage")) ||
        (teasers >= MIN_TEASER_HEADINGS &&
            teasers * 2 >= (signals.headings ?? 0))
    );
}

export function classify(signals: ClassifySignals): "high" | "low" {
    if (signals.wordCount < HIGH_CONFIDENCE_MIN_WORDS) return "low";
    // Mostly links is never an article, whatever the page says it is.
    if (signals.linkDensity > MAX_LINK_DENSITY) return "low";
    if (hasJsonLdArticle(signals)) return "high";
    if (hasListingMarker(signals)) return "low";
    if (signals.ogType === "article") return "high";
    const wordsPerParagraph =
        signals.paragraphs > 0 ? signals.wordCount / signals.paragraphs : 0;
    return signals.linkDensity <= MAX_LINK_DENSITY &&
        wordsPerParagraph >= MIN_WORDS_PER_PARAGRAPH
        ? "high"
        : "low";
}
