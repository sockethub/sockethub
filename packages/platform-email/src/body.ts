import type { MessageStructureObject } from "imapflow";
import { simpleParser } from "mailparser";

/** Largest range requested from the server in one FETCH. */
export const MAX_CHUNK_BYTES = 256 * 1024;
/** Decoded UTF-8 bytes returned per message, shared by plain text and HTML. */
export const MAX_BODY_BYTES = 256 * 1024;
/**
 * Encoded bytes transferred per message. Quoted-printable can take over three
 * bytes for each decoded one, so this leaves room for a full body budget.
 */
export const MAX_TRANSFER_BYTES = 4 * MAX_CHUNK_BYTES;
const MAX_BODY_PARTS = 20;

/** Read a byte range of one MIME part, or nothing if the server has no data. */
export type FetchPart = (
    part: string,
    start: number,
    maxLength: number,
) => Promise<Buffer | undefined>;

export interface MessageBody {
    content: string;
    html?: string;
    bodyOmitted: boolean;
    bodyTruncated: boolean;
    /** Encoded bytes transferred. */
    bytes: number;
}

/**
 * A leaf part with the IMAP section number that fetches it, and the section of
 * the multipart/alternative that holds it, if any.
 */
export type BodyPart = MessageStructureObject & {
    part: string;
    alternative?: string;
};

/**
 * Some senders label an HTML document as text/plain, or do not label it at all.
 * Only a leading doctype or html tag counts, so plain text about HTML is kept.
 */
const HTML_DOCUMENT = /^\s*<(?:!doctype\s+html|html)[\s>]/i;

/** Select displayable text parts, plain text first, skipping attachments. */
export function bodyParts(structure?: MessageStructureObject): BodyPart[] {
    const plain: BodyPart[] = [];
    const html: BodyPart[] = [];
    // Named parts are listed as attachments, but some mail names its only body.
    const named: BodyPart[] = [];
    const pending: {
        node: MessageStructureObject;
        section: string;
        insideNamed: boolean;
        alternative?: string;
    }[] = [];
    const join = (section: string, index: number) =>
        section ? `${section}.${index}` : `${index}`;
    // Sections are numbered here because imapflow leaves a single-part message
    // unnumbered and gives a forwarded message's only part its wrapper's number,
    // which would fetch the whole forwarded message.
    const pushMessage = (
        node: MessageStructureObject,
        section: string,
        insideNamed: boolean,
    ) =>
        pending.push({
            node,
            section: node.type.startsWith("multipart/")
                ? section
                : join(section, 1),
            insideNamed,
        });
    if (structure) pushMessage(structure, "", false);
    while (pending.length) {
        const next = pending.pop();
        if (!next) continue;
        const { node, section } = next;
        if (node.disposition && node.disposition !== "inline") continue;
        const isNamed = Boolean(
            next.insideNamed ||
                node.parameters?.name ||
                node.dispositionParameters?.filename,
        );
        const children = node.childNodes ?? [];
        if (node.type.startsWith("multipart/")) {
            for (let index = children.length; index > 0; index--)
                pending.push({
                    node: children[index - 1],
                    section: join(section, index),
                    insideNamed: isNamed,
                    alternative:
                        node.type === "multipart/alternative"
                            ? section
                            : next.alternative,
                });
            continue;
        }
        const part = {
            ...node,
            part: section,
            alternative: next.alternative,
        };
        if (node.type === "message/rfc822") {
            if (children[0]) pushMessage(children[0], section, isNamed);
        } else if (
            isNamed &&
            /^(text\/(plain|html)|message\/delivery-status)$/.test(node.type)
        )
            named.push(part);
        else if (
            node.type === "text/plain" ||
            node.type === "message/delivery-status"
        )
            plain.push(part);
        else if (node.type === "text/html") html.push(part);
    }
    if (!plain.length && !html.length)
        return named.sort(
            (a, b) =>
                Number(a.type === "text/html") - Number(b.type === "text/html"),
        );
    return [...plain, ...html];
}

/** Upper estimate of the encoded bytes needed to read these parts. */
export function transferEstimate(parts: BodyPart[]): number {
    const total = parts.reduce(
        (sum, part) => sum + (part.size ?? MAX_TRANSFER_BYTES),
        0,
    );
    return Math.min(total, MAX_TRANSFER_BYTES);
}

