import type {
    ActivityActor,
    ActivityObject,
    ActivityStream,
} from "@sockethub/schemas";
import { buildCanonicalContext } from "@sockethub/schemas";
import type { XmppElement } from "@xmpp/client";
import { accountCompletion } from "./account-completion.js";
import {
    CARBONS_NS,
    FORWARD_NS,
    IQ_ID_ATTENDANCE,
    IQ_ID_CARBONS,
    IQ_ID_DISPLAYED_PUBLISH,
    IQ_ID_DISPLAYED_QUERY,
    IQ_ID_MAM,
    IQ_ID_ROOM_INFO,
    IQ_ID_ROSTER,
    IQ_ID_SERVER_INFO,
    MDS_DISPLAYED_NS,
    PUBSUB_EVENT_NS,
    PUBSUB_PUBLISH_OPTIONS_FEATURE,
    STANZA_ID_NS,
} from "./constants.js";
import { classifyDisplayedChat } from "./jid.js";
import { mamCompletion } from "./mam-completion.js";
import { PlatformSchema } from "./schema.js";
import type {
    XmppDisplayedEntry,
    XmppHandlerSession,
    XmppMamQuery,
    XmppRoomQuery,
} from "./types.js";
import { bareJidKey, utils } from "./utils.js";

const XMPP_CONTEXT = buildCanonicalContext(PlatformSchema.contextUrl);

function getMessageBody(stanza: XmppElement): string | undefined {
    for (const elem of stanza.children) {
        if (typeof elem !== "string" && elem.name === "body") {
            return elem.children.join(" ");
        }
    }
}

function getMessageTimestamp(stanza: XmppElement): string | null {
    try {
        const delay = stanza.children.find(
            (c): c is XmppElement =>
                typeof c !== "string" && c.name === "delay",
        );
        return delay?.attrs.stamp ?? null;
    } catch (_e) {
        return null;
    }
}

function getMessageId(stanza: XmppElement): string | null {
    try {
        return stanza.attrs.id ?? null;
    } catch (_e) {
        return null;
    }
}

function getMessageStanzaId(stanza: XmppElement, by?: string): string | null {
    try {
        const stanzaIds = stanza.children.filter(
            (c): c is XmppElement =>
                typeof c !== "string" && c.name === "stanza-id",
        );
        if (by) {
            // Prefer a stanza-id the queried archive itself assigned.
            const match = stanzaIds.find(
                (c) => (c.attrs.by ?? "").toLowerCase() === by.toLowerCase(),
            );
            return match?.attrs.id ?? null;
        }
        return stanzaIds[0]?.attrs.id ?? null;
    } catch (_e) {
        return null;
    }
}

function getMessageReplaceId(stanza: XmppElement): string | null {
    try {
        const replaceEl = stanza.children.find(
            (c): c is XmppElement =>
                typeof c !== "string" && c.name === "replace",
        );
        return replaceEl?.attrs.id ?? null;
    } catch (_e) {
        return null;
    }
}

function getCarbonElement(
    stanza: XmppElement,
): { direction: "received" | "sent"; element: XmppElement } | undefined {
    const received = stanza.getChild("received", CARBONS_NS);
    if (received) {
        return { direction: "received", element: received };
    }
    const sent = stanza.getChild("sent", CARBONS_NS);
    if (sent) {
        return { direction: "sent", element: sent };
    }
    return undefined;
}

/**
 * Whether a `<message>` stanza is an XEP-0313 MAM result envelope. The real
 * message is nested in a `<result><forwarded>` child; the outer envelope only
 * carries the archive id and the `queryid` used to correlate it.
 */
function isMamResult(stanza: XmppElement): boolean {
    const result = stanza.getChild("result");
    const xmlns = result?.attrs.xmlns;
    return typeof xmlns === "string" && xmlns.startsWith("urn:xmpp:mam");
}

/**
 * The `<items>` of a `<message>` stanza's PEP event (XEP-0163), if any. The
 * namespace is required, so another extension's `<event>` is not mistaken for
 * one and the message is still delivered as chat.
 */
function pepEventItems(stanza: XmppElement): XmppElement | undefined {
    return stanza.getChild("event", PUBSUB_EVENT_NS)?.getChild("items");
}

/**
 * Whether a `<message>` stanza is an XEP-0490 PEP event for the displayed
 * node `urn:xmpp:mds:displayed:0`.
 */
function isDisplayedEvent(stanza: XmppElement): boolean {
    return pepEventItems(stanza)?.attrs.node === MDS_DISPLAYED_NS;
}

/**
 * Extracts the XEP-0359 `<stanza-id/>` from an XEP-0490 `<displayed/>` item
 * (which may be wrapped in an `<item>`), or `undefined` when it is absent or
 * malformed.
 *
 * The namespaces are enforced and exactly one `<displayed/>` payload holding
 * exactly one stanza-id is required (XEP-0490 §4.1), so a stanza that carries a
 * stanza-id for something else — or several, or several conflicting payloads —
 * cannot be turned into a read position.
 */
function displayedStanzaId(
    container: XmppElement | undefined,
): { stanzaId: string; by?: string } | undefined {
    const displayed = container?.getChildren("displayed", MDS_DISPLAYED_NS);
    if (displayed?.length !== 1) {
        return undefined;
    }
    const stanzaIds = displayed[0].getChildren("stanza-id", STANZA_ID_NS);
    if (stanzaIds.length !== 1) {
        return undefined;
    }
    const sid = stanzaIds[0];
    const id = sid.attrs.id;
    if (typeof id !== "string" || id.length === 0) {
        return undefined;
    }
    return sid.attrs.by ? { stanzaId: id, by: sid.attrs.by } : { stanzaId: id };
}

/**
 * Turn a `<pubsub><items node=displayed>` (or the `<event>` equivalent) into the
 * catch-up entries both the query completion and the live notification emit.
 */
