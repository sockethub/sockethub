import packageJson from "../package.json" with { type: "json" };

const version = packageJson.version;
const ROOM_ID_PATTERN = "^[#&+!][^\\s]+@[^\\s@]+$";

export const PlatformIrcSchema = {
    name: "irc",
    version: version,
    contextUrl: "https://sockethub.org/ns/context/platform/irc/v1.jsonld",
    contextVersion: "1",
    schemaVersion: "1",
    messages: {
        required: ["type"],
        properties: {
            type: {
                enum: [
                    "connect",
                    "update",
                    "join",
                    "leave",
                    "send",
                    "query",
                    "announce",
                    "disconnect",
                ],
            },
            // Inbound object shapes the client may send (when present). Owned by
            // this platform now that the base envelope no longer enumerates a
            // global object vocabulary.
            object: {
                oneOf: [
                    { $ref: "#/definitions/objectTypes/message" },
                    { $ref: "#/definitions/objectTypes/topic" },
                    { $ref: "#/definitions/objectTypes/address" },
                    { $ref: "#/definitions/objectTypes/attendance" },
                    { $ref: "#/definitions/objectTypes/channels" },
                    { $ref: "#/definitions/objectTypes/disconnect" },
                ],
            },
            // Room targets must be server-qualified as `<prefix>channel@server`,
            // consistent with what the platform emits inbound (see irc2as) and
            // with how person actors are addressed (`nick@server`). A bare
            // `#channel` or an id without an RFC 2811 channel prefix
            // (`#`, `&`, `+`, `!`) is rejected. Runtime validation against
            // the server's live CHANTYPES happens in the platform.
            // Non-room targets (e.g. person PMs / nick-change) are left
            // unconstrained here.
            target: {
                type: "object",
                if: {
                    required: ["type"],
                    properties: { type: { const: "room" } },
                },
                // biome-ignore lint/suspicious/noThenProperty: JSON Schema `then` conditional keyword, not a thenable
                then: {
                    required: ["id"],
                    properties: {
                        id: { type: "string", pattern: ROOM_ID_PATTERN },
                    },
                },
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
                        content: { type: "string" },
                    },
                },
                topic: {
                    type: "object",
                    required: ["type", "content"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["topic"] },
                        content: { type: "string" },
                    },
                },
                address: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: { type: { enum: ["address"] } },
                },
                attendance: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: { type: { enum: ["attendance"] } },
                },
                // `name` is an optional LIST mask (one IRC middle parameter).
                channels: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["channels"] },
                        name: {
                            type: "string",
                            minLength: 1,
                            pattern: "^[^\\s]+$",
                        },
                    },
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
    // Outbound (platform -> client) via the irc2as translator. Strict: every
    // message type, object type, and field is enumerated. Validated against the
    // canonical irc2as output fixtures.
    responses: {
        type: "object",
        required: ["type", "actor"],
        additionalProperties: false,
        properties: {
            "@context": { type: "array", items: { type: "string" } },
            id: { type: "string" },
            published: { type: "string" },
            type: {
                enum: [
                    "connect",
                    "update",
                    "send",
                    "join",
                    "leave",
                    "add",
                    "remove",
                    "query",
                    "disconnect",
                ],
            },
            actor: {
                oneOf: [
                    { $ref: "#/definitions/responses/person" },
                    { $ref: "#/definitions/responses/service" },
                    { $ref: "#/definitions/responses/room" },
                ],
            },
            target: {
                oneOf: [
                    { $ref: "#/definitions/responses/person" },
                    { $ref: "#/definitions/responses/room" },
                    { $ref: "#/definitions/responses/service" },
                ],
            },
            error: { type: "string" },
            object: {
                oneOf: [
                    { $ref: "#/definitions/responses/connect" },
                    { $ref: "#/definitions/responses/message" },
                    { $ref: "#/definitions/responses/me" },
                    { $ref: "#/definitions/responses/presence" },
                    { $ref: "#/definitions/responses/topic" },
                    { $ref: "#/definitions/responses/address" },
                    { $ref: "#/definitions/responses/relationship" },
                    { $ref: "#/definitions/responses/channels" },
                    { $ref: "#/definitions/responses/attendance" },
                    { $ref: "#/definitions/responses/disconnect" },
                ],
            },
        },
        definitions: {
            responses: {
                person: {
                    type: "object",
                    required: ["id", "type"],
                    additionalProperties: false,
                    properties: {
                        id: { type: "string" },
                        type: { enum: ["person"] },
                        name: { type: "string" },
                    },
                },
                service: {
                    type: "object",
                    required: ["id", "type"],
                    additionalProperties: false,
                    properties: {
                        id: { type: "string" },
                        type: { enum: ["service"] },
                        name: { type: "string" },
                    },
                },
                room: {
                    type: "object",
                    required: ["id", "type"],
                    additionalProperties: false,
                    properties: {
                        // Server-qualified room id: `<prefix>channel@server`.
                        id: { type: "string", pattern: ROOM_ID_PATTERN },
                        type: { enum: ["room"] },
                        name: { type: "string" },
                    },
                },
                // Connection state: `reconnecting`, `failed` or `online`.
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
                message: {
                    type: "object",
                    required: ["type", "content"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["message"] },
                        content: { type: "string" },
                    },
                },
                me: {
                    type: "object",
                    required: ["type", "content"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["me"] },
                        content: { type: "string" },
                    },
                },
                presence: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["presence"] },
                        role: {
                            enum: ["owner", "member", "participant", "admin"],
                        },
                    },
                },
                attendance: {
                    type: "object",
                    required: ["type", "members"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["attendance"] },
                        members: { type: "array", items: { type: "string" } },
                        roles: {
                            type: "object",
                            additionalProperties: {
                                enum: ["owner", "admin", "participant"],
                            },
                        },
                    },
                },
                topic: {
                    type: "object",
                    required: ["type", "content"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["topic"] },
                        content: { type: "string" },
                    },
                },
                address: {
                    type: "object",
                    required: ["type"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["address"] },
                    },
                },
                relationship: {
                    type: "object",
                    required: ["type", "relationship"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["relationship"] },
                        relationship: { enum: ["role"] },
                        subject: {
                            type: "object",
                            required: ["type", "role"],
                            additionalProperties: false,
                            properties: {
                                type: { enum: ["presence"] },
                                role: {
                                    enum: [
                                        "owner",
                                        "member",
                                        "participant",
                                        "admin",
                                    ],
                                },
                            },
                        },
                        object: { $ref: "#/definitions/responses/room" },
                    },
                },
                // Reply to a `query` for `channels` (RPL_LIST rows).
                channels: {
                    type: "object",
                    required: ["type", "items"],
                    additionalProperties: false,
                    properties: {
                        type: { enum: ["channels"] },
                        truncated: { type: "boolean" },
                        items: {
                            type: "array",
                            items: {
                                type: "object",
                                required: [
                                    "id",
                                    "type",
                                    "name",
                                    "members",
                                    "summary",
                                ],
                                additionalProperties: false,
                                properties: {
                                    id: {
                                        type: "string",
                                        pattern: "^[#&+!][^\\s]+@[^\\s@]+$",
                                    },
                                    type: { enum: ["room"] },
                                    name: { type: "string" },
                                    members: { type: "number" },
                                    summary: { type: "string" },
                                },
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
            // TODO platforms shouldn't have to define the actor property
            //  if they don't want to, just credential specifics
            actor: {
                type: "object",
                required: ["id"],
            },
            object: {
                type: "object",
                required: ["type", "nick", "server"],
                additionalProperties: false,
                // password and token are mutually exclusive
                not: { required: ["password", "token"] },
                // When saslMechanism is set, the matching secret must be
                // present: PLAIN requires password or token, OAUTHBEARER
                // requires token. Bare saslMechanism without a secret is
                // rejected. Expressed as allOf with negated implications
                // to avoid if/then (which trips the biome noThenProperty
                // rule).
                allOf: [
                    {
                        // PLAIN → password or token required
                        anyOf: [
                            {
                                not: {
                                    properties: {
                                        saslMechanism: { const: "PLAIN" },
                                    },
                                    required: ["saslMechanism"],
                                },
                            },
                            { required: ["password"] },
                            { required: ["token"] },
                        ],
                    },
                    {
                        // OAUTHBEARER → token required
                        anyOf: [
                            {
                                not: {
                                    properties: {
                                        saslMechanism: {
                                            const: "OAUTHBEARER",
                                        },
                                    },
                                    required: ["saslMechanism"],
                                },
                            },
                            { required: ["token"] },
                        ],
                    },
                ],
                properties: {
                    type: {
                        type: "string",
                    },
                    nick: {
                        type: "string",
                    },
                    username: {
                        type: "string",
                    },
                    password: {
                        type: "string",
                        minLength: 1,
                    },
                    token: {
                        type: "string",
                        minLength: 1,
                    },
                    server: {
                        type: "string",
                    },
                    port: {
                        type: "number",
                    },
                    secure: {
                        type: "boolean",
                    },
                    sasl: {
                        type: "boolean",
                    },
                    saslMechanism: {
                        type: "string",
                        enum: ["PLAIN", "OAUTHBEARER"],
                    },
                    allowInvalidCert: {
                        type: "boolean",
                    },
                },
            },
        },
    },
};
