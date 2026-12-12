/**
 * Whether a chat JID identifies a private message in a group chat.
 *
 * XEP-0490 §4.1: the item id is the participant's full JID (`room@service/nick`)
 * for a private message in a group chat, but a bare JID for an ordinary chat or
 * a room. So a full JID whose bare part isn't the account's own is a private
 * message in a group chat.
 *
 * The bare-JID test does not depend on the room still being joined, so a marker
 * received after `leave` is still recognised (and never mistaken for the room's
 * own entry).
 */
export function isMucPrivateMessageJid(
    jid: string,
    ownBareJid?: string,
): boolean {
    if (!jid.includes("/")) {
        return false;
    }
    return jid.split("/")[0].toLowerCase() !== ownBareJid?.toLowerCase();
}