function parseDisplayedItems(
    items: XmppElement | undefined,
): XmppDisplayedEntry[] {
    const entries: XmppDisplayedEntry[] = [];
    if (!items || items.attrs.node !== MDS_DISPLAYED_NS) {
        return entries;
    }
    for (const item of items.getChildren("item")) {
        const chat = item.attrs.id;
        const sid = displayedStanzaId(item);
        if (!chat || !sid) continue;
        entries.push({ chat, ...sid });
    }
    return entries;
}

/**
 * The XMPP error condition (e.g. `item-not-found`) of an error stanza, or
 * `unknown`. The condition is the first child element of `<error>`.
 */
function errorCondition(stanza: XmppElement): string {
    const error = stanza.getChild("error");
    return (
        error?.children.find((c): c is XmppElement => typeof c !== "string")
            ?.name ?? "unknown"
    );
}

/**
 * The XML of an error stanza's `<error>` child, falling back to the whole
 * stanza when it is absent (a malformed peer error). Serialized onto an outbound
 * completion so the client can inspect the condition.
 */
function errorXml(stanza: XmppElement): string {
    const error = stanza.getChild("error");
    return error ? error.toString() : stanza.toString();
}

function getPresence(stanza: XmppElement): string {
    if (stanza.getChild("show")) {
        return stanza.getChild("show")?.getText();
    }
    return stanza.attrs.type === "unavailable" ? "offline" : "online";
}

export class IncomingHandlers {
    /** @internal Exposed to allow test access for null-handling validation. */
    session: XmppHandlerSession | undefined;

    constructor(session?: XmppHandlerSession) {
        this.session = session;
    }

    close(): void {
        if (!this.session) {
            console.debug("close event received but session is undefined");
            return;
        }

        this.session?.log.debug(
            "received close event with no handler specified",
        );
        if (this.session?.actor && this.session?.sendToClient) {
            this.session?.sendToClient({
                "@context": XMPP_CONTEXT,
                type: "close",
                actor: this.session?.actor,
                target: this.session?.actor,
            });
            this.session?.log.debug(
                `**** xmpp session for ${this.session?.actor.id} closed`,
            );
        }
        if (
            this.session?.connection &&
            typeof this.session?.connection.disconnect === "function"
        ) {
            this.session?.connection.disconnect();
        }
    }

    error(err: {
        text?: string;
        condition?: string;
        toString(): string;
    }): void {
        try {
            this.session?.sendToClient({
                "@context": XMPP_CONTEXT,
                type: "error",
                actor: { id: "unknown", type: "person" },
                error: err.text || err.toString(),
                object: {
                    type: "message",
                    condition: err.condition || "unknown",
                },
            });
        } catch (e) {
            this.session?.log.debug("*** XMPP ERROR (rl catch): ", { e });
        }
    }

    presence(stanza: XmppElement): void {
        const fromJid = stanza.attrs.from ?? "";
        const roomKey = bareJidKey(fromJid);
        // XEP-0045 §7.1 delivers occupant presence before status 110 confirms our join.
        const actorType =
            this.session?.__knownRooms.has(roomKey) ||
            this.session?.__pendingJoins.has(roomKey)
                ? "room"
                : "person";
        const statusText = stanza.getChildText("status");

        const actor: ActivityActor = { type: actorType, id: fromJid };
        if (!stanza.attrs.to) {
            actor.name = fromJid.split("/")[1];
        }

        const obj: ActivityStream = {
            "@context": XMPP_CONTEXT,
            type: "update",
            actor,
            object: {
                type: "presence",
                presence: getPresence(stanza),
                ...(statusText && { content: statusText }),
            },
            ...(stanza.attrs.to && {
                target: { id: stanza.attrs.to, type: "person" },
            }),
        };

        this.session?.log.debug(
            `received ${actorType} contact presence update from ${stanza.attrs.from}`,
        );
        this.session?.sendToClient(obj);
    }

    subscribe(
        to: { id: string; type: string },
        from: string,
        name?: string,
    ): void {
        this.session?.log.debug(`received subscribe request from ${from}`);
        const actor: { id: string; type: string; name?: string } = {
            id: from,
            type: "person",
        };
        if (name) {
            actor.name = name;
        }
        this.session?.sendToClient({
            "@context": XMPP_CONTEXT,
            type: "request-friend",
            actor: actor,
            target: to,
        });
    }

    message(stanza: XmppElement): void {
        if (stanza.attrs.type === "error") {
            this.notifyError(stanza);
            return;
        }

        // Route on trusted criteria only: a MAM result must name an open
        // query, and a displayed event must come from our own account. A live
        // message carrying a stray `<result>` or `<event>` child (which any
        // peer can attach) is then still delivered as chat, not swallowed.
        const result = stanza.getChild("result");
        const queryId = result?.attrs.queryid;
        if (
            isMamResult(stanza) &&
            queryId &&
            this.session?.__mamQueries.has(queryId)
        ) {
            this.notifyMamMessage(stanza);
            return;
        }
        if (
            isDisplayedEvent(stanza) &&
            this.__isOwnBareJid(stanza.attrs.from)
        ) {
            this.notifyDisplayed(stanza);
            return;
        }

        // XEP-0280 Message Carbons: intercept before checking `<body>` so a
        // forged carbon carrying a stray body is dropped instead of delivered
        // as chat (CVE-2017-5589).
        if (getCarbonElement(stanza)) {
            this.notifyCarbonMessage(stanza);
            return;
        }

        const body = getMessageBody(stanza);
        if (body) {
            this.notifyChatMessage(stanza, body);
            return;
        }

        this.dispatchBodylessMessage(stanza);
    }

    private dispatchBodylessMessage(stanza: XmppElement): void {
        const payloads = stanza.children
            .filter((child): child is XmppElement => typeof child !== "string")
            .map((child) => child.name);
        this.session?.log.debug(
            `ignoring bodyless message (payloads: ${payloads.join(", ") || "none"})`,
        );
    }

