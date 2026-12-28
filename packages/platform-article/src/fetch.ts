/**
 * Fetching a page: a deadline-bound request through the guarded dispatcher,
 * a byte-capped body read, and charset decoding.
 */

import { toError } from "@sockethub/util/error";
import {
    type createGuardedDispatcher,
    getHttpTransport,
} from "@sockethub/util/net";

const { fetch: undiciFetch } = getHttpTransport();

export type FailureCode =
    | "invalid-url"
    | "not-found"
    | "origin-refused"
    | "origin-error"
    | "timeout"
    | "too-large"
    | "not-html"
    | "no-article"
    | "fetch-failed";

/** A failed job step, carrying the code and URL the client is told about. */
export class ArticleFailure extends Error {
    constructor(
        readonly code: FailureCode,
        readonly url: string,
        readonly detail: string,
    ) {
        super(detail);
    }
}

export type Dispatcher = ReturnType<typeof createGuardedDispatcher>;

export interface FetchOptions {
    dispatcher: Dispatcher;
    userAgent: string;
    accept: string;
    maxBytes: number;
    /** Epoch ms after which the request and body read are abandoned. */
    deadline: number;
    /** Refuse anything that is not HTML before reading the body. */
    requireHtml?: boolean;
}

export interface FetchedBody {
    url: string;
    contentType: string;
    bytes: Uint8Array;
}

/** undici wraps network failures as "fetch failed" with the reason as `cause`. */
function errorCause(err: Error): Error & { code?: string } {
    const cause = (err as { cause?: unknown }).cause;
    return cause instanceof Error ? cause : err;
}

/**
 * A fixed description of a network failure. undici's own messages can quote
 * the request URL, credentials included.
 */
function networkDetail(error: Error): string {
    const cause = errorCause(error);
    if (cause.message.startsWith("blocked non-public address")) {
        return "blocked non-public address";
    }
    return typeof cause.code === "string" && /^[A-Z_]{1,40}$/.test(cause.code)
        ? `network error (${cause.code})`
        : "network error";
}

function timedOut(error: Error): boolean {
    const cause = errorCause(error);
    return (
        error.name === "TimeoutError" ||
        error.name === "AbortError" ||
        cause.name === "TimeoutError" ||
        cause.name === "AbortError" ||
        cause.code === "UND_ERR_CONNECT_TIMEOUT" ||
        cause.code === "UND_ERR_HEADERS_TIMEOUT" ||
        cause.code === "UND_ERR_BODY_TIMEOUT"
    );
}

function timeoutError(): Error {
    return Object.assign(new Error("deadline passed"), {
        name: "TimeoutError",
    });
}

/**
 * Enforce a deadline independently of a dependency's AbortSignal handling:
 * undici requests in a platform child have stayed pending after their signal
 * fired.
 */
export function withDeadline<T>(
    promise: Promise<T>,
    deadline: number,
): Promise<T> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(
            () => reject(timeoutError()),
            Math.max(1, deadline - Date.now()),
        );
        promise.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (err) => {
                clearTimeout(timer);
                reject(err);
            },
        );
    });
}

/** Thrown by {@link readCapped} when the body exceeds the byte limit. */
export class TooLargeError extends Error {}

/**
 * Read a response body into memory, stopping as soon as it exceeds
 * `maxBytes`, or when `signal` fires.
 */
export async function readCapped(
    body: ReadableStream<Uint8Array> | null,
    maxBytes: number,
    signal?: AbortSignal,
): Promise<Uint8Array> {
    if (!body) return new Uint8Array(0);
    if (signal?.aborted) {
        await body.cancel().catch(() => undefined);
        throw timeoutError();
    }
    const reader = body.getReader();
    const onAbort = () => {
        reader.cancel().catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort);
    try {
        const chunks: Uint8Array[] = [];
        let total = 0;
        while (true) {
            const { done, value } = await reader.read();
            if (signal?.aborted) throw timeoutError();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                throw new TooLargeError(`larger than ${maxBytes} bytes`);
            }
            chunks.push(value);
        }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
        }
        return bytes;
    } finally {
        signal?.removeEventListener("abort", onAbort);
    }
}

function statusCode(status: number): FailureCode {
    if (status === 404 || status === 410) return "not-found";
    if ([401, 403, 429, 451].includes(status)) return "origin-refused";
    return "origin-error";
}

/**
 * GET `url` and read its body. A non-2xx answer is always a failure and its
 * body is never read: block pages contain text.
 */
