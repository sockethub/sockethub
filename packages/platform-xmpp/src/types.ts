import type {
    ActivityActor,
    CredentialsObject,
    Logger,
    PlatformCallback,
    PlatformSendToClient,
    PlatformSession,
} from "@sockethub/schemas";

/** XEP-0490 namespace: the private PEP node holding the displayed state. */
export const MDS_DISPLAYED_NS = "urn:xmpp:mds:displayed:0";
/** XEP-0359 stanza-id namespace (the payload of a displayed item). */
export const STANZA_ID_NS = "urn:xmpp:sid:0";
/** XEP-0060 publish-options feature; the client must confirm it before publishing (XEP-0490 §7). */
export const PUBSUB_PUBLISH_OPTIONS_FEATURE =
    "http://jabber.org/protocol/pubsub#publish-options";

/** A displayed-state pointer: an XEP-0359 stanza-id, and its `by`. */
export interface XmppDisplayedPointer {
    stanzaId: string;
    by?: string;
}

/** Inbound `object` of a `displayed` job (`update` verb = publish). */
export interface XmppDisplayedPublishObject {
    type: "displayed";
    stanzaId?: string;
    publishOptions?: boolean;
}

/** A single XEP-0490 catch-up entry: a chat JID and its displayed stanza-id. */
export interface XmppDisplayedEntry {
    chat: string;
    stanzaId: string;
    by?: string;
}

export interface XmppPlatformSession extends PlatformSession {
    id: string;
}

export interface XmppCredentialsObject extends CredentialsObject {
    object: {
        type: string;
        userAddress: string;
        password: string;
        server?: string;
        port?: number;
        resource: string;
    };
}

export interface XmppBuiltCredentials {
    service: string;
    /** JID domain, used for the stream `to` and TLS SNI (XEP-0368 §3 rule 6). */
    domain: string;
    username: string;
    password: string;
    resource?: string;
}

/**
 * Narrow interface for what IncomingHandlers uses from the XMPP platform instance.
 * Avoids a circular import between incoming-handlers.ts and index.ts.
 */
export interface XmppHandlerSession {
    log: Logger;
    sendToClient: PlatformSendToClient;
    __knownRooms: Set<string>;
    __pendingJoins: Map<string, (error?: Error) => void>;
    /** Bare JID of the authenticated account, set on connect. */
    __bareJid?: string;
    /** In-flight MAM queries keyed by their `mam_` id, for result correlation. */
    __mamQueries: Map<string, XmppMamQuery>;
    /** In-flight displayed publishes keyed by their `displayed_publish_` id. */
    __displayedPublishes: Map<string, PlatformCallback>;
    /**
     * In-flight account-self queries (`displayed_query_`/`server_info_`) keyed
     * by their IQ id, so unsolicited results/errors are not trusted.
     */
    __accountQueries: Map<string, XmppAccountQuery>;
    actor?: ActivityActor;
    connection?: { disconnect?: () => void };
}

/**
 * Context for an in-flight XEP-0313 MAM query, keyed by the query's `mam_` id.
 * The target lets streamed results be attributed to the room/conversation the
 * client asked about (the outer `<message>` envelope only carries the archive).
 */
export interface XmppMamQuery {
    target?: ActivityActor;
    /**
     * The archive entity the query was addressed to (the room JID for a MUC,
     * or the account's own bare JID for 1:1). Streamed results and the
     * completion are only accepted when the stanza `from` matches this, per
     * XEP-0313 §4 — a peer cannot forge the server-stamped `from`.
     */
    archive?: string;
    /**
     * The client's correlation token (echoed in the completion), if one was
     * supplied. Lets the client match a completion to its request even after a
     * timeout. Distinct from the internal `mam_` IQ id that keys the query.
     */
    queryId?: string;
    /**
     * The server-bound full JID (falling back to the account/actor JID), so the
     * timeout completion is addressed like the `<fin>`/error completions, which
     * use the response stanza's `to`.
     */
    respondTo?: string;
    /**
     * Timer that removes the query and emits an error completion when the
     * server stops answering. Cleared on `<fin>`/error and in `cleanup()`.
     */
    timer?: ReturnType<typeof setTimeout>;
    /**
     * Re-arm the (idle) timeout. Called when a matching result arrives, so a
     * slow page that keeps streaming is not cut off: the timeout only fires
     * after `MAM_QUERY_TIMEOUT_MS` without a result.
     */
    resetTimer?: () => void;
}

/** Inbound `object` of a MUC join (`join` verb, `object.type: "join"`). */
export interface XmppJoinObject {
    type: "join";
    /**
     * `false` requests no MUC discussion history by emitting
     * `<history maxchars='0'/>` (XEP-0045 §7.2.14).
     */
    history?: boolean;
}

/**
 * Context for an in-flight account-self IQ (an XEP-0490 displayed catch-up or a
 * server-info disco), keyed by its `displayed_query_`/`server_info_` id. The
 * expected `from` lets an unsolicited result/error be rejected: RFC 6120
 * §8.1.2.1 only allows an omitted `from` from the account's own server.
 */
export interface XmppAccountQuery {
    /** The account's own bare JID (lowercased) that is expected to answer. */
    expectedFrom: string;
}

/** Inbound `object` of a MAM history query (`query` verb, `object.type: "mam"`). */
export interface XmppMamQueryObject {
    type: "mam";
    /** Page size (XEP-0059 `<max>`). */
    max?: number;
    /** ISO 8601 lower bound for the message archive. */
    start?: string;
    /** ISO 8601 upper bound for the message archive. */
    end?: string;
    /** RSM id to fetch messages *before*, or `true` for the most recent page. */
    before?: string | true;
    /** RSM id to fetch messages *after*. */
    after?: string;
    /** 1:1 peer bare JID (auto-derived from the target for person queries),
     *  or an optional publisher/occupant filter on a room query. */
    with?: string;
    /** Optional client correlation token, echoed in the completion. */
    queryId?: string;
}
