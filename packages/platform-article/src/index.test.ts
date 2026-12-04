import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
    addPlatformContext,
    addPlatformSchema,
    validateActivityStreamResponse,
} from "@sockethub/schemas";
import { isExpectedError } from "@sockethub/util/error";
import Article from "./index";
import { PlatformArticleSchema } from "./schema";
import { markedArticle, page, paragraphs, shortPage } from "./test-fixtures/pages";

addPlatformSchema(PlatformArticleSchema.responses, "article/responses");
addPlatformSchema(PlatformArticleSchema.messages, "article/messages");
addPlatformContext("article", PlatformArticleSchema.contextUrl);

const CONTEXT = [
    "https://www.w3.org/ns/activitystreams",
    "https://sockethub.org/ns/context/v1.jsonld",
    PlatformArticleSchema.contextUrl,
];

interface Reply {
    status?: number;
    headers?: Record<string, string>;
    body?: string | Uint8Array;
    /** Never answer. */
    hang?: boolean;
    /** Answer after this long. */
    delayMs?: number;
}

type Handler = (path: string, query: URLSearchParams) => Reply;

let origin: Server;
let base: string;
let handler: Handler;
let requests: string[] = [];

const html = (body: string, headers: Record<string, string> = {}): Reply => ({
    headers: { "content-type": "text/html; charset=utf-8", ...headers },
    body,
});

let errorsLogged: string[] = [];
const newPlatform = () =>
    new Article({
        log: {
            debug() {},
            error(message: string) {
                errorsLogged.push(message);
            },
        },
        // biome-ignore lint/suspicious/noExplicitAny: minimal fake session
    } as any);

function run(
    url: string,
    object?: Record<string, unknown>,
    config: Record<string, unknown> = {},
    setup?: (platform: Article) => void,
): Promise<{ err: Error | null; result: unknown; ms: number }> {
    const platform = newPlatform();
    Object.assign(platform.config, { allowPrivateAddresses: true }, config);
    platform.archiveAvailabilityUrl = `${base}/wayback/available`;
    platform.archiveSnapshotBase = `${base}/web`;
    setup?.(platform);
    const job = {
        "@context": CONTEXT,
        type: "fetch",
        actor: { id: url, type: "website" },
        ...(object ? { object } : {}),
    };
    const started = Date.now();
    return new Promise((resolve) => {
        // biome-ignore lint/suspicious/noExplicitAny: test job
        platform.fetch(job as any, (err, result) => {
            resolve({
                err: (err as Error | null) ?? null,
                result,
                ms: Date.now() - started,
            });
        });
    });
}

// biome-ignore lint/suspicious/noExplicitAny: test result shape
const objectOf = (result: unknown) => (result as any).object;

beforeAll(async () => {
    origin = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://origin");
        requests.push(url.pathname + url.search);
        const reply = handler(url.pathname, url.searchParams);
        if (reply.hang) return;
        setTimeout(() => {
            res.writeHead(reply.status ?? 200, reply.headers ?? {});
            res.end(reply.body ?? "");
        }, reply.delayMs ?? 0);
    });
    await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;
});

afterAll(() => {
    origin.closeAllConnections();
    origin.close();
});

beforeEach(() => {
    requests = [];
    errorsLogged = [];
});

