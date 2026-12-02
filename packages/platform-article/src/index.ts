/**
 * This is a platform for Sockethub that returns a web page's readable text as
 * markdown.
 *
 * A browser can link to a page on another origin but cannot read it, so a
 * read-later or bookmarking client could only keep the URL. `fetch` reads the
 * page on the client's behalf, extracts the article and returns it as
 * markdown, optionally from a Wayback Machine snapshot when the live page
 * fails.
 *
 * It is its own platform, not a verb on the metadata platform: parsing a whole
 * page is slower and heavier than a preview, so it runs in its own process and
 * job queue.
 */

import type {
    ActivityStream,
    Logger,
    PlatformCallback,
    PlatformConfig,
    PlatformInterface,
    PlatformSession,
} from "@sockethub/schemas";
import { markExpectedError, toError } from "@sockethub/util/error";
import { createGuardedDispatcher, redactUrl } from "@sockethub/util/net";
import packageJson from "../package.json" with { type: "json" };
import {
    availabilityUrl,
    MAX_AVAILABILITY_BYTES,
    parseAvailability,
    WAYBACK_AVAILABILITY_URL,
    WAYBACK_SNAPSHOT_BASE,
} from "./archive";
import {
    DEFAULT_ARTICLE_CONCURRENCY,
    liveBudgetMs,
    resolveArticleConfig,
} from "./config";
import { type ExtractedArticle, extractArticle } from "./extract";
import {
    ArticleFailure,
    type Dispatcher,
    decodeHtml,
    type FailureCode,
    fetchBody,
} from "./fetch";
import { PlatformArticleSchema } from "./schema";

/** Override per deployment via `packageConfig.userAgent`. */
const DEFAULT_USER_AGENT = `Mozilla/5.0 (compatible; SockethubBot/${packageJson.version}; +https://sockethub.org)`;
const HTML_ACCEPT = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1";

/** Live failures after which an archived copy is tried, when allowed. */
const ARCHIVE_ON: ReadonlySet<FailureCode> = new Set([
    "not-found",
    "origin-refused",
    "origin-error",
    "timeout",
    "no-article",
]);

interface Found {
    url: string;
    article: ExtractedArticle;
}

export default class Article implements PlatformInterface {
    private readonly log: Logger;
    private dispatcher?: Dispatcher;
    /** Wayback Machine endpoints; replaced in tests with a local stand-in. */
    archiveAvailabilityUrl = WAYBACK_AVAILABILITY_URL;
    archiveSnapshotBase = WAYBACK_SNAPSHOT_BASE;
    config: PlatformConfig = {
        persist: false,
        // Parsing is synchronous and holds the page in memory several times
        // over, so run fewer at once than the stateless default.
        concurrency: DEFAULT_ARTICLE_CONCURRENCY,
    };

    constructor(session: PlatformSession) {
        this.log = session.log;
    }

    get schema() {
        return PlatformArticleSchema;
    }

    isInitialized(): boolean {
        return true;
    }

    /**
     * The SSRF-guarded dispatcher, created on the first job (its settings
     * come from packageConfig, fixed by then) and reused so connections are
     * pooled. It refuses private addresses on every redirect hop and aborts
     * any response over `maxBytes`.
     */
    private getDispatcher(maxBytes: number, timeoutMs: number): Dispatcher {
        if (!this.dispatcher) {
            this.dispatcher = createGuardedDispatcher({
                allowPrivateAddresses:
                    this.config.allowPrivateAddresses === true,
                // The availability answer has its own, smaller cap when read.
                maxResponseBytes: Math.max(maxBytes, MAX_AVAILABILITY_BYTES),
                // Backstop for a silent socket; a second past the job's own
                // deadline, because undici's timers are coarse.
                timeoutMs: timeoutMs + 1000,
            });
        }
        return this.dispatcher;
    }

    private userAgent(): string {
        return typeof this.config.userAgent === "string" &&
            this.config.userAgent
            ? this.config.userAgent
            : DEFAULT_USER_AGENT;
    }

    /** Fetch a page and extract its article. `extractFrom` is what links resolve against. */
    private async readPage(
        url: string,
        deadline: number,
        extractFrom?: string,
    ): Promise<Found> {
        const config = resolveArticleConfig(this.config);
        const page = await fetchBody(url, {
            dispatcher: this.getDispatcher(config.maxBytes, config.timeoutMs),
            userAgent: this.userAgent(),
            accept: HTML_ACCEPT,
            maxBytes: config.maxBytes,
            deadline,
            requireHtml: true,
        });
        const html = decodeHtml(page.bytes, page.contentType);
        const base = extractFrom ?? page.url;
        const article = extractArticle(html, base);
        // Extraction is synchronous and cannot be cut short; a result that
        // arrives after the deadline is still a timeout.
        if (Date.now() > deadline) {
            throw new ArticleFailure(
                "timeout",
                page.url,
                "page not extracted in time",
            );
        }
        if (!article) {
            throw new ArticleFailure(
                "no-article",
                page.url,
                "no readable article text on the page",
            );
        }
        return { url: base, article };
    }

