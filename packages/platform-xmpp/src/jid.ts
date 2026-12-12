/**
 * Whether a chat JID identifies a private message in a group chat.
 *
 * XEP-0490 §4.1: the item id is the participant's full JID (`room@service/nick`)
 * for a private message in a group chat, but a bare JID for an ordinary chat or
 * a room. A JID shape alone cannot tell those apart — `friend@example.org/phone`
 * is a resource-qualified ordinary chat — so the bare part must be a known MUC
 * room. `knownRooms` is the set of rooms ever joined (not the currently joined
 * ones), so a marker for a room that has since been left is still recognised and
 * never mistaken for the room's own entry.
 */
export function isMucPrivateMessageJid(
    jid: string,
    ownBareJid: string | undefined,
    knownRooms: ReadonlySet<string>,
): boolean {
    if (!jid.includes("/")) {
        return false;
    }
    const bare = jid.split("/")[0].toLowerCase();
    if (bare === ownBareJid?.toLowerCase()) {
        return false;
    }
    return knownRooms.has(bare);
}
