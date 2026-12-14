/**
 * A XEP-0490 chat item, resolved to the item id to publish and the
 * ActivityStreams target type to report.
 */
export interface DisplayedChat {
    /**
     * The item id to publish for this chat (bare JID for a chat/room, full JID
     * for a MUC PM). A received item's id is authoritative and must be kept
     * verbatim, so the receive path uses the incoming id rather than this.
     */
    itemId: string;
    /**
     * Whether the chat is a room rather than a private conversation. A private
     * message in a group chat is a `person` target (it is a 1:1 conversation),
     * not a room.
     */
    type: "room" | "person";
}

/**
 * Classify a XEP-0490 chat item: its item id and the issuer of the stanza-id it
 * points at, resolved to the item id to store and the target type to report.
 *
 * XEP-0490 §4.1: the item id is the chat's bare JID for an ordinary chat or a
 * room, but the participant's full JID for a private message in a group chat. A
 * JID shape alone cannot tell those apart — `friend@example.org/phone` is a
 * resource-qualified ordinary chat — so a chat is treated as a group chat when a
 * room is named explicitly (the publish path's `object.room`), when the
 * stanza-id was assigned by a room (`by`, §4.2; explicit, server-provided
 * evidence), or when the room was joined earlier in the session. The last two
 * are the only signals on the receive path, where a room named by neither is not
 * identifiable. `knownRooms` is the set of rooms ever joined (not the currently
 * joined ones), so a marker for a room that has since been left is still
 * recognised and never mistaken for the room's own entry.
 */
export function classifyDisplayedChat(
    chat: string,
    by: string | undefined,
    ownBareJid: string | undefined,
    knownRooms: ReadonlySet<string>,
    explicitRoom?: string,
): DisplayedChat {
    const slash = chat.indexOf("/");
    const bare = (slash >= 0 ? chat.slice(0, slash) : chat).toLowerCase();
    const own = ownBareJid?.toLowerCase();
    // The room, rather than the account's own server, assigned the stanza-id:
    // the explicit evidence that the chat is a group chat. Only its bare part
    // matters (`by` may carry a resource).
    const byBare = by?.split("/")[0].toLowerCase();
    const roomAssigned =
        byBare !== undefined && byBare === bare && bare !== own;
    // A named room counts only when it is this chat's room: a mismatched hint
    // must not turn an ordinary contact into an occupant.
    const roomNamed = explicitRoom?.split("/")[0].toLowerCase() === bare;
    const groupChat = roomNamed || roomAssigned || knownRooms.has(bare);
    if (slash >= 0) {
        // A private message in a group chat keeps the full occupant JID; an
        // ordinary resource-qualified chat is normalized to its bare JID.
        return groupChat
            ? { itemId: chat, type: "person" }
            : { itemId: chat.slice(0, slash), type: "person" };
    }
    return { itemId: chat, type: groupChat ? "room" : "person" };
}