    /**
     * Handle an inbound XEP-0280 Message Carbon (`<received>` or `<sent>` in
     * `urn:xmpp:carbons:2`). Only accepted when the outer `from` is the
     * account's own bare JID or absent; forged carbons from any other JID
     * (including a resource-qualified own JID) are dropped at debug level.
     */
    notifyCarbonMessage(stanza: XmppElement): void {
        const carbon = getCarbonElement(stanza);
        if (!carbon) {
            return;
        }
        const outerFrom = stanza.attrs.from;
        const trustedSender =
            outerFrom === undefined || this.__isOwnBareJid(outerFrom);
        if (!trustedSender) {
            this.session?.log.debug(
                `ignoring forged carbon message from ${outerFrom}; expected ${this.session?.__bareJid ?? "(unknown)"}`,
            );
            return;
        }

        const forwarded = carbon.element.getChild("forwarded", FORWARD_NS);
        const inner = forwarded?.getChild("message");
        if (!forwarded || !inner) {
            this.session?.log.debug("ignoring malformed carbon message");
            return;
        }

        if (inner.attrs.type === "error") {
            this.notifyError(inner);
            return;
        }

        const body = getMessageBody(inner);
        if (!body) {
            this.dispatchBodylessMessage(inner);
            return;
        }

        this.notifyChatMessage(inner, body, {
            carbon: carbon.direction,
            forwarded,
        });
    }

    notifyChatMessage(
        stanza: XmppElement,
        message: string,
        options?: { carbon?: "received" | "sent"; forwarded?: XmppElement },
    ): void {
        const from =
            stanza.attrs.from ??
            (options?.carbon === "sent" ? (this.session?.__bareJid ?? "") : "");
        const timestamp =
            getMessageTimestamp(stanza) ??
            (options?.forwarded
                ? getMessageTimestamp(options.forwarded)
                : null);
        const messageId = getMessageId(stanza);
        const type = stanza.attrs.type === "groupchat" ? "room" : "person";

        let targetId = stanza.attrs.to ?? "";
        const actor: ActivityActor = { type: "person", id: from };
        if (type === "room" && options?.carbon !== "sent") {
            const [roomId, memberName] = from.split("/");
            targetId = roomId;
            actor.name = memberName;
        }

        const object: ActivityObject = {
            type: "message",
            ...(messageId !== null && { id: messageId }),
            content: message,
        };

        // XEP-0359: a `<stanza-id>` is only trustworthy when its `by` is the
        // entity the stanza is archived by — the room for group chat, the
        // account's own bare JID otherwise. Selecting by `by` keeps a live
        // message's id equal to the id the archive later reports for it, so
        // clients can dedupe the two.
        const stanzaIdBy =
            type === "room" ? from.split("/")[0] : this.session?.__bareJid;
        const messageStanzaId = getMessageStanzaId(stanza, stanzaIdBy);
        if (messageStanzaId) {
            object["xmpp:stanza-id"] = messageStanzaId;
        }

        const messageReplaceId = getMessageReplaceId(stanza);
        if (messageReplaceId) {
            object["xmpp:replace"] = { id: messageReplaceId };
        }

        if (options?.carbon) {
            object["xmpp:carbon"] = options.carbon;
        }

        const activity: ActivityStream & { published?: string } = {
            "@context": XMPP_CONTEXT,
            type: "send",
            actor,
            target: { type, id: targetId },
            object,
        };

        if (timestamp) {
            const parsedTimestamp = new Date(timestamp);
            if (!Number.isNaN(parsedTimestamp.getTime())) {
                activity.published = parsedTimestamp.toISOString();
            }
        }

        this.session?.sendToClient(activity);
    }

    notifyError(stanza: XmppElement): void {
        const error = stanza.getChild("error");
        let message = stanza.toString();
        let type = "message";
        if (stanza.is("presence")) {
            type = "update";
        }

        if (error) {
            message = error.toString();
            if (error.getChild("remote-server-not-found")) {
                type = "join";
                message = `remote server not found ${stanza.attrs.from}`;
            }
        }

        this.session?.sendToClient({
            "@context": XMPP_CONTEXT,
            type: type,
            actor: {
                id: stanza.attrs.from ?? "",
                type: "room",
            },
            error: message,
            target: {
                id: stanza.attrs.to ?? "",
                type: "person",
            },
        });
    }

    notifyRoomAttendance(stanza: XmppElement): void {
        if (!this.__consumeRoomQuery(stanza, "attendance")) {
            return;
        }
        const query = stanza.getChild("query");
        if (query) {
            const members: string[] = [];
            const entries = query.getChildren("item");
            for (const e in entries) {
                if (!Object.hasOwn(entries, e)) {
                    continue;
                }
                members.push(entries[e].attrs.name ?? "");
            }

            this.session?.sendToClient({
                "@context": XMPP_CONTEXT,
                type: "query",
                actor: {
                    id: stanza.attrs.from ?? "",
                    type: "room",
                },
                target: {
                    id: stanza.attrs.to ?? "",
                    type: "person",
                },
                object: {
                    type: "attendance",
                    members: members,
                },
            });
        }
    }

