import type { Logger } from "@sockethub/schemas";
import type { FetchMessageObject, FetchQueryObject, ImapFlow } from "imapflow";
import {
    type BodyPart,
    bodyParts,
    MAX_BODY_PARTS,
    MAX_CHUNK_BYTES,
    type MessageBody,
    readBody,
    transferEstimate,
} from "./body.js";

/**
 * Messages named in the first metadata FETCH of a batch, and in the largest.
 * Large messages can fill a batch after two or three, so the first is small.
 */
export const FIRST_SCAN = 10;
export const MAX_SCAN = 100;
/** Metadata held for messages that are not returned yet. */
const MAX_METADATA_BYTES = 512 * 1024;
/**
 * Encoded body bytes requested at once, and so the most that is held before it
 * is returned. This also keeps any single response, however its parts are split,
 * within the literal and response limits given to imapflow.
 */
const MAX_PREFETCH_BYTES = MAX_CHUNK_BYTES;

export interface Metadata {
    message: FetchMessageObject;
    parts: BodyPart[];
}

/**
 * Read many messages with one command, because each command costs a round trip
 * and imapflow runs one at a time. This only saves time: whatever is missing
 * afterwards is read on its own, and that read decides if the message was
 * deleted or the fetch has to fail. So a failed command is only logged here.
 */
async function fetchMany(
    client: ImapFlow,
    log: Logger,
    uids: number[],
    query: FetchQueryObject,
    keep: (message: FetchMessageObject) => void | Promise<void>,
): Promise<void> {
    try {
        for await (const message of client.fetch(uids.join(","), query, {
            uid: true,
        }))
            await keep(message);
    } catch {
        // The server's error text may quote mail, so it is left out.
        log.warn("email bulk read failed; reading messages one by one", {
            messages: uids.length,
        });
    }
}

/**
 * Read the metadata of several messages. Rejected messages map to null, and
 * messages that were not returned or not kept are absent.
 */
export async function prefetchMetadata(
    client: ImapFlow,
    log: Logger,
    uids: number[],
    query: FetchQueryObject,
    accepts: (message: FetchMessageObject) => boolean,
): Promise<Map<number, Metadata | null>> {
    const found = new Map<number, Metadata | null>();
    if (uids.length < 2) return found;
    let held = 0;
    await fetchMany(client, log, uids, query, (message) => {
        // A server may also report changed flags here, for any message.
        if (!message.envelope || !message.bodyStructure) return;
        if (!accepts(message)) {
            found.set(message.uid, null);
            return;
        }
        // Without a References header this is an empty buffer, not missing.
        if (!message.headers) return;
        held +=
            JSON.stringify([message.envelope, message.bodyStructure]).length +
            message.headers.length;
        if (held <= MAX_METADATA_BYTES)
            found.set(message.uid, {
                message,
                parts: bodyParts(message.bodyStructure),
            });
    });
    return found;
}

/** The leading messages whose bodies fit in one prefetch and in `room`. */
export function prefetchable(
    messages: Metadata[],
    limit: number,
    room: number,
): Metadata[] {
    let left = Math.min(room, MAX_PREFETCH_BYTES);
    const end = messages.slice(0, limit).findIndex(({ parts }) => {
        left -= transferEstimate(parts);
        // Also stops at a size that is not a number.
        return !(left >= 0);
    });
    return messages.slice(0, end < 0 ? limit : end);
}

/**
 * Read the bodies of several messages. A FETCH asks every message for the same
 * parts, so messages are grouped by the parts they have. A message is absent if
 * any of its parts was missing or longer than declared.
 */
export async function prefetchBodies(
    client: ImapFlow,
    log: Logger,
    messages: Metadata[],
): Promise<Map<number, MessageBody>> {
    const groups = new Map<
        string,
        { members: Map<number, BodyPart[]>; sizes: Map<string, number> }
    >();
    for (const { message, parts } of messages) {
        const read = parts.slice(0, MAX_BODY_PARTS).filter(({ size }) => size);
        const key = read.map(({ part }) => part).join();
        const group = groups.get(key) ?? {
            members: new Map(),
            sizes: new Map(),
        };
        groups.set(key, group);
        group.members.set(message.uid, parts);
        for (const { part, size = 0 } of read)
            group.sizes.set(part, Math.max(size, group.sizes.get(part) ?? 0));
    }
    const found = new Map<number, MessageBody>();
    let held = 0;
    for (const { members, sizes } of groups.values()) {
        // One part of one message takes one command either way.
        if (members.size * sizes.size < 2) continue;
        // One byte more than expected shows if a part is longer than declared.
        // A shorter part is complete, as in readBody: the server had no more.
        const query = {
            bodyParts: [...sizes].map(([key, size]) => ({
                key,
                start: 0,
                maxLength: size + 1,
            })),
        };
        await fetchMany(
            client,
            log,
            [...members.keys()],
            query,
            async ({ uid, bodyParts: received }) => {
                const parts = members.get(uid);
                if (!parts || held > MAX_PREFETCH_BYTES) return;
                for (const [key, size] of sizes) {
                    const data = received?.get(key);
                    if (!data || data.length > size) return;
                }
                // Decoded now, so that the encoded data is not kept until the
                // message's turn. imapflow waits before reading the next one.
                const body = await readBody(parts, async (key, start) =>
                    start === 0 ? received?.get(key) : undefined,
                );
                held += body.bytes;
                found.set(uid, body);
            },
        );
    }
    return found;
}
