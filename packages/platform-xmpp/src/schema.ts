import type { PlatformSchemaStruct } from "@sockethub/schemas";
import PackageJSON from "../package.json" with { type: "json" };

export const PlatformSchema: PlatformSchemaStruct = {
    name: "xmpp",
    version: PackageJSON.version,
    contextUrl: "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld",
    contextVersion: "1",
    schemaVersion: "1",
    messages: {
        required: ["type"],
        properties: {
            type: {
                enum: [
                    "connect",
                    "join",
                    "leave",
                    "send",
                    "update",
                    "request-friend",
                    "remove-friend",
                    "make-friend",
                    "query",
                    "disconnect",
                ],
            },
            // Inbound object shapes the client may send (when present). Owned by
            // this platform now that the base envelope no longer enumerates a
            // global object vocabulary.
            object: {
                oneOf: [
                    { $ref: "#/definitions/objectTypes/message" },
                    { $ref: "#/definitions/objectTypes/presence" },
                    { $ref: "#/definitions/objectTypes/attendance" },
                    { $ref: "#/definitions/objectTypes/roster" },
                    { $ref: "#/definitions/objectTypes/room-info" },
                    { $ref: "#/definitions/objectTypes/mam" },
                    { $ref: "#/definitions/objectTypes/join" },
                    { $ref: "#/definitions/objectTypes/displayed" },
                    { $ref: "#/definitions/objectTypes/serverInfo" },
                    { $ref: "#/definitions/objectTypes/disconnect" },
                ],
            },
        },
        definitions: {
            objectTypes: {
                message: {
                    type: "object",
                    required: ["type", "content"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["message"] },
                        id: { type: "string" },
                        content: { type: "string" },
                        "xmpp:replace": {
                            type: "object",
                            required: ["id"],
                            additionalProperties: false,
                            properties: { id: { type: "string" } },
                        },
                    },
                },
                presence: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["presence"] },
                        presence: {
                            enum: [
                                "away",
                                "chat",
                                "dnd",
                                "xa",
                                "offline",
                                "online",
                            ],
                        },
                        content: { type: "string" },
                    },
                },
                roster: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: { type: { enum: ["roster"] } },
                },
                attendance: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: { type: { enum: ["attendance"] } },
                },
                "room-info": {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: { type: { enum: ["room-info"] } },
                },
                // XEP-0313 MAM history query (see the platform README).
                mam: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["mam"] },
                        max: { type: "integer", minimum: 1 },
                        start: { type: "string" },
                        end: { type: "string" },
                        after: { type: "string" },
                        // 1:1 peer JID (localpart@domain), a MUC
                        // occupant/publisher filter (`room@service/nick`), or a
                        // localpart-less component/gateway JID (`domain`), all of
                        // which XEP-0313 §4.1.1 allows as a filter. The optional
                        // localpart and optional `/resource` also reject
                        // resource-only values (`/nick`) and a missing domain
                        // (`user@`, `user@/nick`), which would normalize to an
                        // empty filter and silently select the whole archive.
                        with: {
                            type: "string",
                            minLength: 1,
                            pattern: "^(?:[^/@]+@)?[^/@]+(?:/.*)?$",
                        },
                        // An RSM id, or `true` for the most recent page
                        // (emits an empty <before/> child).
                        before: {
                            oneOf: [
                                { type: "string" },
                                { type: "boolean", enum: [true] },
                            ],
                        },
                        // Client correlation token, echoed in the completion so a
                        // late completion can be matched to its request.
                        queryId: { type: "string" },
                    },
                },
                // MUC join options (only used when the client supplies them).
                join: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["join"] },
                        // `false` requests no MUC discussion history by
                        // emitting <history maxchars='0'/> (XEP-0045 §7.2.14).
                        history: { type: "boolean" },
                    },
                },
                // XEP-0490 publish: the stanza-id of the last displayed message.
                displayed: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["displayed"] },
                        stanzaId: { type: "string" },
                        // The bare JID of the group chat when the target is a
                        // private message in one, so its full occupant JID is
                        // kept as the item id even if the room is not joined.
                        room: { type: "string" },
                        // Set by the client after confirming the server
                        // advertises `http://jabber.org/protocol/pubsub#publish-options`;
                        // the platform refuses to publish without it.
                        publishOptions: { type: "boolean" },
                    },
                },
                // Query the account's own server capabilities (disco#info).
                serverInfo: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: { type: { enum: ["server-info"] } },
                },
                // `allSessions` closes the connection for every session
                // sharing it, not only for the one that asks.
                disconnect: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["disconnect"] },
                        allSessions: { type: "boolean" },
                    },
                },
            },
        },
    },
    // Outbound (platform -> client). Strict: every message type, object type,
    // and field the platform emits is enumerated. Validated against the
    // incoming-handlers test fixtures.
    responses: {
        type: "object",
        required: ["type", "actor"],
        additionalProperties: false,
        properties: {
            "@context": { type: "array", items: { type: "string" } },
            id: { type: "string" },
            type: {
                enum: [
                    "connect",
                    "close",
                    "error",
                    "update",
                    "send",
                    "query",
                    "request-friend",
                    "join",
                    "leave",
                    "disconnect",
                ],
            },
            actor: { $ref: "#/definitions/responses/jid" },
            target: { $ref: "#/definitions/responses/jid" },
            error: { type: "string" },
            published: { type: "string" },
            object: {
                oneOf: [
                    { $ref: "#/definitions/responses/message" },
                    { $ref: "#/definitions/responses/presence" },
                    { $ref: "#/definitions/responses/attendance" },
                    { $ref: "#/definitions/responses/roster" },
                    { $ref: "#/definitions/responses/roomInfo" },
                    { $ref: "#/definitions/responses/connect" },
                    { $ref: "#/definitions/responses/mam" },
                    { $ref: "#/definitions/responses/displayed" },
                    { $ref: "#/definitions/responses/serverInfo" },
                    { $ref: "#/definitions/responses/disconnect" },
                ],
            },
        },
        definitions: {
            responses: {
                jid: {
                    type: "object",
                    required: ["id", "type"],
                    additionalProperties: false,
                    properties: {
                        id: { type: "string" },
                        type: { enum: ["person", "room"] },
                        name: { type: "string" },
                    },
                },
                message: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["message"] },
                        id: { type: "string" },
                        content: { type: "string" },
                        "xmpp:stanza-id": { type: "string" },
                        "xmpp:replace": {
                            type: "object",
                            required: ["id"],
                            additionalProperties: false,
                            properties: { id: { type: "string" } },
                        },
                        // Marks an archived (MAM) result, and echoes the client's
                        // correlation token when one was supplied. Its presence
                        // distinguishes an archived message from live traffic.
                        "xmpp:mam": {
                            type: "object",
                            additionalProperties: false,
                            properties: {
                                queryId: { type: "string" },
                            },
                        },
                    },
                },
                presence: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["presence"] },
                        presence: {
                            enum: [
                                "away",
                                "chat",
                                "dnd",
                                "xa",
                                "offline",
                                "online",
                                "notauthorized",
                            ],
                        },
                        content: { type: "string" },
                    },
                },
                roster: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["roster"] },
                        items: {
                            type: "array",
                            items: {
                                type: "object",
                                required: ["id", "subscription", "groups"],
                                additionalProperties: false,
                                properties: {
                                    id: { type: "string" },
                                    name: { type: "string" },
                                    subscription: {
                                        enum: ["none", "to", "from", "both"],
                                    },
                                    ask: { enum: ["subscribe"] },
                                    groups: {
                                        type: "array",
                                        items: { type: "string" },
                                    },
                                },
                            },
                        },
                    },
                },
                attendance: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["attendance"] },
                        members: { type: "array", items: { type: "string" } },
                    },
                },
                connect: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["connect"] },
                        status: { type: "string" },
                        condition: { type: "string" },
                    },
                },
                // Another session closed the connection for every session.
                disconnect: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["disconnect"] },
                        allSessions: { type: "boolean" },
                    },
                },
                // Completion of a XEP-0313 MAM history query (paging data from
                // <fin>). Only `type` is required, so an error completion can
                // carry `{ type: "mam" }` plus a top-level `error`.
                mam: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["mam"] },
                        complete: { type: "boolean" },
                        // XEP-0313 §4.3.2: whether the archive's results are
                        // stable (safe to cache long-term). Always emitted on a
                        // `<fin>` completion (a `<fin>` without the attribute
                        // means stable); absent on error/timeout completions.
                        stable: { type: "boolean" },
                        count: { type: "integer", minimum: 0 },
                        first: { type: "string" },
                        last: { type: "string" },
                        // Echoes the client's correlation token when one was sent.
                        queryId: { type: "string" },
                    },
                },
                // XEP-0490 displayed state: a single chat pointer (an `update`
                // notification) or a list of pointers (a `query` catch-up).
                displayed: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["displayed"] },
                        stanzaId: { type: "string" },
                        by: { type: "string" },
                        entries: {
                            type: "array",
                            items: {
                                $ref: "#/definitions/responses/displayedEntry",
                            },
                        },
                    },
                },
                displayedEntry: {
                    type: "object",
                    required: ["chat", "stanzaId"],
                    additionalProperties: false,
                    properties: {
                        chat: { type: "string" },
                        stanzaId: { type: "string" },
                        by: { type: "string" },
                    },
                },
                // Normalized account/server capabilities, as discovered by a
                // `query`/`server-info` job. Keeps XEP-specific feature
                // strings out of the client.
                serverInfo: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["server-info"] },
                        "xmpp:displayed": {
                            type: "object",
                            required: ["publishOptions"],
                            additionalProperties: false,
                            properties: {
                                publishOptions: { type: "boolean" },
                            },
                        },
                    },
                },
                roomInfoField: {
                    type: "object",
                    required: ["type", "value"],
                    additionalProperties: false,
                    properties: {
                        type: { type: "string" },
                        label: { type: "string" },
                        value: {
                            oneOf: [
                                { type: "string" },
                                { type: "number" },
                                { type: "boolean" },
                                { type: "null" },
                                { type: "array", items: { type: "string" } },
                            ],
                        },
                        options: {
                            type: "array",
                            items: {
                                type: "object",
                                required: ["label", "value"],
                                additionalProperties: false,
                                properties: {
                                    label: { type: "string" },
                                    value: { type: "string" },
                                },
                            },
                        },
                    },
                },
                roomInfo: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["room-info"] },
                        features: { type: "array", items: { type: "string" } },
                        identities: {
                            type: "array",
                            items: {
                                type: "object",
                                required: ["category", "type"],
                                additionalProperties: false,
                                properties: {
                                    category: { type: "string" },
                                    type: { type: "string" },
                                    name: { type: "string" },
                                },
                            },
                        },
                        roominfo: {
                            type: "object",
                            additionalProperties: {
                                $ref: "#/definitions/responses/roomInfoField",
                            },
                        },
                        roomconfig: {
                            type: "object",
                            additionalProperties: {
                                $ref: "#/definitions/responses/roomInfoField",
                            },
                        },
                        custom: {
                            type: "object",
                            additionalProperties: {
                                $ref: "#/definitions/responses/roomInfoField",
                            },
                        },
                    },
                },
            },
        },
    },
    credentials: {
        required: ["object"],
        properties: {
            // TODO platforms shouldn't have to define the actor property if
            //  they don't want to, just credential specifics
            actor: {
                type: "object",
                required: ["id"],
            },
            object: {
                type: "object",
                required: ["type", "userAddress", "resource", "password"],
                additionalProperties: false,
                properties: {
                    type: {
                        type: "string",
                    },
                    userAddress: {
                        type: "string",
                    },
                    password: {
                        type: "string",
                    },
                    server: {
                        type: "string",
                    },
                    port: {
                        type: "integer",
                        minimum: 1,
                        maximum: 65535,
                    },
                    resource: {
                        type: "string",
                    },
                },
            },
        },
    },
};