    notifyRoomInfo(stanza: XmppElement): void {
        if (!this.__consumeRoomQuery(stanza, "room-info")) {
            return;
        }
        const query = stanza.getChild("query");
        if (
            query &&
            query.attrs.xmlns === "http://jabber.org/protocol/disco#info"
        ) {
            const identities = query
                .getChildren("identity")
                .filter((el) => el.attrs.category && el.attrs.type)
                .map((el) => ({
                    category: el.attrs.category as string,
                    type: el.attrs.type as string,
                    ...(el.attrs.name && { name: el.attrs.name }),
                }));

            const featureList = query
                .getChildren("feature")
                .filter((el) => el.attrs.var)
                .map((el) => el.attrs.var as string);

            const displayName = identities[0]?.name || stanza.attrs.from;

            const object: Record<string, unknown> = {
                type: "room-info",
                features: featureList,
            };
            if (identities.length > 0) {
                object.identities = identities;
            }

            const x = query
                .getChildren("x")
                .find((el) => el.attrs.xmlns === "jabber:x:data");

            if (x) {
                const fields = x.getChildren("field");
                for (const field of fields) {
                    const parsed = utils.parseXDataField(field);
                    if (!parsed) {
                        continue;
                    }

                    let section = "custom";
                    let key = parsed.var;

                    if (parsed.var.startsWith("muc#")) {
                        const remainder = parsed.var.slice(4);
                        const underscoreIdx = remainder.indexOf("_");
                        if (underscoreIdx !== -1) {
                            const parsedSection = remainder.slice(
                                0,
                                underscoreIdx,
                            );
                            if (
                                parsedSection === "roominfo" ||
                                parsedSection === "roomconfig"
                            ) {
                                section = parsedSection;
                                key = remainder.slice(underscoreIdx + 1);
                            }
                        }
                    }

                    if (!object[section]) {
                        object[section] = {};
                    }
                    (object[section] as Record<string, unknown>)[key] =
                        parsed.field;
                }
            }

            this.session?.sendToClient({
                "@context": XMPP_CONTEXT,
                type: "query",
                actor: {
                    id: stanza.attrs.from ?? "",
                    type: "room",
                    name: displayName,
                },
                target: {
                    id: stanza.attrs.to ?? "",
                    type: "person",
                },
                object,
            });
        } else {
            this.__emitRoomInfoError(stanza);
        }
    }

    notifyRoomInfoError(stanza: XmppElement): void {
        if (!this.__consumeRoomQuery(stanza, "room-info")) {
            return;
        }
        this.__emitRoomInfoError(stanza);
    }

    private __emitRoomInfoError(stanza: XmppElement): void {
        const message = errorXml(stanza);
        this.session?.sendToClient({
            "@context": XMPP_CONTEXT,
            type: "query",
            actor: {
                id: stanza.attrs.from ?? "",
                type: "room",
            },
            target: {
                id: stanza.attrs.to ?? "",
                type: "person",
            },
            object: {
                type: "room-info",
            },
            error: message,
        });
    }

    /**
     * Accept a room disco reply only when it answers an in-flight attendance or
     * room-info query and the server-stamped `from` is that room. A prefix match
     * alone would let any peer inject a fake occupant list or room identity:
     * the server stamps `from`, so a peer cannot pose as the room. The pending
     * entry is left in place when the sender is wrong, so a spoof cannot drop
     * the real reply. The room JID is compared case-insensitively (RFC 7622).
     */
    private __consumeRoomQuery(
        stanza: XmppElement,
        kind: XmppRoomQuery["kind"],
    ): boolean {
        const queryId = stanza.attrs.id ?? "";
        const queries = this.session?.__roomQueries;
        const entry = queries?.get(queryId);
        if (!entry || entry.kind !== kind) {
            this.session?.log.warn(
                `ignoring ${kind} reply for unknown id ${queryId || "(none)"}`,
            );
            return false;
        }
        const from = stanza.attrs.from;
        // A resource identifies an occupant, not the room itself.
        if (!from || from.toLowerCase() !== entry.room) {
            this.session?.log.warn(
                `ignoring ${kind} reply ${queryId} from ${from ?? "unknown sender"}; expected ${entry.room}`,
            );
            return false;
        }
        clearTimeout(entry.timer);
        queries?.delete(queryId);
        return true;
    }

    /**
     * Whether a stanza comes from the archive entity a MAM query was addressed
     * to (see `XmppMamQuery.archive`). XEP-0313 results and completions are only
     * trusted when this holds, so a peer who messages the connected account
     * cannot inject forged historical messages (the server stamps `from`).
     *
     * A user's own archive may legitimately omit `from` (RFC 6120 §8.1.2.1 rule
     * 3, as shown in the XEP-0313 examples); rule 4 means an omitted `from` can
     * only come from the account's own server, never a peer or a room occupant.
     */
    private __isFromArchive(stanza: XmppElement, entry: XmppMamQuery): boolean {
        if (!entry.archive) {
            return false;
        }
        // `entry.archive` is stored lowercased; compare case-insensitively
        // (RFC 7622: bare JIDs are case-insensitive) so a server that replies
        // with different casing does not drop every result.
        if (stanza.attrs.from === undefined) {
            return entry.archive === this.session?.__bareJid?.toLowerCase();
        }
        return stanza.attrs.from.toLowerCase() === entry.archive;
    }

    /**
     * Whether a stanza's `from` is the account's own bare JID (or omitted, which
     * RFC 6120 §8.1.2.1 only allows from the account's own server). JID
     * localparts and domains are case-insensitive (RFC 7622), and a resource is
     * stripped, so the checks for account-self replies, displayed notifications
     * and publish results all agree.
     */
    private __isOwnSender(from: string | undefined): boolean {
        if (from === undefined) {
            return true;
        }
        return (
            from.toLowerCase().split("/")[0] ===
            this.session?.__bareJid?.toLowerCase()
        );
    }

    /**
     * Whether a stanza's `from` is exactly the account's own bare JID
     * (case-folded). XEP-0490 §7 requires a displayed notification to originate
     * from the user's bare JID, so — unlike `__isOwnSender` — a resource-qualified
     * or absent `from` is rejected.
     */
    private __isOwnBareJid(from: string | undefined): boolean {
        if (from === undefined) {
            return false;
        }
        return from.toLowerCase() === this.session?.__bareJid?.toLowerCase();
    }