    /** The closest Wayback Machine snapshot, if it holds a readable article. */
    private async readArchive(pageUrl: string, deadline: number) {
        const config = resolveArticleConfig(this.config);
        const answer = await fetchBody(
            availabilityUrl(this.archiveAvailabilityUrl, pageUrl),
            {
                dispatcher: this.getDispatcher(
                    config.maxBytes,
                    config.timeoutMs,
                ),
                userAgent: this.userAgent(),
                accept: "application/json",
                maxBytes: MAX_AVAILABILITY_BYTES,
                deadline,
            },
        );
        const snapshot = parseAvailability(
            new TextDecoder().decode(answer.bytes),
            pageUrl,
            this.archiveSnapshotBase,
        );
        if (!snapshot) return undefined;
        const found = await this.readPage(snapshot.rawUrl, deadline, pageUrl);
        return { ...found, snapshot };
    }

    /**
     * Return the readable text of the page in `actor.id` as markdown. With
     * `object.archive`, a page that fails live is read from its closest
     * Wayback Machine snapshot instead, unless the operator turned that off.
     */
    async fetch(job: ActivityStream, cb: PlatformCallback) {
        const fail = (code: string, url: string, detail: string) =>
            cb(
                markExpectedError(
                    new Error(
                        `article fetch failed (${code}) for ${redactUrl(url)}: ${detail}`,
                    ),
                ),
            );
        const requested = String(job.actor?.id ?? "");
        let url: URL;
        try {
            url = new URL(requested);
        } catch {
            fail("invalid-url", requested, "not a valid URL");
            return;
        }
        if (url.protocol !== "http:" && url.protocol !== "https:") {
            fail("invalid-url", requested, "only http(s) URLs can be fetched");
            return;
        }
        if (url.username || url.password) {
            fail(
                "invalid-url",
                requested,
                "URLs with credentials cannot be fetched",
            );
            return;
        }

        const config = resolveArticleConfig(this.config);
        const object = job.object as { archive?: unknown } | undefined;
        const withArchive = object?.archive === true && config.archiveFallback;
        const start = Date.now();
        const deadline = start + config.timeoutMs;
        this.log.debug(`fetching article ${redactUrl(url.href)}`);

        let found: Found & { snapshot?: { url: string; time: string } };
        try {
            found = await this.readPage(
                url.href,
                start + liveBudgetMs(config.timeoutMs, withArchive),
            );
        } catch (caught) {
            const err =
                caught instanceof ArticleFailure
                    ? caught
                    : new ArticleFailure(
                          "fetch-failed",
                          url.href,
                          toError(caught).message,
                      );
            if (!withArchive || !ARCHIVE_ON.has(err.code)) {
                fail(err.code, err.url, err.detail);
                return;
            }
            this.log.debug(
                `live fetch failed (${err.code}); trying the archive for ${redactUrl(url.href)}`,
            );
            const archived = await this.readArchive(url.href, deadline).catch(
                (archiveErr) => {
                    this.log.debug(
                        `archive fallback failed: ${toError(archiveErr).message}`,
                    );
                    return undefined;
                },
            );
            if (!archived) {
                fail(
                    err.code,
                    err.url,
                    `${err.detail}; no usable archived copy`,
                );
                return;
            }
            found = archived;
        }

        const { article, snapshot } = found;
        job.object = {
            type: "article",
            url: found.url,
            title: article.title,
            ...(article.author ? { author: article.author } : {}),
            ...(article.published ? { published: article.published } : {}),
            ...(article.siteName ? { siteName: article.siteName } : {}),
            ...(article.language ? { language: article.language } : {}),
            ...(article.summary ? { summary: article.summary } : {}),
            mediaType: "text/markdown",
            content: article.content,
            wordCount: article.wordCount,
            confidence: article.confidence,
            source: snapshot ? "archive" : "live",
            ...(snapshot
                ? { archived: { url: snapshot.url, time: snapshot.time } }
                : {}),
            ...(!snapshot && article.paywalled ? { partial: true } : {}),
        };
        cb(null, job);
    }

    cleanup(cb: PlatformCallback) {
        // Release the guarded dispatcher's pooled connections on shutdown.
        this.dispatcher?.close().catch(() => {});
        cb();
    }
}
