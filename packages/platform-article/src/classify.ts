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
/** Unmarked pages above this share of link text are link lists. */
export const MAX_LINK_DENSITY = 0.5;
/** Unmarked pages below this many words per `<p>` are teaser grids. */
export const MIN_WORDS_PER_PARAGRAPH = 12;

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
}

export function hasArticleMarker(signals: ClassifySignals): boolean {
    return (
        signals.ogType === "article" || signals.jsonLdTypes.some(isArticleType)
    );
}

export function hasListingMarker(signals: ClassifySignals): boolean {
    return (
        signals.ogType === "website" &&
        signals.jsonLdTypes.some((type) => LISTING_TYPES.has(type)) &&
        !signals.jsonLdTypes.some(isArticleType)
    );
}

export function classify(signals: ClassifySignals): "high" | "low" {
    if (signals.wordCount < HIGH_CONFIDENCE_MIN_WORDS) return "low";
    if (hasArticleMarker(signals)) return "high";
    const wordsPerParagraph =
        signals.paragraphs > 0 ? signals.wordCount / signals.paragraphs : 0;
    return !hasListingMarker(signals) &&
        signals.linkDensity <= MAX_LINK_DENSITY &&
        wordsPerParagraph >= MIN_WORDS_PER_PARAGRAPH
        ? "high"
        : "low";
}