    /**
     * Consume the pending entry a stanza's id names, after checking that the
     * stanza is a legitimate reply: its id must name an in-flight request and
     * `from` must be omitted or the account's own bare JID. RFC 6120 §8.1.2.1
     * only allows an omitted `from` from the account's own server; the server
     * stamps `from`, so a peer cannot forge it. This rejects unsolicited IQs (a
     * client must ignore unmatched results, RFC 6120 §8.1.2.2) that could
     * otherwise inject attacker-chosen state or a spoofed capability bit. The
     * entry is removed (and its timer cancelled) so a replay is rejected.
     * Returns the consumed entry, or `undefined` when the stanza is not a
     * legitimate reply to a tracked request. Shared by the account-self queries
     * and the displayed publishes so the two paths cannot drift apart.
     */
    private __consumePending<
        T extends { timer: ReturnType<typeof setTimeout> },
    >(map: Map<string, T>, stanza: XmppElement, label: string): T | undefined {
        const queryId = stanza.attrs.id ?? "";
        const entry = map.get(queryId);
        if (!entry) {
            this.session?.log.warn(
                `ignoring ${label} for unknown id ${queryId || "(none)"}`,
            );
            return undefined;
        }
        if (!this.__isOwnSender(stanza.attrs.from)) {
            this.session?.log.warn(
                `ignoring ${label} ${queryId} from ${stanza.attrs.from}; expected ${this.session?.__bareJid ?? "(unknown)"}`,
            );
            return undefined;
        }
        clearTimeout(entry.timer);
        map.delete(queryId);
        return entry;
    }

    /**
     * Consume an inbound IQ result/error if it is a legitimate reply to an
     * account-self query we sent (`displayed_query_`/`server_info_`); see
     * {@link __consumePending}. Returns whether the query was consumed, so a
     * replay is rejected.
     */
    private __consumeAccountQueryReply(stanza: XmppElement): boolean {
        const queries = this.session?.__accountQueries;
        if (!queries) {
            return false;
        }
        return (
            this.__consumePending(queries, stanza, "account query reply") !==
            undefined
        );
    }

    /**
     * Emit an account-self `query` completion (actor and target are the account's
     * own bare JID), optionally carrying an `error`.
     */
    private __accountCompletion(object: ActivityObject, error?: string): void {
        this.session?.sendToClient(
            accountCompletion(this.session?.__bareJid ?? "", object, error),
        );
    }

    /**
     * The IQ replies we expect, keyed by their id prefix, with a `result` and an
     * `error` handler. One table keeps the two dispatch directions in sync, so a
     * new IQ type is added in one place.
     */
    private __iqRoutes: Record<
        string,
        {
            result?: (stanza: XmppElement) => void;
            error?: (stanza: XmppElement) => void;
        }
    > = {
        [IQ_ID_ATTENDANCE]: {
            result: (s) => this.notifyRoomAttendance(s),
            error: (s) => {
                if (!this.__consumeRoomQuery(s, "attendance")) {
                    return;
                }
                this.notifyError(s);
            },
        },
        [IQ_ID_ROOM_INFO]: {
            result: (s) => this.notifyRoomInfo(s),
            error: (s) => this.notifyRoomInfoError(s),
        },
        [IQ_ID_MAM]: {
            result: (s) => this.notifyMamFin(s),
            error: (s) => this.notifyMamError(s),
        },
        [IQ_ID_DISPLAYED_QUERY]: {
            result: (s) => this.notifyDisplayedItems(s),
            error: (s) => this.notifyDisplayedItemsError(s),
        },
        [IQ_ID_DISPLAYED_PUBLISH]: {
            result: (s) => this.notifyDisplayedPublished(s),
            error: (s) => this.notifyDisplayedPublished(s),
        },
        [IQ_ID_SERVER_INFO]: {
            result: (s) => this.notifyServerInfo(s),
            error: (s) => this.notifyServerInfoError(s),
        },
        [IQ_ID_CARBONS]: {
            result: (s) => this.notifyCarbonsResult(s),
            error: (s) => this.notifyCarbonsResult(s),
        },
    };

    /**
     * Dispatch an inbound IQ result/error to the handler for its id prefix, and
     * return whether one matched.
     */
    private __routeIq(stanza: XmppElement): boolean {
        const id = stanza.attrs.id ?? "";
        const route = Object.entries(this.__iqRoutes).find(([prefix]) =>
            id.startsWith(prefix),
        )?.[1];
        const handler =
            stanza.attrs.type === "error"
                ? route?.error
                : stanza.attrs.type === "result"
                  ? route?.result
                  : undefined;
        if (!handler) {
            return false;
        }
        handler(stanza);
        return true;
    }

