import { DEFAULT_MAX_RESPONSE_BYTES } from "@sockethub/util/net";

/**
 * Largest metadata response read, counted after decompression. The guarded
 * dispatcher's cap counts bytes on the wire, and a few kilobytes of gzip can
 * expand far past that.
 */
export const MAX_METADATA_BYTES = DEFAULT_MAX_RESPONSE_BYTES;

/** Thrown when a decoded metadata response exceeds {@link MAX_METADATA_BYTES}. */
export class MetadataTooLargeError extends Error {
    constructor(maxBytes = MAX_METADATA_BYTES) {
        super(`response is larger than ${maxBytes} bytes`);
        this.name = "MetadataTooLargeError";
    }
}

interface ReadableResponse {
    body?: ReadableStream<Uint8Array> | null;
    arrayBuffer?: () => Promise<ArrayBuffer>;
    text?: () => Promise<string>;
    json?: () => Promise<unknown>;
}

/**
 * Read a response body into memory, stopping as soon as the decoded size
 * exceeds `maxBytes`. Test stubs that expose only `text()` or `json()` still
 * get a size check after the fact.
 */
export async function readCappedBytes(
    res: ReadableResponse,
    maxBytes = MAX_METADATA_BYTES,
): Promise<Uint8Array> {
    if (res.body && typeof res.body.getReader === "function") {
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
    if (typeof res.arrayBuffer === "function") {
        const bytes = new Uint8Array(await res.arrayBuffer());
        if (bytes.byteLength > maxBytes) {
            throw new MetadataTooLargeError(maxBytes);
        }
        return bytes;
    }
    if (typeof res.text === "function") {
        const bytes = new TextEncoder().encode(await res.text());
        if (bytes.byteLength > maxBytes) {
            throw new MetadataTooLargeError(maxBytes);
        }
        return bytes;
    }
    return new Uint8Array();
}

export async function readCappedText(
    res: ReadableResponse,
    maxBytes = MAX_METADATA_BYTES,
    contentType?: string | null,
): Promise<string> {
    return decodeHtml(await readCappedBytes(res, maxBytes), contentType);
}

export async function readCappedJson(
    res: ReadableResponse,
    maxBytes = MAX_METADATA_BYTES,
): Promise<unknown> {
    if (!res.body && typeof res.json === "function") {
        return res.json();
    }
    return JSON.parse(await readCappedText(res, maxBytes));
}

/** Decode HTML using the Content-Type charset, then a leading meta charset. */
export function decodeHtml(
    bytes: Uint8Array,
    contentType?: string | null,
): string {
    const headerCharset = charsetFrom(contentType ?? "");
    const sniff = new TextDecoder("latin1").decode(bytes.subarray(0, 1024));
    const metaCharset = charsetFrom(sniff);
    const charset = headerCharset || metaCharset || "utf-8";
    try {
        return new TextDecoder(charset).decode(bytes);
    } catch {
        return new TextDecoder("utf-8").decode(bytes);
    }
}

function charsetFrom(value: string): string | undefined {
    const match = /charset\s*=\s*["']?([^"';\s>]+)/i.exec(value);
    return match?.[1]?.trim();
}