/** Decode transfer encoding, charset and format=flowed for a single part. */
async function decode(
    part: BodyPart,
    raw: Buffer,
    complete: boolean,
): Promise<string> {
    const isHtml = part.type === "text/html";
    // Structure values come from the server, so only plain tokens may reach the header.
    const parameters = ["charset", "format", "delsp"]
        .filter((name) => /^[\w.:+-]+$/.test(part.parameters?.[name] ?? ""))
        .map((name) => `; ${name}=${part.parameters?.[name]}`)
        .join("");
    const encoding = /^(base64|quoted-printable)$/i.test(part.encoding ?? "")
        ? `Content-Transfer-Encoding: ${part.encoding}\r\n`
        : "";
    let source = raw;
    if (!complete && encoding) {
        // Do not decode half of a quoted-printable escape as literal text.
        const cut = raw.lastIndexOf("=");
        if (cut >= 0 && cut >= raw.length - 2) source = raw.subarray(0, cut);
    }
    const parsed = await simpleParser(
        Buffer.concat([
            Buffer.from(
                `Content-Type: ${isHtml ? "text/html" : "text/plain"}${parameters}\r\n${encoding}\r\n`,
            ),
            source,
        ]),
        { skipHtmlToText: true, skipTextToHtml: true, skipImageLinks: true },
    );
    const text = (isHtml ? parsed.html : parsed.text) || "";
    // The last character of a cut range may be incomplete.
    return complete ? text : text.replace(/[\uFFFD\uD800-\uDBFF]$/, "");
}

/** Read a message's text within the transfer and decoded-size budgets. */
export async function readBody(
    parts: BodyPart[],
    fetchPart: FetchPart,
): Promise<MessageBody> {
    let content: string | undefined;
    let html: string | undefined;
    let bytes = 0;
    let remaining = MAX_BODY_BYTES;
    let bodyTruncated = parts.length > MAX_BODY_PARTS;
    const append = (text: string, isHtml: boolean) => {
        const previous = isHtml ? html : content;
        const separator = isHtml ? "<br/>\n" : "\n";
        const addition = previous === undefined ? text : separator + text;
        // encodeInto stops at a character boundary when the budget runs out.
        const { read, written } = new TextEncoder().encodeInto(
            addition,
            new Uint8Array(remaining),
        );
        if (read < addition.length) {
            bodyTruncated = true;
            remaining = 0;
        } else remaining -= written;
        const value = (previous ?? "") + addition.slice(0, read);
        if (isHtml) html = value;
        else content = value;
    };
    // HTML documents labelled as plain text that should repeat an HTML part.
    const copies: { part: BodyPart; text: string; complete: boolean }[] = [];
    const alternativesRead = new Set<string | undefined>();
    for (const part of parts.slice(0, MAX_BODY_PARTS)) {
        if (!remaining || bytes >= MAX_TRANSFER_BYTES) {
            bodyTruncated = true;
            break;
        }
        let raw = Buffer.alloc(0);
        let text = "";
        let complete = part.size === 0;
        while (!complete && bytes < MAX_TRANSFER_BYTES) {
            const length = Math.min(
                MAX_CHUNK_BYTES,
                MAX_TRANSFER_BYTES - bytes,
            );
            const chunk = await fetchPart(part.part, raw.length, length);
            if (!chunk) {
                complete = raw.length > 0 && raw.length >= (part.size ?? 0);
                if (complete) text = await decode(part, raw, true);
                break;
            }
            bytes += chunk.length;
            raw = Buffer.concat([raw, chunk]);
            // A short read is the end. The declared size is only trusted when the
            // transfer limit rules out another read to check.
            complete =
                chunk.length < length ||
                (bytes >= MAX_TRANSFER_BYTES && raw.length === part.size);
            text = await decode(part, raw, complete);
            if (Buffer.byteLength(text) > remaining) break;
        }
        const isHtml = part.type === "text/html";
        const mislabelled = !isHtml && HTML_DOCUMENT.test(text);
        if (
            mislabelled &&
            part.alternative !== undefined &&
            parts.some(
                (other) =>
                    other.type === "text/html" &&
                    other.alternative === part.alternative,
            )
        ) {
            copies.push({ part, text, complete });
            continue;
        }
        if (!complete) bodyTruncated = true;
        // Nothing was readable: leave the body unset so it can count as omitted.
        if (!complete && !text) continue;
        append(text, isHtml || mislabelled);
        if (isHtml && text.trim()) alternativesRead.add(part.alternative);
    }
    for (const { part, text, complete } of copies) {
        // Use the copy only when its HTML part was empty or unreadable.
        if (alternativesRead.has(part.alternative)) continue;
        if (!complete) bodyTruncated = true;
        append(text, true);
    }
    const bodyOmitted = content === undefined && html === undefined;
    return {
        content: content ?? "",
        html: html || undefined,
        bodyOmitted,
        bodyTruncated: bodyTruncated && !bodyOmitted,
        bytes,
    };
}