    /**
     * A streamed XEP-0313 MAM result: one archived message wrapped in a
     * `<result><forwarded>` envelope. Emitted as a `send` activity so it maps
     * onto the same shape as the live message path.
     */
    notifyMamMessage(stanza: XmppElement): void {
        const result = stanza.getChild("result");
        if (!result) {
            return;
        }
        // XEP-0313 §8.2: a result must carry a `queryid` matching an open query;
        // anything else is unsolicited and disregarded. Conformant servers MUST
        // echo the queryid the client sent (we always send one).
        const queryId = result.attrs.queryid ?? "";
        const entry = this.session?.__mamQueries.get(queryId);
        if (!entry) {
            this.session?.log.debug(
                `ignoring MAM result for unknown query ${queryId}`,
            );
            return;
        }
        // XEP-0313 §4/§8.2: only accept results from the queried archive. A peer
        // who messages the account cannot forge the server-stamped outer `from`,
        // so this blocks injected/forged historical messages (and room
        // occupants, whose `from` is `<room>/<nick>` rather than the room JID).
        if (!this.__isFromArchive(stanza, entry)) {
            this.session?.log.warn(
                `ignoring MAM result from ${stanza.attrs.from ?? "unknown sender"}; expected the queried archive ${entry.archive ?? "(unknown)"}`,
            );
            return;
        }

        // A matching result proves the server is still streaming this page, so
        // re-arm the idle timeout: a slow page must not be cut off mid-stream
        // (which would drop the real `<fin>` and its paging cursor).
        entry.resetTimer?.();

        const forwarded = result.getChild("forwarded");
        const inner = forwarded?.getChild("message");
        if (!forwarded || !inner) {
            return;
        }
        const body = getMessageBody(inner);
        if (!body) {
            return;
        }

        const from = inner.attrs.from ?? "";

        // The conversation the result belongs to: for a recorded query it is the
        // queried target; for a whole-archive query, derive it from the archived
        // message — a groupchat message belongs to its room, a 1:1 message to
        // the peer (the inner `to` when we sent it, otherwise the sender).
        let target: ActivityActor;
        if (entry.target) {
            target = entry.target;
        } else if (inner.attrs.type === "groupchat") {
            target = { id: from.split("/")[0], type: "room" };
        } else {
            const selfSent =
                from.toLowerCase().split("/")[0] ===
                this.session?.__bareJid?.toLowerCase();
            target = {
                id: (selfSent ? (inner.attrs.to ?? "") : from).split("/")[0],
                type: "person",
            };
        }

        const actor: ActivityActor = { type: "person", id: from };
        if (target.type === "room") {
            actor.name = from.split("/")[1];
        }

        const messageId = getMessageId(inner);
        const object: ActivityObject = {
            type: "message",
            ...(messageId !== null && { id: messageId }),
            content: body,
        };
        // XEP-0359 stanza-id: prefer the id assigned by the answering archive
        // (the `<result id>`, which the completion's first/last refer to), then a
        // `<stanza-id>` from that archive.
        const messageStanzaId =
            result.attrs.id ?? getMessageStanzaId(inner, entry.archive);
        if (messageStanzaId) {
            object["xmpp:stanza-id"] = messageStanzaId;
        }
        // Mark the result as archived (its presence separates it from live
        // traffic) and echo the client's correlation token.
        object["xmpp:mam"] =
            entry.queryId !== undefined ? { queryId: entry.queryId } : {};
        const messageReplaceId = getMessageReplaceId(inner);
        if (messageReplaceId) {
            object["xmpp:replace"] = { id: messageReplaceId };
        }

        const activity: ActivityStream & { published?: string } = {
            "@context": XMPP_CONTEXT,
            type: "send",
            actor,
            target,
            object,
        };

        // XEP-0313 §4.2: the <forwarded><delay> stamp is the archive receipt
        // time and the authoritative MAM timestamp; the archived message's own
        // delay (if any) is only a fallback.
        const stamp =
            getMessageTimestamp(forwarded) ?? getMessageTimestamp(inner);
        if (stamp) {
            const parsedTimestamp = new Date(stamp);
            if (!Number.isNaN(parsedTimestamp.getTime())) {
                activity.published = parsedTimestamp.toISOString();
            }
        }

        this.session?.sendToClient(activity);
    }

    /**
     * The `<fin>` completion of a MAM query, carrying XEP-0059 RSM paging data.
     */
    notifyMamFin(stanza: XmppElement): void {
        const queryId = stanza.attrs.id ?? "";
        const entry = this.session?.__mamQueries.get(queryId);
        if (!entry) {
            this.session?.log.debug(
                `ignoring MAM completion for unknown query ${queryId}`,
            );
            return;
        }
        if (!this.__isFromArchive(stanza, entry)) {
            this.session?.log.warn(
                `ignoring MAM completion for query ${queryId} from ${stanza.attrs.from ?? "unknown sender"}; expected the queried archive ${entry.archive ?? "(unknown)"}`,
            );
            return;
        }
        clearTimeout(entry.timer);
        this.session?.__mamQueries.delete(queryId);

        const fin = stanza.getChild("fin");
        const object: ActivityObject = {
            type: "mam",
            // XML booleans: "true" or "1".
            complete:
                fin?.attrs.complete === "true" || fin?.attrs.complete === "1",
        };
        // XEP-0313 §4.3.2: a `<fin>` without a `stable` attribute means the
        // results ARE stable (only `stable='false'` says not to cache them
        // long-term), so always report it rather than leaving it as "unknown".
        object.stable = !(
            fin?.attrs.stable === "false" || fin?.attrs.stable === "0"
        );
        // Echo the client's correlation token so it can match this completion.
        if (entry.queryId !== undefined) {
            object.queryId = entry.queryId;
        }
        const set = fin?.getChild("set");
        if (set) {
            const count = set.getChildText("count");
            if (count != null && count !== "") {
                // A non-numeric count must not fail the responses schema, which
                // would drop the whole completion.
                const parsedCount = Number(count);
                if (Number.isInteger(parsedCount) && parsedCount >= 0) {
                    object.count = parsedCount;
                }
            }
            const first = set.getChildText("first");
            if (first) {
                object.first = first;
            }
            const last = set.getChildText("last");
            if (last) {
                object.last = last;
            }
        }

        this.session?.log.debug(`MAM query ${queryId} finished`);
        this.session?.sendToClient(
            mamCompletion(entry, object, { targetId: stanza.attrs.to }),
        );
    }

