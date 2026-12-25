import type {
    ActivityActor,
    ActivityObject,
    CredentialsObject,
    Logger,
    PlatformCallback,
    PlatformSendToClient,
    PlatformSession,
} from "@sockethub/schemas";

/** Inbound `object` of a `carbons` job (`update` verb = enable/disable XEP-0280). */
export interface XmppCarbonsObject {
    type: "carbons";
    enabled: boolean;
}

/**
 * Context for an in-flight XEP-0280 carbons enable/disable IQ, keyed by its
 * `carbons_` id.
 */
export interface XmppCarbonsRequest {
    settle: PlatformCallback;
    timer: ReturnType<typeof setTimeout>;
    /** True for automatic reconnect restorations that have no caller job waiting. */
    reconnect?: boolean;
}

/** Inbound `object` of a `displayed` job (`update` verb = publish). */
export interface XmppDisplayedPublishObject {
    type: "displayed";
    stanzaId?: string;
    /**
     * The bare JID of the group chat when the target is a private message in
     * one (XEP-0490 §4.1). Naming the room keeps the target's full occupant JID
     * as the item id instead of collapsing it to the room's bare JID, even
     * before this client has (re-)joined the room.
     */
    room?: string;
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
    /** Bare JIDs of rooms ever joined (lowercased), kept across `leave`. */
    __mucRooms: Set<string>;
    /** Bare JID of the authenticated account, set on connect. */
    __bareJid?: string;
    /** In-flight MAM queries keyed by their `mam_` id, for result correlation. */
    __mamQueries: Map<string, XmppMamQuery>;
    /** In-flight displayed publishes keyed by their `displayed_publish_` id. */
    __displayedPublishes: Map<string, XmppDisplayedPublish>;
    /** In-flight carbons enable/disable requests keyed by their `carbons_` id. */
    __carbonsRequests: Map<string, XmppCarbonsRequest>;
    /**
     * In-flight account-self queries (`displayed_query_`/`server_info_`) by their
     * IQ id, so unsolicited results/errors are not trusted and a lost query can
     * time out. The expected sender is the account's own bare JID, computed at
     * check time.
     */
    __accountQueries: Map<string, XmppAccountQuery>;
    /**
     * In-flight room attendance and room-info queries, keyed by IQ id. Replies
     * are accepted only for an open query whose room matches the stanza `from`.
     */
    __roomQueries: Map<string, XmppRoomQuery>;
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
 * Context for an in-flight displayed publish, keyed by its `displayed_publish_`
 * id. The settle callback resolves the client job when the server's result/error
 * arrives (or the timer fires).
 */
export interface XmppDisplayedPublish {
    settle: PlatformCallback;
    timer: ReturnType<typeof setTimeout>;
}

/**
 * Context for an in-flight account-self query (`displayed_query_`/`server_info_`),
 * keyed by its IQ id. `object` is the completion object to emit if the server
 * never answers; `timer` fires that error completion.
 */
export interface XmppAccountQuery {
    object: ActivityObject;
    timer: ReturnType<typeof setTimeout>;
}

/** In-flight disco query addressed to a room. */
export interface XmppRoomQuery {
    timer: ReturnType<typeof setTimeout>;
    kind: "attendance" | "room-info";
    /** Bare room JID, lowercased, that the reply must come from. */
    room: string;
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
