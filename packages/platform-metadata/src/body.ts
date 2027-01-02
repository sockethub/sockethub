import { DEFAULT_MAX_RESPONSE_BYTES } from "@sockethub/util/net";
import { detect } from "chardet";

/**
 * Largest metadata response read, counted after decompression. The guarded
 * dispatcher's cap counts bytes on the wire, and a few kilobytes of gzip can
 * expand far past that.
 */
export const MAX_METADATA_BYTES = DEFAULT_MAX_RESPONSE_BYTES;

/** How much of a page is searched for a meta charset. */
const CHARSET_SNIFF_BYTES = 64 * 1024;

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
 * runtime does not know, such as `cp932`.
 */
export function decodeHtml(
    bytes: Uint8Array,
    contentType?: string | null,
): string {
    const head = new TextDecoder("latin1").decode(
        bytes.subarray(0, CHARSET_SNIFF_BYTES),
    );
    // The repeat is bounded so a page of unclosed tags stays cheap to search.
    const declared = [
        /<meta\b[^>]{0,512}?charset\s*=\s*["']?([^"'\s;>]+)/i.exec(head)?.[1],
        /charset\s*=\s*["']?([^"'\s;]+)/i.exec(contentType ?? "")?.[1],
    ];
    const decoder =
        declared.map(decoderFor).find(Boolean) ??
        decoderFor(detect(bytes)) ??
        new TextDecoder();
    return decoder.decode(bytes);
}

/** A decoder for `charset`, or undefined when the runtime has none. */
function decoderFor(charset?: string | null): TextDecoder | undefined {
    if (!charset) return undefined;
    try {
        return new TextDecoder(charset);
    } catch {
        return undefined;
    }
}