    /**
     * A MAM IQ error (e.g. the server does not support MAM, or RSM paging with
     * an empty `<before/>` is unsupported).
     */
    notifyMamError(stanza: XmppElement): void {
        const queryId = stanza.attrs.id ?? "";
        const entry = this.session?.__mamQueries.get(queryId);
        if (!entry) {
            this.session?.log.debug(
                `ignoring MAM error for unknown query ${queryId}`,
            );
            return;
        }
        if (!this.__isFromArchive(stanza, entry)) {
            this.session?.log.warn(
                `ignoring MAM error for query ${queryId} from ${stanza.attrs.from ?? "unknown sender"}; expected the queried archive ${entry.archive ?? "(unknown)"}`,
            );
            return;
        }
        clearTimeout(entry.timer);
        this.session?.__mamQueries.delete(queryId);

        const object: ActivityObject = { type: "mam" };
        if (entry.queryId !== undefined) {
            object.queryId = entry.queryId;
        }
        this.session?.log.warn(
            `MAM query ${queryId} failed for ${entry.target?.id ?? entry.archive ?? "(unknown archive)"}: ${errorCondition(stanza)}`,
        );
        this.session?.sendToClient(
            mamCompletion(entry, object, {
                targetId: stanza.attrs.to,
                error: errorXml(stanza),
            }),
        );
    }

    /**
     * A `query`/`displayed` catch-up result: every item of the XEP-0490 node,
     * emitted as one completion activity for the client to apply.
     */
    notifyDisplayedItems(stanza: XmppElement): void {
        if (!this.__consumeAccountQueryReply(stanza)) {
            return;
        }
        const entries = parseDisplayedItems(
            stanza.getChild("pubsub")?.getChild("items"),
        );
        this.session?.log.debug(
            `displayed catch-up returned ${entries.length} item(s)`,
        );
        this.__accountCompletion({ type: "displayed", entries });
    }

    /**
     * A failed `query`/`displayed` catch-up. An account that has never published
     * has no PEP node yet, so the catch-up gets `item-not-found`; that common
     * case is reported as an empty completion rather than an error, so clients
     * don't have to parse the error XML to discover there is nothing to sync.
     */
    notifyDisplayedItemsError(stanza: XmppElement): void {
        if (!this.__consumeAccountQueryReply(stanza)) {
            return;
        }
        const error = stanza.getChild("error");
        if (error?.getChild("item-not-found")) {
            this.session?.log.debug(
                "displayed catch-up: the node does not exist yet, reporting an empty state",
            );
            this.__accountCompletion({ type: "displayed", entries: [] });
            return;
        }
        const condition = errorCondition(stanza);
        this.session?.log.warn(
            `displayed catch-up ${stanza.attrs.id ?? ""} for ${this.session?.__bareJid ?? "(unknown account)"} failed: ${condition}`,
        );
        this.__accountCompletion({ type: "displayed" }, errorXml(stanza));
    }

    /**
     * A live XEP-0490 notification: another client of the same user moved the
     * displayed state for a chat forward. Only accepted from the account's own
     * bare JID (XEP-0490 §7).
     */
    notifyDisplayed(stanza: XmppElement): void {
        if (!this.__isOwnBareJid(stanza.attrs.from)) {
            this.session?.log.warn(
                `ignoring displayed notification from ${stanza.attrs.from ?? "unknown sender"}; expected ${this.session?.__bareJid ?? "(unknown)"}`,
            );
            return;
        }
        const entries = parseDisplayedItems(pepEventItems(stanza));
        const rooms = this.session?.__mucRooms ?? new Set<string>();
        for (const { chat, stanzaId, by } of entries) {
            // A bare room (the room that assigned the stanza-id, or one joined
            // earlier) is a `room`; anything else — including a private message
            // in a group chat, whose full occupant JID we cannot tell from a
            // resource-qualified ordinary chat without the room — is a
            // `person`. The item id is authoritative and kept verbatim
            // (XEP-0490 §4.1), exactly as the catch-up returns it, so distinct
            // occupants never collapse into the same conversation. Using `by`
            // keeps a room update a room even before this device has joined it.
            const { type } = classifyDisplayedChat(
                chat,
                by,
                this.session?.__bareJid,
                rooms,
            );
            const object: ActivityObject = {
                type: "displayed",
                stanzaId,
            };
            if (by) object.by = by;
            this.session?.sendToClient({
                "@context": XMPP_CONTEXT,
                type: "update",
                actor: { id: this.session?.__bareJid ?? "", type: "person" },
                target: { id: chat, type },
                object,
            });
        }
    }

    /**
     * The result/error of an XEP-0490 publish IQ, settling the pending job.
     */
    notifyDisplayedPublished(stanza: XmppElement): void {
        const session = this.session;
        if (!session) return;
        const entry = this.__consumePending(
            session.__displayedPublishes,
            stanza,
            "displayed publish result",
        );
        if (!entry) {
            return;
        }
        if (stanza.attrs.type === "error") {
            session.log.warn(
                `displayed publish ${stanza.attrs.id ?? ""} for ${session.__bareJid ?? "(unknown account)"} failed: ${errorCondition(stanza)}`,
            );
            entry.settle(errorXml(stanza));
        } else {
            entry.settle();
        }
    }

    /**
     * The result/error of an XEP-0280 carbons enable/disable IQ, settling the
     * pending job.
     */
    notifyCarbonsResult(stanza: XmppElement): void {
        const session = this.session;
        if (!session) return;
        const entry = this.__consumePending(
            session.__carbonsRequests,
            stanza,
            "carbons result",
        );
        if (!entry) {
            return;
        }
        if (stanza.attrs.type === "error") {
            session.log.warn(
                `carbons request ${stanza.attrs.id ?? ""} for ${session.__bareJid ?? "(unknown account)"} failed: ${errorCondition(stanza)}`,
            );
            entry.settle(errorXml(stanza));
        } else {
            entry.settle();
        }
    }

    /**
     * The account's own server features, normalized to the capabilities the
     * client needs (XEP-0490 §7 requires confirming `pubsub#publish-options`).
     */
    notifyServerInfo(stanza: XmppElement): void {
        if (!this.__consumeAccountQueryReply(stanza)) {
            return;
        }
        const query = stanza.getChild("query");
        const features =
            query
                ?.getChildren("feature")
                .map((feature) => feature.attrs.var)
                .filter(
                    (value): value is string => typeof value === "string",
                ) ?? [];
        this.__accountCompletion({
            type: "server-info",
            "xmpp:displayed": {
                publishOptions: features.includes(
                    PUBSUB_PUBLISH_OPTIONS_FEATURE,
                ),
            },
        });
    }

