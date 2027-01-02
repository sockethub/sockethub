import { DEFAULT_MAX_RESPONSE_BYTES } from "@sockethub/util/net";
import { detect } from "chardet";

/**
 * Largest metadata response read, counted after decompression. The guarded
 * dispatcher's cap counts bytes on the wire, and a few kilobytes of gzip can
 * expand far past that.
 */
export const MAX_METADATA_BYTES = DEFAULT_MAX_RESPONSE_BYTES;

/** How much of a page is searched for a meta charset. Bounds the scan's cost. */
const CHARSET_SNIFF_BYTES = 8 * 1024;

/** Thrown when a decoded metadata response exceeds the byte limit. */
export class MetadataTooLargeError extends Error {
    constructor(maxBytes: number) {
        super(`response is larger than ${maxBytes} bytes`);
        this.name = "MetadataTooLargeError";
    }
}

type ResponseBody = Pick<Response, "body">;

/**
 * Read a response body into memory, stopping as soon as the decoded size
 * exceeds `maxBytes`.
 */
export async function readCappedBytes(
    res: ResponseBody,
    maxBytes = MAX_METADATA_BYTES,
): Promise<Uint8Array> {
    if (!res.body) return new Uint8Array();
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                throw new MetadataTooLargeError(maxBytes);
            }
            chunks.push(value);
        }
    } finally {
        reader.releaseLock();
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
    }
    return bytes;
}

/** `response.text()` with a size limit. Like it, always decodes UTF-8. */
export async function readCappedText(
    res: ResponseBody,
    maxBytes = MAX_METADATA_BYTES,
): Promise<string> {
    return new TextDecoder().decode(await readCappedBytes(res, maxBytes));
}

/** `response.json()` with a size limit. */
export async function readCappedJson(
    res: ResponseBody,
    maxBytes = MAX_METADATA_BYTES,
): Promise<unknown> {
    return JSON.parse(await readCappedText(res, maxBytes));
}

/**
 * Decode a page with the charset from its meta tag, then its Content-Type,
 * then a guess from the bytes: older pages often declare none, or one the
 * runtime does not know, such as `cp932`. A byte order mark outranks them all,
 * and the guess reads it.
 */
export function decodeHtml(
    bytes: Uint8Array,
    contentType?: string | null,
): string {
    const head = new TextDecoder("latin1").decode(
        bytes.subarray(0, CHARSET_SNIFF_BYTES),
    );
    let labels: string[] = [];
    if (!/^(\xef\xbb\xbf|\xff\xfe|\xfe\xff)/.test(head)) {
        labels = metaCharsets(head);
        if (!labels.length) labels = charsetParam(contentType);
    }
    const decoder =
        labels.map(decoderFor).find(Boolean) ??
        decoderFor(detect(bytes)) ??
        new TextDecoder();
    return decoder.decode(bytes);
}

/** Every charset the page's meta tags declare, in order. */
function metaCharsets(head: string): string[] {
    const labels: string[] = [];
    // A commented-out declaration does not count, and a `>` inside a quoted
    // value does not end the tag.
    for (const [tag] of head
        .replace(/<!--[\s\S]*?(-->|$)/g, "")
        .matchAll(/<meta\s(?:[^>"']|"[^"]*"|'[^']*')*>/gi)) {
        const attrs = new Map<string, string>();
        for (const [, name, a, b, c] of tag.matchAll(
            /([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g,
        )) {
            const key = name.toLowerCase();
            if (!attrs.has(key)) attrs.set(key, (a ?? b ?? c ?? "").trim());
        }
        const charset = attrs.get("charset");
        if (charset) labels.push(charset);
        // Only a Content-Type pragma's `content` names a charset.
        else if (attrs.get("http-equiv")?.toLowerCase() === "content-type")
            labels.push(...charsetParam(attrs.get("content")));
    }
    // The tag was readable as ASCII, so the page cannot be UTF-16.
    return labels.filter((label) => !/^utf-?16/i.test(label));
}

function charsetParam(contentType?: string | null): string[] {
    const label = /charset\s*=\s*["']?([^"'\s;]+)/i.exec(
        contentType ?? "",
    )?.[1];
    return label ? [label] : [];
}

/** A decoder for `charset`, or undefined when the runtime has none. */
function decoderFor(charset: string | null): TextDecoder | undefined {
    if (!charset) return undefined;
    try {
        return new TextDecoder(charset);
    } catch {
        return undefined;
    }
}