export async function fetchBody(
    url: string,
    options: FetchOptions,
    fetchImpl: typeof undiciFetch = undiciFetch,
): Promise<FetchedBody> {
    if (Date.now() >= options.deadline) {
        throw new ArticleFailure("timeout", url, "no time left to request");
    }
    const controller = new AbortController();
    const abortTimer = setTimeout(
        () => controller.abort(),
        Math.max(1, options.deadline - Date.now()),
    );
    try {
        let res: Awaited<ReturnType<typeof undiciFetch>>;
        try {
            res = await withDeadline(
                fetchImpl(url, {
                    dispatcher: options.dispatcher,
                    headers: {
                        accept: options.accept,
                        "user-agent": options.userAgent,
                    },
                    signal: controller.signal,
                }),
                options.deadline,
            );
        } catch (err) {
            controller.abort();
            const error = toError(err);
            if (timedOut(error)) {
                throw new ArticleFailure("timeout", url, "no response in time");
            }
            throw new ArticleFailure("fetch-failed", url, networkDetail(error));
        }
        const finalUrl = res.url || url;
        if (!res.ok) {
            await res.body?.cancel().catch(() => undefined);
            throw new ArticleFailure(
                statusCode(res.status),
                finalUrl,
                `HTTP ${res.status}`,
            );
        }
        const contentType = res.headers.get("content-type") ?? "";
        // Checked before the body is read, so a PDF is not downloaded only
        // to be refused.
        if (options.requireHtml && !isHtmlType(contentType)) {
            await res.body?.cancel().catch(() => undefined);
            throw new ArticleFailure(
                "not-html",
                finalUrl,
                `response is ${mediaTypeOf(contentType) || "untyped"}, not HTML`,
            );
        }
        const declaredLength = Number(res.headers.get("content-length"));
        if (declaredLength > options.maxBytes) {
            await res.body?.cancel().catch(() => undefined);
            throw new ArticleFailure(
                "too-large",
                finalUrl,
                `response is ${declaredLength} bytes; the limit is ${options.maxBytes}`,
            );
        }
        return {
            url: finalUrl,
            contentType,
            bytes: await readBody(res, finalUrl, options, controller),
        };
    } finally {
        clearTimeout(abortTimer);
    }
}

async function readBody(
    res: Awaited<ReturnType<typeof undiciFetch>>,
    url: string,
    options: FetchOptions,
    controller: AbortController,
): Promise<Uint8Array> {
    try {
        return await withDeadline(
            readCapped(
                res.body as ReadableStream<Uint8Array> | null,
                options.maxBytes,
                controller.signal,
            ),
            options.deadline,
        );
    } catch (err) {
        controller.abort();
        const error = toError(err);
        if (
            error instanceof TooLargeError ||
            errorCause(error).code === "UND_ERR_RES_EXCEEDED_MAX_SIZE"
        ) {
            throw new ArticleFailure(
                "too-large",
                url,
                `response is larger than ${options.maxBytes} bytes`,
            );
        }
        if (timedOut(error)) {
            throw new ArticleFailure(
                "timeout",
                url,
                "body not received in time",
            );
        }
        throw new ArticleFailure("fetch-failed", url, networkDetail(error));
    }
}

const HTML_TYPES = new Set(["text/html", "application/xhtml+xml"]);

/** The media type of a `Content-Type` header, lowercased, without parameters. */
export function mediaTypeOf(contentType: string): string {
    return contentType.split(";", 1)[0].trim().toLowerCase();
}

export function isHtmlType(contentType: string): boolean {
    return HTML_TYPES.has(mediaTypeOf(contentType));
}

function charsetParam(contentType: string): string | undefined {
    for (const param of contentType.split(";").slice(1)) {
        const [key, value] = param.split("=", 2);
        if (key?.trim().toLowerCase() === "charset" && value) {
            return value.trim().replace(/^["']|["']$/g, "");
        }
    }
    return undefined;
}

function decoderFor(label: string | undefined): TextDecoder | undefined {
    if (!label) return undefined;
    try {
        return new TextDecoder(label);
    } catch {
        return undefined;
    }
}

/**
 * The decoder for the first supported `<meta charset>` or `http-equiv`
 * charset in the first 1,024 bytes, as a browser's prescan finds it.
 */
function metaDecoder(bytes: Uint8Array): TextDecoder | undefined {
    const head = new TextDecoder("latin1")
        .decode(bytes.subarray(0, 1024))
        // The prescan skips comments, and so a commented-out declaration.
        .replace(/<!--[\s\S]*?(-->|$)/g, "");
    // A `>` inside a quoted value does not end the tag. The window bounds
    // the scan.
    for (const [tag] of head.matchAll(
        /<meta\s(?:[^>"']|"[^"]*"|'[^']*')*>/gi,
    )) {
        const attrs = new Map<string, string>();
        for (const [, name, a, b, c] of tag.matchAll(
            /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
        )) {
            const key = name.toLowerCase();
            if (!attrs.has(key)) attrs.set(key, (a ?? b ?? c ?? "").trim());
        }
        let label = attrs.get("charset");
        // Only a Content-Type pragma's `content` names a charset.
        if (
            !label &&
            attrs.get("http-equiv")?.toLowerCase() === "content-type"
        ) {
            label = /charset\s*=\s*["']?\s*([\w.:-]{1,40})/i.exec(
                attrs.get("content") ?? "",
            )?.[1];
        }
        const decoder = decoderFor(label);
        if (!decoder) continue;
        // The declaration was found by reading the bytes as ASCII, so the
        // page cannot be UTF-16 under any of its names; browsers read it
        // as UTF-8.
        return decoder.encoding.startsWith("utf-16")
            ? new TextDecoder("utf-8")
            : decoder;
    }
    return undefined;
}

/** The encoding a byte order mark names, which outranks any declaration. */
function bomEncoding(bytes: Uint8Array): string | undefined {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        return "utf-8";
    }
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
    return undefined;
}

/**
 * Decode an HTML body by its byte order mark, else the charset from
 * `Content-Type`, then one declared in the page's first 1,024 bytes, then
 * UTF-8.
 */
export function decodeHtml(bytes: Uint8Array, contentType: string): string {
    const bom = bomEncoding(bytes);
    if (bom) return new TextDecoder(bom).decode(bytes);
    const decoder =
        decoderFor(charsetParam(contentType)) ??
        metaDecoder(bytes) ??
        new TextDecoder("utf-8");
    return decoder.decode(bytes);
}