describe("fetch", () => {
    it("returns the article after redirects, in the strict response shape", async () => {
        handler = (path) =>
            path === "/old"
                ? { status: 301, headers: { location: "/blog/a-post" } }
                : html(markedArticle);
        const { err, result } = await run(`${base}/old`);
        expect(err).toBeNull();
        const object = objectOf(result);
        expect(object).toMatchObject({
            type: "article",
            url: `${base}/blog/a-post`,
            title: "A post",
            author: "Ada Example",
            published: "2026-03-01T09:00:00Z",
            siteName: "Example Blog",
            language: "en",
            mediaType: "text/markdown",
            wordCount: 360,
            confidence: "high",
            source: "live",
        });
        expect(object.content).toStartWith("# A post\n\n");
        expect(object.partial).toBeUndefined();
        expect(object.archived).toBeUndefined();
        expect(validateActivityStreamResponse(result as never)).toEqual("");
    });

    it("sends the bot user agent, or the operator's", async () => {
        let agent = "";
        const server = createServer((req, res) => {
            agent = String(req.headers["user-agent"]);
            res.writeHead(200, { "content-type": "text/html" });
            res.end(markedArticle);
        });
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
        const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
        try {
            await run(url);
            expect(agent).toContain("SockethubBot/");
            await run(url, undefined, { userAgent: "MyDeployment/1.0" });
            expect(agent).toBe("MyDeployment/1.0");
        } finally {
            server.close();
        }
    });

    it("marks a page that declares itself paywalled as partial", async () => {
        handler = () =>
            html(
                page({
                    head: `<script type="application/ld+json">${JSON.stringify({
                        "@type": "NewsArticle",
                        isAccessibleForFree: false,
                    })}</script>`,
                    body: `<article>${paragraphs(6, 40)}</article>`,
                }),
            );
        const { result } = await run(`${base}/paid`);
        expect(objectOf(result).partial).toBe(true);
        expect(validateActivityStreamResponse(result as never)).toEqual("");
    });

    it("follows a meta refresh once, to the page's new address", async () => {
        const refresh = (to: string) =>
            html(
                `<html><head><noscript><meta http-equiv="refresh" content="0; url=${to}"></noscript></head><body></body></html>`,
            );
        handler = (path) =>
            path === "/2015/rust-1.0.html"
                ? refresh("/2015/rust-1.0/")
                : path === "/loop"
                  ? refresh("/loop2")
                  : path === "/loop2"
                    ? refresh("/loop")
                    : html(markedArticle);
        const { err, result } = await run(`${base}/2015/rust-1.0.html`);
        expect(err).toBeNull();
        expect(objectOf(result).url).toBe(`${base}/2015/rust-1.0/`);
        expect(objectOf(result).title).toBe("A post");

        const looped = await run(`${base}/loop`);
        expect(looped.err?.message).toContain("(no-article)");
        expect(requests.filter((r) => r.startsWith("/loop"))).toEqual([
            "/loop",
            "/loop2",
        ]);
    });

    it("keeps serving other jobs while one page is being extracted", async () => {
        // Nested lists with many items: seconds of Readability and turndown.
        const lists = `${"<ul><li>".repeat(45)}${"<li>item words here</li>".repeat(20000)}${"</li></ul>".repeat(45)}`;
        handler = (path) =>
            path === "/lists"
                ? html(page({ body: `${paragraphs(5, 60)}${lists}` }))
                : html(markedArticle);
        const started = Date.now();
        const slow = run(`${base}/lists`, undefined, { timeoutMs: 1500 });
        await new Promise((r) => setTimeout(r, 300));
        const quick = await run(`${base}/post`);
        expect(quick.err).toBeNull();
        // Done while the other page is still being extracted.
        expect(Date.now() - started).toBeLessThan(1200);
        const { err } = await slow;
        expect(err?.message).toContain("(timeout)");
    });

    it("returns a live article that is extracted after the live budget but before the deadline", async () => {
        handler = (path) =>
            path.startsWith("/wayback")
                ? { headers: { "content-type": "application/json" }, body: "{}" }
                : {
                      ...html(page({ body: `<article>${paragraphs(2000, 60)}</article>` })),
                      delayMs: 940,
                  };
        // A 2 s deadline with the archive requested gives the live fetch 1 s.
        const { err, result, ms } = await run(
            `${base}/late`,
            { type: "article", archive: true },
            { timeoutMs: 2000, maxBytes: 10 * 1024 * 1024 },
        );
        expect(err).toBeNull();
        expect(objectOf(result).source).toBe("live");
        expect(ms).toBeGreaterThan(1000);
        expect(requests.some((r) => r.startsWith("/wayback"))).toBe(false);
    });

    it("decodes a page that is not UTF-8", async () => {
        const body = page({
            title: "Café",
            body: `<article><p>Café crème.</p>${paragraphs(6, 40)}</article>`,
        });
        handler = () => ({
            headers: { "content-type": "text/html; charset=iso-8859-1" },
            body: Uint8Array.from(body, (c) => c.charCodeAt(0)),
        });
        const { result } = await run(`${base}/latin1`);
        expect(objectOf(result).title).toBe("Café");
        expect(objectOf(result).content).toContain("Café crème.");
    });

    describe("failures", () => {
        async function failure(
            url: string,
            object?: Record<string, unknown>,
            config?: Record<string, unknown>,
        ) {
            const { err, result, ms } = await run(url, object, config);
            expect(result).toBeUndefined();
            expect(err).toBeInstanceOf(Error);
            expect(isExpectedError(err)).toBe(true);
            return { message: (err as Error).message, ms };
        }

        it("invalid-url", async () => {
            for (const url of [
                "not a url",
                "ftp://example.com/a",
                "https://ada:s3cret@example.com/a",
            ]) {
                expect((await failure(url)).message).toStartWith(
                    "article fetch failed (invalid-url) for ",
                );
            }
        });

        it("not-found, origin-refused and origin-error from the status", async () => {
            const cases: Array<[number, string]> = [
                [404, "not-found"],
                [410, "not-found"],
                [401, "origin-refused"],
                [403, "origin-refused"],
                [429, "origin-refused"],
                [451, "origin-refused"],
                [500, "origin-error"],
                [302, "origin-error"],
            ];
            for (const [status, code] of cases) {
                handler = () => ({ ...html(markedArticle), status });
                const { message } = await failure(`${base}/s${status}`);
                expect(message).toBe(
                    `article fetch failed (${code}) for ${base}/s${status}: HTTP ${status}`,
                );
            }
        });

        it("origin-refused for a 403 whose body is an article-length block page", async () => {
            handler = () => ({ ...html(markedArticle), status: 403 });
            expect((await failure(`${base}/blocked`)).message).toContain(
                "(origin-refused)",
            );
        });

        it("timeout when the origin does not answer in timeoutMs", async () => {
            handler = () => ({ hang: true });
            const { message, ms } = await failure(`${base}/hang`, undefined, {
                timeoutMs: 300,
            });
            expect(message).toContain("(timeout)");
            expect(ms).toBeLessThan(1500);
        });

        it("too-large from Content-Length or from the body read", async () => {
            const big = markedArticle.padEnd(4096, " ");
            handler = () => html(big);
            expect(
                (await failure(`${base}/big`, undefined, { maxBytes: 1024 }))
                    .message,
            ).toContain("(too-large)");
            const chunked = createServer((_req, res) => {
                res.writeHead(200, { "content-type": "text/html" });
                res.write(big);
                res.end(big);
            });
            await new Promise<void>((r) => chunked.listen(0, "127.0.0.1", r));
            try {
                const port = (chunked.address() as AddressInfo).port;
                expect(
                    (
                        await failure(`http://127.0.0.1:${port}/`, undefined, {
                            maxBytes: 5000,
                        })
                    ).message,
                ).toContain("(too-large)");
            } finally {
                chunked.close();
            }
        });

        it("not-html for a PDF, JSON or untyped response", async () => {
            for (const type of ["application/pdf", "application/json", ""]) {
                handler = () => ({
                    headers: type ? { "content-type": type } : {},
                    body: "%PDF-1.7",
                });
                expect((await failure(`${base}/file`)).message).toContain(
                    "(not-html)",
                );
            }
        });

        it("timeout when extraction runs past the deadline, which stops it", async () => {
            handler = () =>
                html(page({ body: `<article>${paragraphs(8000, 60)}</article>` }));
            const started = Date.now();
            const { message } = await failure(`${base}/huge`, undefined, {
                timeoutMs: 300,
                maxBytes: 10 * 1024 * 1024,
            });
            expect(message).toContain("(timeout)");
            expect(message).toContain("page not extracted in time");
            expect(Date.now() - started).toBeLessThan(1500);
        });

        it("not-html for a large PDF, before its size is checked", async () => {
            handler = () => ({
                headers: {
                    "content-type": "application/pdf",
                    "content-length": "4096",
                },
                body: "%PDF".padEnd(4096, " "),
            });
            const { message } = await failure(`${base}/big.pdf`, undefined, {
                maxBytes: 1024,
            });
            expect(message).toContain("(not-html)");
        });

        it("fetch-failed for a refused connection, with a fixed detail", async () => {
            const closed = createServer();
            await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
            const port = (closed.address() as AddressInfo).port;
            await new Promise((r) => closed.close(r));
            const { message } = await failure(`http://127.0.0.1:${port}/a`);
            expect(message).toBe(
                `article fetch failed (fetch-failed) for http://127.0.0.1:${port}/a: network error (ECONNREFUSED)`,
            );
        });

        it("too-large for a page nested too deeply, before any time is spent on it", async () => {
            handler = () =>
                html(
                    page({
                        body: `${paragraphs(5, 60)}${"<div>".repeat(2000)}x${"</div>".repeat(2000)}${paragraphs(5, 60)}`,
                    }),
                );
            const { message, ms } = await failure(`${base}/deep`);
            expect(message).toContain("(too-large)");
            expect(message).toContain("nested more than");
            expect(ms).toBeLessThan(2000);
        });

        it("too-large when the markdown is larger than maxBytes", async () => {
            // Nested quotes repeat their markers on every line.
            const quoted = `${"<blockquote>".repeat(60)}${paragraphs(400, 10)}${"</blockquote>".repeat(60)}`;
            handler = () => html(page({ body: `<article>${quoted}</article>` }));
            const { message } = await failure(`${base}/quoted`, undefined, {
                maxBytes: 64 * 1024,
            });
            expect(message).toContain("(too-large)");
            expect(message).toContain("article text is larger than 65536 bytes");
        });

        it("no-article, logged, when extraction throws", async () => {
            handler = () => html(markedArticle);
            const { err } = await run(`${base}/post`, undefined, {}, (platform) => {
                platform.extractor = async () => {
                    throw new Error("Maximum call stack size exceeded");
                };
            });
            expect(err?.message).toBe(
                `article fetch failed (no-article) for ${base}/post: the page could not be extracted`,
            );
            expect(isExpectedError(err)).toBe(true);
            expect(errorsLogged).toEqual([
                `article extraction failed for ${base}/post: Maximum call stack size exceeded`,
            ]);
        });

        it("no-article, logged, when Readability throws", async () => {
            handler = () => html(markedArticle);
            const { err } = await run(`${base}/post`, undefined, {}, (platform) => {
                platform.extractor = async () => ({ error: "boom" });
            });
            expect(err?.message).toContain("(no-article)");
            expect(err?.message).toContain("the page could not be extracted");
            expect(errorsLogged).toEqual([
                `article extraction failed for ${base}/post: boom`,
            ]);
        });

        it("logs a Readability exception even when an article is still found", async () => {
            handler = () => html(markedArticle);
            const { err } = await run(`${base}/post`, undefined, {}, (platform) => {
                const real = platform.extractor;
                platform.extractor = async (input, deadline) => ({
                    ...(await real(input, deadline)),
                    error: "boom",
                });
            });
            expect(err).toBeNull();
            expect(errorsLogged).toEqual([
                `article extraction failed for ${base}/post: boom`,
            ]);
        });

        it("no-article for a short page or a JavaScript shell", async () => {
            handler = () => html(shortPage);
            expect((await failure(`${base}/short`)).message).toContain(
                "(no-article)",
            );
            handler = () =>
                html('<html><body><div id="app"></div><script src="/a.js"></script></body></html>');
            expect((await failure(`${base}/app`)).message).toContain(
                "(no-article)",
            );
        });
    });
});

