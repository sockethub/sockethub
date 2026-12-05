/** The platform's packageConfig, with defaults for unset keys. */

/** Upper bound for `maxBytes`; the config schema enforces the same maximum. */
export const MAX_ARTICLE_BYTES = 10 * 1024 * 1024;
/** Long Wikipedia articles run to 3 MB and extract in about a second. */
const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
/**
 * The deadline for a whole job: live fetch, any archive lookup and
 * extraction. Under HTTP actions' default idleTimeoutMs (15 s), because a
 * job writes no result line until it finishes.
 */
const DEFAULT_TIMEOUT_MS = 12_000;
/**
 * Jobs this platform runs at once across all clients. Each extracts in its
 * own worker thread, so this and `maxBytes` bound the CPU and memory a burst
 * of requests uses.
 */
export const DEFAULT_ARTICLE_CONCURRENCY = 3;
/** Time kept back from the live fetch for the archive lookup and snapshot. */
export const ARCHIVE_RESERVE_MS = 5_000;

export interface ArticleConfig {
    maxBytes: number;
    timeoutMs: number;
    archiveFallback: boolean;
}

export function resolveArticleConfig(raw: unknown): ArticleConfig {
    const config =
        raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const maxBytes =
        typeof config.maxBytes === "number" && config.maxBytes > 0
            ? Math.min(Math.floor(config.maxBytes), MAX_ARTICLE_BYTES)
            : DEFAULT_MAX_BYTES;
    const timeoutMs =
        typeof config.timeoutMs === "number" && config.timeoutMs > 0
            ? Math.floor(config.timeoutMs)
            : DEFAULT_TIMEOUT_MS;
    return {
        maxBytes,
        timeoutMs,
        archiveFallback: config.archiveFallback !== false,
    };
}

/**
 * How long the live fetch may take. With the archive fallback requested, at
 * least {@link ARCHIVE_RESERVE_MS} is kept back for it, or half the deadline
 * when the whole deadline is shorter than twice that.
 */
export function liveBudgetMs(timeoutMs: number, withArchive: boolean): number {
    if (!withArchive) return timeoutMs;
    return Math.max(timeoutMs - ARCHIVE_RESERVE_MS, Math.floor(timeoutMs / 2));
}