    notifyServerInfoError(stanza: XmppElement): void {
        if (!this.__consumeAccountQueryReply(stanza)) {
            return;
        }
        this.session?.log.warn(
            `server-info query ${stanza.attrs.id ?? ""} for ${this.session?.__bareJid ?? "(unknown account)"} failed: ${errorCondition(stanza)}`,
        );
        this.__accountCompletion({ type: "server-info" }, errorXml(stanza));
    }

    online(): void {
        this.session?.log.debug("online");
    }

    private isRosterSender(stanza: XmppElement): boolean {
        // RFC 6121 2.1.6: trust only the server or the account's own bare JID.
        return (
            !stanza.attrs.from || stanza.attrs.from === this.session?.__bareJid
        );
    }

    private notifyRoster(stanza: XmppElement): void {
        if (!this.isRosterSender(stanza)) {
            return;
        }
        const failed = stanza.attrs.type === "error";
        const query = stanza.getChild("query", "jabber:iq:roster");
        if (!failed && !query) {
            return;
        }
        const items = query?.getChildren("item").map((item) => ({
            id: item.attrs.jid,
            name: item.attrs.name,
            subscription: item.attrs.subscription ?? "none",
            ask: item.attrs.ask,
            groups: item.getChildren("group").map((group) => group.getText()),
        }));
        this.session?.sendToClient({
            "@context": XMPP_CONTEXT,
            type: "query",
            actor: { id: this.session.__bareJid ?? "", type: "person" },
            object: failed ? { type: "roster" } : { type: "roster", items },
            ...(failed && {
                error:
                    stanza.getChild("error")?.toString() ?? stanza.toString(),
            }),
        });
    }

    stanza(stanza: XmppElement): void {
        if (
            stanza.is("iq") &&
            stanza.attrs.id?.startsWith(IQ_ID_ROSTER) &&
            (stanza.attrs.type === "result" || stanza.attrs.type === "error")
        ) {
            this.notifyRoster(stanza);
            return;
        }
        if (stanza.is("presence") && stanza.attrs.from) {
            const [room, nick] = stanza.attrs.from.split("/");
            const finish = this.session?.__pendingJoins.get(bareJidKey(room));
            if (finish && stanza.attrs.type === "error") {
                const condition = stanza
                    .getChild("error")
                    ?.children.find(
                        (child): child is XmppElement =>
                            typeof child !== "string" && child.name !== "text",
                    );
                finish(new Error(condition?.name ?? "Room join failed"));
                return;
            }
            // XEP-0045 §7.2: status 110 identifies us even if the room changed our nick.
            if (
                finish &&
                nick &&
                !stanza.attrs.type &&
                stanza
                    .getChild("x", "http://jabber.org/protocol/muc#user")
                    ?.getChildren("status")
                    .some((status) => status.attrs.code === "110")
            ) {
                finish();
            }
        }
        if (stanza.is("message")) {
            this.message(stanza);
        } else if (stanza.attrs.type === "error") {
            if (stanza.is("iq") && this.__routeIq(stanza)) {
                return;
            }
            this.notifyError(stanza);
        } else if (stanza.is("presence") && stanza.attrs.type === "subscribe") {
            this.subscribe(
                { id: this.session?.__bareJid ?? "", type: "person" },
                (stanza.attrs.from ?? "").split("/")[0],
            );
        } else if (
            stanza.is("presence") &&
            ["subscribed", "unsubscribe", "unsubscribed"].includes(
                stanza.attrs.type ?? "",
            )
        ) {
            // RFC 6121 3: not availability; the server's roster push carries the new state
            this.session?.log.debug(
                `ignoring ${stanza.attrs.type} presence from ${stanza.attrs.from}`,
            );
        } else if (stanza.is("presence")) {
            this.presence(stanza);
        } else if (stanza.is("iq")) {
            if (this.__routeIq(stanza)) {
                return;
            }

            const query = stanza.getChild("query", "jabber:iq:roster");
            if (
                stanza.attrs.type === "set" &&
                query &&
                this.isRosterSender(stanza)
            ) {
                const entries = query.getChildren("item");
                const self = {
                    id: this.session?.__bareJid ?? "",
                    type: "person",
                };
                for (const e in entries) {
                    if (!Object.hasOwn(entries, e)) {
                        continue;
                    }
                    this.session?.log.debug("STANZA ATTRS: ", entries[e].attrs);
                    if (entries[e].attrs.subscription === "both") {
                        this.session?.sendToClient({
                            "@context": XMPP_CONTEXT,
                            type: "update",
                            actor: {
                                id: entries[e].attrs.jid ?? "",
                                name: entries[e].attrs.name,
                                type: "person",
                            },
                            target: self,
                            object: {
                                type: "presence",
                                presence: getPresence(entries[e]),
                            },
                        });
                    } else if (
                        entries[e].attrs.subscription === "from" &&
                        entries[e].attrs.ask &&
                        entries[e].attrs.ask === "subscribe"
                    ) {
                        this.session?.sendToClient({
                            "@context": XMPP_CONTEXT,
                            type: "update",
                            actor: {
                                id: entries[e].attrs.jid ?? "",
                                name: entries[e].attrs.name,
                                type: "person",
                            },
                            target: self,
                            object: {
                                type: "presence",
                                presence: "notauthorized",
                            },
                        });
                    } else {
                        this.subscribe(
                            self,
                            entries[e].attrs.jid ?? "",
                            entries[e].attrs.name,
                        );
                    }
                }
            }
        } else {
            this.session?.log.debug(`got XMPP unknown stanza... ${stanza}`);
        }
    }
}