describe("archive fallback", () => {
    const SNAPSHOT = "20240102030405";
    const archived = page({
        title: "From the archive",
        body: `<article><p><a href="/related">a related page</a></p>${paragraphs(6, 40)}</article>`,
    });

    /** The live page answers `live`; archive.org answers with `snapshot`. */
    function archive(
        live: Reply,
        snapshot: Reply = html(archived),
        closest: unknown = {
            available: true,
            status: "200",
            timestamp: SNAPSHOT,
        },
    ): Handler {
        return (path) => {
            if (path === "/wayback/available") {
                return {
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ archived_snapshots: { closest } }),
                };
            }
            if (path.startsWith("/web/")) return snapshot;
            return live;
        };
    }

    it("reads the snapshot when the live page fails and archive is requested", async () => {
        handler = archive({ status: 403, body: "Access denied" });
        const pageUrl = `${base}/gone/post`;
        const { err, result } = await run(pageUrl, {
            type: "article",
            archive: true,
        });
        expect(err).toBeNull();
        const object = objectOf(result);
        expect(object.source).toBe("archive");
        expect(object.url).toBe(pageUrl);
        expect(object.title).toBe("From the archive");
        expect(object.archived).toEqual({
            url: `${base}/web/${SNAPSHOT}/${pageUrl}`,
            time: "2024-01-02T03:04:05Z",
        });
        // Links resolve against the original page, not the archive.
        expect(object.content).toContain(`[a related page](${base}/related)`);
        expect(requests).toEqual([
            "/gone/post",
            `/wayback/available?url=${encodeURIComponent(pageUrl)}`,
            `/web/${SNAPSHOT}id_/${pageUrl}`,
        ]);
        expect(validateActivityStreamResponse(result as never)).toEqual("");
    });

    it("is not used unless the request asks for it", async () => {
        handler = archive({ status: 404 });
        for (const object of [undefined, { type: "article" }, { type: "article", archive: false }]) {
            requests = [];
            const { err } = await run(`${base}/missing`, object);
            expect(err?.message).toBe(
                `article fetch failed (not-found) for ${base}/missing: HTTP 404`,
            );
            expect(requests).toEqual(["/missing"]);
        }
    });

    it("is not used when the operator turned it off", async () => {
        handler = archive({ status: 404 });
        const { err } = await run(
            `${base}/missing`,
            { type: "article", archive: true },
            { archiveFallback: false },
        );
        expect(err?.message).toContain("(not-found)");
        expect(requests).toEqual(["/missing"]);
    });

    it("is used after a timeout or no-article, but not after not-html", async () => {
        handler = archive(html("<html><body><p>Loading…</p></body></html>"));
        const noArticle = await run(`${base}/shell`, { type: "article", archive: true });
        expect(objectOf(noArticle.result).source).toBe("archive");

        handler = archive({ hang: true });
        const slow = await run(
            `${base}/slow`,
            { type: "article", archive: true },
            { timeoutMs: 1000 },
        );
        expect(objectOf(slow.result).source).toBe("archive");

        requests = [];
        handler = archive({ headers: { "content-type": "application/pdf" }, body: "%PDF" });
        const pdf = await run(`${base}/doc.pdf`, { type: "article", archive: true });
        expect(pdf.err?.message).toContain("(not-html)");
        expect(requests).toEqual(["/doc.pdf"]);
    });

    it("reports the live failure when no usable snapshot exists", async () => {
        const cases: Array<[string, Handler]> = [
            ["missing", archive({ status: 403 }, undefined, null)],
            ["unavailable", archive({ status: 403 }, undefined, { available: false })],
            [
                "not 200",
                archive({ status: 403 }, undefined, {
                    available: true,
                    status: "404",
                    timestamp: SNAPSHOT,
                }),
            ],
            ["under 50 words", archive({ status: 403 }, html(shortPage))],
            ["snapshot fails", archive({ status: 403 }, { status: 503 })],
        ];
        for (const [, h] of cases) {
            handler = h;
            const { err } = await run(`${base}/walled`, {
                type: "article",
                archive: true,
            });
            expect(err?.message).toBe(
                `article fetch failed (origin-refused) for ${base}/walled: HTTP 403; no usable archived copy`,
            );
            expect(isExpectedError(err)).toBe(true);
        }
    });

    it("finishes within timeoutMs when the live page and the archive both hang", async () => {
        handler = () => ({ hang: true });
        const { err, ms } = await run(
            `${base}/hang`,
            { type: "article", archive: true },
            { timeoutMs: 1000 },
        );
        expect(err?.message).toContain("(timeout)");
        expect(err?.message).toContain("no usable archived copy");
        expect(ms).toBeGreaterThanOrEqual(900);
        expect(ms).toBeLessThan(1500);
    });
});
