import type {
    ActivityActor,
    CredentialsObject,
    Logger,
    PlatformSendToClient,
    PlatformSession,
} from "@sockethub/schemas";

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
    /** Bare JID of the authenticated account, set on connect. */
    __bareJid?: string;
    /** In-flight MAM queries keyed by their `mam_` id, for result correlation. */
    __mamQueries: Map<string, XmppMamQuery>;
    actor?: ActivityActor;
    connection?: { disconnect?: () => void };
}

/**
 * Context for an in-flight XEP-0313 MAM query, keyed by the query's `mam_` id.
 * The target lets streamed results be attributed to the room/conversation the
 * client asked about (the outer `<message>` envelope only carries the archive).
 */
export interface XmppMamQuery {
    target?: { id: string; type: string };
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
     * timeout.
     */
    queryId?: string;
    /**
     * Timer that removes the query and emits an error completion when the
     * server never answers. Cleared on `<fin>`/error and in `cleanup()`.
     */
    timer?: ReturnType<typeof setTimeout>;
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
