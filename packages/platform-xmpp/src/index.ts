/**
 * This is a platform for Sockethub implementing XMPP functionality.
 *
 * Developed by Nick Jennings (https://github.com/silverbucket)
 *
 * Sockethub is licensed under the LGPLv3.
 * See the LICENSE file for details.
 *
 * The latest version of this module can be found here:
 *   git://github.com/sockethub/sockethub.git
 *
 * For more information about Sockethub visit http://sockethub.org/.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 */

import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { TLSSocket } from "node:tls";
import type {
    ActivityObject,
    ActivityStream,
    Logger,
    PersistentPlatformConfig,
    PersistentPlatformInterface,
    PlatformCallback,
    PlatformSchemaStruct,
    PlatformSendToClient,
} from "@sockethub/schemas";
import { buildCanonicalContext } from "@sockethub/schemas";
import { toError } from "@sockethub/util/error";
import {
    client,
    type XmppClientInstance,
    type XmppClientOptions,
    type XmppElement,
    xml,
} from "@xmpp/client";
import { accountCompletion } from "./account-completion.js";
import {
    CAPS_FEATURES,
    CAPS_HASH,
    CAPS_IDENTITY,
    CAPS_NODE,
    CAPS_NS,
    CAPS_VER,
    DISCO_INFO_NS,
} from "./caps.js";
import {
    CARBONS_NS,
    IQ_ID_ATTENDANCE,
    IQ_ID_CARBONS,
    IQ_ID_DISPLAYED_PUBLISH,
    IQ_ID_DISPLAYED_QUERY,
    IQ_ID_MAM,
    IQ_ID_ROOM_INFO,
    IQ_ID_ROSTER,
    IQ_ID_SERVER_INFO,
    MDS_DISPLAYED_NS,
    PUBSUB_NS,
    PUBSUB_PUBLISH_OPTIONS_FEATURE,
    STANZA_ID_NS,
} from "./constants.js";
import { guardXmppConnections, resolveWithoutHostMeta } from "./guard.js";
import { IncomingHandlers } from "./incoming-handlers.js";
import { classifyDisplayedChat } from "./jid.js";
import { mamCompletion } from "./mam-completion.js";
import { PlatformSchema } from "./schema.js";
import type {
    XmppAccountQuery,
    XmppCarbonsObject,
    XmppCarbonsRequest,
    XmppCredentialsObject,
    XmppDisplayedPublish,
    XmppDisplayedPublishObject,
    XmppJoinObject,
    XmppMamQuery,
    XmppMamQueryObject,
    XmppPlatformSession,
    XmppRoomQuery,
} from "./types.js";
import { bareJidKey, utils } from "./utils.js";

export type {
    XmppAccountQuery,
    XmppCarbonsObject,
    XmppCarbonsRequest,
    XmppCredentialsObject,
    XmppDisplayedEntry,
    XmppDisplayedPublish,
    XmppDisplayedPublishObject,
    XmppJoinObject,
    XmppMamQuery,
    XmppMamQueryObject,
    XmppPlatformSession,
} from "./types.js";

/**
 * How long a MAM query may stay open before the platform gives up: it removes
 * the entry and emits an error completion, so a lost query never leaks or
 * leaves the client waiting. Longer than the client's own timeout (10s).
 */
const MAM_QUERY_TIMEOUT_MS = 30000;

/**
 * How long an account-self query (`displayed` catch-up or `server-info`) may stay
 * open before the platform gives up: it drops the entry and emits an error
 * completion, so a lost query never leaves the client waiting.
 */
const ACCOUNT_QUERY_TIMEOUT_MS = 30000;
const ROOM_QUERY_TIMEOUT_MS = 30000;

/**
 * How long a displayed publish may stay open before the platform gives up: the
 * server's result/error normally settles it sooner, but a lost IQ must not leave
 * the client job hanging until disconnect.
 */
const DISPLAYED_PUBLISH_TIMEOUT_MS = 30000;
const CARBONS_REQUEST_TIMEOUT_MS = 30000;

/**
 * xmpp.js never sets TLS SNI, and `@xmpp/resolve` connects to raw IPs from
 * SRV/A lookups, so direct TLS (`xmpps://`) is validated against the IP and
 * fails (ERR_TLS_CERT_ALTNAME_INVALID). Both connect paths call
 * `Transport.prototype.socketParameters(uri)`, so wrapping the prototypes
 * covers them.
 *
 * The transport classes are shared module-level prototypes, so the wrapper is
 * installed once per prototype and keeps the active domain in prototype state.
 * That state is refreshed on every call: a later client for a different JID
 * domain must not reuse the first wrapper's servername, and an IP-literal
 * domain must send no SNI at all. Remove once xmpp.js sets `servername`
 * upstream (xmppjs/xmpp.js#1128) and `@xmpp/*` is bumped.
 */
export function setTlsServername(
    client: XmppClientInstance,
    domain: string,
): void {
    // SNI must be a hostname; tls.connect throws on IP literals (Node >= 21).
    const servername = isIP(domain) ? undefined : domain;
    for (const transport of client.transports ?? []) {
        const proto = transport.prototype as {
            socketParameters(service: string): unknown;
            __sockethubSniOriginal?: (service: string) => unknown;
            __sockethubSniServername?: string;
        };
        if (!proto.__sockethubSniOriginal) {
            const original = proto.socketParameters;
            proto.__sockethubSniOriginal = original;
            proto.socketParameters = function (service: string) {
                const params = original.call(this, service);
                if (
                    params &&
                    typeof params === "object" &&
                    proto.__sockethubSniServername !== undefined
                ) {
                    (params as { servername?: string }).servername =
                        proto.__sockethubSniServername;
                }
                return params;
            };
        }
        proto.__sockethubSniServername = servername;
    }
}

/**
 * Handles all actions related to communication via. the XMPP protocol.
 *
 * Uses `xmpp.js` as a base tool for interacting with XMPP.
 *
 * {@link https://github.com/xmppjs/xmpp.js}
 */
export default class XMPP implements PersistentPlatformInterface {
    public credentialsHash: string | undefined;
    readonly config: PersistentPlatformConfig = {
        connectTimeoutMs: 10000,
        allowPrivateAddresses: false,
        persist: true,
        requireCredentials: ["connect"],
    };
    readonly log: Logger;
    readonly sendToClient: PlatformSendToClient;
    /** @internal Set of bare JIDs for rooms this client has joined. */
    public __knownRooms: Set<string>;
    /** @internal Pending MUC joins keyed by bare room JID. */
    public __pendingJoins = new Map<string, (error?: Error) => void>();
    /**
     * @internal Bare JIDs of rooms this client has ever joined (lowercased),
     * kept across `leave` and across a reconnect (it is account-scoped, not
     * connection-scoped), so a private message in a group chat is still
     * recognised as such afterwards (XEP-0490 §4.1).
     */
    public __mucRooms: Set<string>;
    /** @internal In-flight MAM queries, keyed by their `mam_` id. */
    public __mamQueries: Map<string, XmppMamQuery>;
    /** @internal In-flight displayed publishes, keyed by their `displayed_publish_` id. */
    public __displayedPublishes: Map<string, XmppDisplayedPublish>;
    /** @internal In-flight carbons enable/disable requests, keyed by their `carbons_` id. */
    public __carbonsRequests: Map<string, XmppCarbonsRequest>;
    /** @internal In-flight account-self queries (`displayed_query_`/`server_info_`), by IQ id. */
    public __accountQueries: Map<string, XmppAccountQuery>;
    /** @internal In-flight room attendance and room-info queries, by IQ id. */
    public __roomQueries: Map<string, XmppRoomQuery>;
    /** @internal Bare JID of the authenticated account, used by IncomingHandlers. */
    public __bareJid: string | undefined;
    /**
     * @internal The server-bound full JID (including resource), captured from the
     * `online` event. Used to address the MAM timeout completion like the
     * `<fin>`/error ones (which use the response stanza's `to`).
     */
    public __boundJid: string | undefined;
    protected __clientConstructor: (
        options: XmppClientOptions,
    ) => XmppClientInstance;
    protected __xml: (
        name: string,
        attrs?: Record<string, string | undefined>,
        ...children: (XmppElement | undefined)[]
    ) => XmppElement;
    private readonly id: string;
    private __initialized: boolean;
    /** Whether an initial `online` has already been seen (so a later one is a reconnect). */
    private __hasConnected: boolean;
    /** Whether the client has enabled XEP-0280 Message Carbons (re-sent after reconnect). */
    private __carbonsEnabled: boolean;
    /** @internal Exposed for test access and IncomingHandlers. */
    public __client: XmppClientInstance | undefined;

    /**
     * Constructor called from the Sockethub `Platform` instance, passing in a
     * session object.
     * @param session - {@link XmppPlatformSession}
     */
    constructor(session: XmppPlatformSession) {
        this.id = session.id;
        this.log = session.log;
        this.sendToClient = session.sendToClient;
        this.credentialsHash = undefined;
        this.__initialized = false;
        this.__hasConnected = false;
        this.__carbonsEnabled = false;
        this.__knownRooms = new Set();
        this.__mucRooms = new Set();
        this.__mamQueries = new Map();
        this.__displayedPublishes = new Map();
        this.__carbonsRequests = new Map();
        this.__accountQueries = new Map();
        this.__roomQueries = new Map();
        this.createClient();
        this.createXml();
    }

    protected createClient(): void {
        this.__clientConstructor = client;
    }

    protected createXml(): void {
        this.__xml = xml;
    }

    /**
     * Mark the platform as disconnected and uninitialized
     * @param stopReconnection - If true, stop automatic reconnection
     */
    private __markDisconnected(stopReconnection = false): void {
        this.log.debug(`marking client as disconnected for ${this.id}`);

        if (stopReconnection && this.__client) {
            this.log.debug(`stopping automatic reconnection for ${this.id}`);
            // While it closes, xmpp.js writes the closing stream tag even when
            // the server has already closed the connection (after a stream
            // error such as `conflict`), and reports the failed write
            // (`write EPIPE`) as an error. Keep that from reaching the client.
            // The error being handled now still reaches every listener, since
            // emit() works on a copy of the listener list.
            this.__client.removeAllListeners("error");
            this.__client.on("error", (err: unknown) => {
                this.log.debug(
                    `ignoring error from a closed XMPP client for ${this.id}: ${String(err)}`,
                );
            });
            this.__client.stop();
        }

        this.__client = undefined;
        this.__initialized = false;
    }

    /**
     * Classify error to determine if reconnection should be attempted
     * @param err - The error from XMPP client
     * @returns 'RECOVERABLE' or 'NON_RECOVERABLE'
     */
    private __classifyError(
        err: Error & { condition?: string; code?: string },
    ): "RECOVERABLE" | "NON_RECOVERABLE" {
        const errorString = err.toString();

        const recoverableErrors = [
            "ECONNRESET",
            "ECONNREFUSED",
            "ETIMEDOUT",
            "ENOTFOUND",
            "EHOSTUNREACH",
            "ENETUNREACH",
            "XMPP_AUTHENTICATION_INTERRUPTED",
        ];

        if (
            recoverableErrors.some((pattern) => errorString.includes(pattern))
        ) {
            return "RECOVERABLE";
        }

        if (err.code && recoverableErrors.includes(err.code)) {
            return "RECOVERABLE";
        }

        return "NON_RECOVERABLE";
    }

    /**
     * Check if the XMPP client is properly connected and can send messages
     * @returns true if client is connected and operational
     */
    private __isClientConnected(): boolean {
        if (!this.__client) {
            return false;
        }

        try {
            return (
                this.__client.socket !== undefined &&
                this.__client.socket.writable !== false &&
                this.__client.status === "online"
            );
        } catch (err) {
            this.log.debug("Error checking client connection status:", {
                err,
            });
            return false;
        }
    }

    /**
     * @description
     * JSON schema defining the types this platform accepts.
     *
     * Deployments that accept a bearer-style token in the SASL PLAIN password
     * slot should still pass that token string as `password`. Dedicated token
     * SASL mechanisms such as ejabberd `X-OAUTH2`, Prosody `OAUTHBEARER`,
     * Prosody community `X-TOKEN`, and SASL2 FAST are not implemented by this
     * client. See the package README for canonical credentials and usage
     * payload examples.
     **/
    get schema(): PlatformSchemaStruct {
        return PlatformSchema;
    }

    /**
     * Returns whether the platform is ready to handle jobs.
     * For XMPP, this means we have successfully connected to the server.
     * During temporary network interruptions with automatic reconnection,
     * remains true to allow queued jobs to retry rather than fail.
     * @returns true if ready to handle jobs
     */
    isInitialized(): boolean {
        return this.__initialized;
    }

    /**
     * Connect to the XMPP server.
     *
     * @param job - activity streams object
     * @param credentials - credentials object
     * @param done - callback when job is done
     */
    connect(
        job: ActivityStream,
        credentials: XmppCredentialsObject,
        done: PlatformCallback,
    ): void {
        if (this.__isClientConnected()) {
            this.log.debug(
                `client connection already exists for ${job.actor.id}`,
            );
            this.__initialized = true;
            done();
            return;
        }
        this.log.debug(`connect() called for ${job.actor.id}`);

        let xmppCreds: ReturnType<typeof utils.buildXmppCredentials>;
        try {
            xmppCreds = utils.buildXmppCredentials(credentials);
        } catch (err) {
            done(toError(err));
            return;
        }
        this.__bareJid = `${xmppCreds.username}@${xmppCreds.domain}`;
        this.log.debug(
            `building XMPP credentials for ${job.actor.id}:`,
            JSON.stringify({
                service: xmppCreds.service,
                username: xmppCreds.username,
                resource: xmppCreds.resource,
                timeout: this.config.connectTimeoutMs,
            }),
        );

        this.log.debug(`creating XMPP client for ${job.actor.id}`);

        try {
            const { username, password, ...options } = xmppCreds;
            const xmppClient = this.__clientConstructor({
                ...options,
                timeout: this.config.connectTimeoutMs,
                credentials: async (authenticate, mechanisms) => {
                    // Check this client's transport even if a later connect replaces it.
                    const socket = xmppClient.socket;
                    if (
                        !(socket instanceof TLSSocket) &&
                        !(socket?.socket instanceof TLSSocket) &&
                        !socket?.url?.startsWith("wss:")
                    ) {
                        throw new Error(
                            "refusing to authenticate over an unencrypted XMPP stream",
                        );
                    }
                    // xmpp.js leaves the choice to this callback; `mechanisms`
                    // is in its priority order. These are an account's
                    // credentials, so never fall back to ANONYMOUS.
                    const mechanism = mechanisms.find(
                        (name) => name !== "ANONYMOUS",
                    );
                    if (!mechanism) {
                        throw new Error(
                            "XMPP server offers no supported SASL mechanism for password login",
                        );
                    }
                    const previousListeners = new Set(
                        xmppClient.listeners("nonza"),
                    );
                    const authentication = authenticate(
                        { username, password },
                        mechanism,
                    );
                    // xmpp.js leaves its SASL listener attached if the stream
                    // disconnects. It is added after an await, so look for it
                    // when detaching rather than now.
                    const detachSasl = () => {
                        for (const listener of xmppClient.listeners("nonza")) {
                            if (!previousListeners.has(listener)) {
                                xmppClient.removeListener("nonza", listener);
                            }
                        }
                    };
                    let onDisconnect: (() => void) | undefined;
                    try {
                        await Promise.race([
                            authentication,
                            new Promise<never>((_resolve, reject) => {
                                onDisconnect = () => {
                                    detachSasl();
                                    reject(
                                        Object.assign(
                                            new Error(
                                                "XMPP authentication interrupted by disconnect",
                                            ),
                                            {
                                                code: "XMPP_AUTHENTICATION_INTERRUPTED",
                                            },
                                        ),
                                    );
                                };
                                xmppClient.on("disconnect", onDisconnect);
                            }),
                        ]);
                    } finally {
                        if (onDisconnect) {
                            xmppClient.removeListener(
                                "disconnect",
                                onDisconnect,
                            );
                        }
                        detachSasl();
                    }
                },
            });
            this.__client = xmppClient;
            // Ignore the server's FAST (XEP-0484) offer, so it never issues a
            // login token: Sockethub keeps no credentials between sessions.
            xmppClient.sasl2?.use(
                "urn:xmpp:fast:0",
                () => {},
                () => {},
            );
            resolveWithoutHostMeta(this.__client);
            setTlsServername(this.__client, xmppCreds.domain);
            guardXmppConnections(
                this.__client,
                this.config.allowPrivateAddresses === true,
            );
            this.log.debug(
                `XMPP client created successfully for ${job.actor.id}`,
            );
        } catch (err) {
            const e = err as Error;
            this.log.debug(`XMPP client creation failed for ${job.actor.id}:`, {
                err,
            });
            done(`client creation failed: ${e.message}`);
            return;
        }

        this.__client.on("offline", () => {
            this.log.debug(`offline event received for ${job.actor.id}`);
            if (!this.__initialized) {
                this.log.debug(
                    `offline during initial connection for ${job.actor.id}`,
                );
                this.__markDisconnected();
            } else {
                this.log.debug(
                    `offline after successful connection for ${job.actor.id}, will auto-reconnect`,
                );
            }
        });

        this.__client.on("error", (err: unknown) => {
            const e = err as Error & { condition?: string; code?: string };

            if (
                e instanceof TypeError ||
                e instanceof ReferenceError ||
                e instanceof SyntaxError
            ) {
                this.log.error(
                    `FATAL: Internal code error in XMPP platform: ${e.toString()}`,
                );
                this.log.error(e.stack ?? "");
                this.cleanup(() => process.exit(1));
                return;
            }

            this.log.debug(
                `network error event for ${job.actor.id}:${e.toString()}`,
            );

            const errorType = this.__classifyError(e);

            if (errorType !== "RECOVERABLE") {
                this.__markDisconnected(true);
            }

            this.sendToClient({
                "@context": this.schema.contextUrl
                    ? buildCanonicalContext(this.schema.contextUrl)
                    : [],
                type: "connect",
                actor: { id: job.actor.id, type: "person" },
                error:
                    errorType === "RECOVERABLE"
                        ? `Connection lost: ${e.toString()}. Attempting automatic reconnection...`
                        : `Connection failed: ${e.toString()}. Manual reconnection required.`,
                object: {
                    type: "connect",
                    status:
                        errorType === "RECOVERABLE" ? "reconnecting" : "failed",
                    condition:
                        e.condition ||
                        (errorType === "RECOVERABLE" ? "network" : "protocol"),
                },
            });
        });

        this.__client.on("online", (address: unknown) => {
            this.log.debug(`online event received for ${job.actor.id}`);
            // Prefer the server-bound JID; the server may canonicalize it.
            if (address) {
                const bound = String(address);
                // The full JID (with resource) is what the server addresses IQ
                // responses to, so the MAM timeout completion can match them.
                this.__boundJid = bound;
                this.__bareJid = bound.split("/")[0];
            }
            // The initial connect is reported via the connect job callback; only
            // a reconnection (a later `online`) is announced here, so a client
            // can re-join its rooms and backfill what it missed.
            if (this.__hasConnected) {
                // `online` fires again only for a fresh session: a resumed
                // stream (XEP-0198) restores its status without it. The old
                // session's IQ replies can no longer arrive, so settle what was
                // waiting on them instead of leaving it to the timeouts.
                this.__abandonInflightIqs(true);
                if (this.__carbonsEnabled) {
                    this.__reEnableCarbons();
                }
                const boundJid = this.__bareJid ?? job.actor.id;
                this.sendToClient({
                    "@context": buildCanonicalContext(this.schema.contextUrl),
                    type: "connect",
                    actor: { id: boundJid, type: "person" },
                    target: { id: boundJid, type: "person" },
                    object: { type: "connect", status: "online" },
                });
            }
            this.__hasConnected = true;
        });

        this.log.debug(`starting XMPP client connection for ${job.actor.id}`);
        const startTime = Date.now();

        this.__client
            .start()
            .then(() => {
                const duration = Date.now() - startTime;
                this.log.debug(
                    `connection successful for ${job.actor.id} after ${duration}ms`,
                );
                this.__initialized = true;
                this.__registerHandlers();
                return done();
            })
            .catch((err: unknown) => {
                const e = err as Error & { code?: string };
                const duration = Date.now() - startTime;
                this.log.debug(
                    `connection failed for ${job.actor.id} after ${duration}ms:`,
                    {
                        error: e,
                        message: e?.message,
                        code: e?.code,
                        stack: e?.stack,
                    },
                );
                this.__client = undefined;
                return done(
                    `connection failed: ${e?.message || e}. (service: ${xmppCreds.service})`,
                );
            });
    }

    /**
     * Join a room, optionally defining a display name for that room.
     *
     * @param job - activity streams object
     * @param done - callback when job is done
     */
    async join(job: ActivityStream, done: PlatformCallback): Promise<void> {
        if (!this.__client) {
            done("not connected");
            return;
        }
        const roomJid = (job.target?.id ?? "").split("/")[0];
        // A room reflects its canonical bare JID, which may differ in case
        // from the address the client sent.
        const roomKey = bareJidKey(roomJid);
        this.log.debug(
            `sending join from ${job.actor.id} to ` +
                `${roomJid}/${job.actor.name}`,
        );
        // `object.history === false` suppresses the room's discussion history
        // (XEP-0045 §7.2.14: `maxchars=0`). The client asks for this only when
        // it has another history source (e.g. MAM plus its private cache).
        const joinObject = job.object as XmppJoinObject | undefined;
        const mucChildren: XmppElement[] =
            joinObject?.history === false
                ? [this.__xml("history", { maxchars: "0" })]
                : [];
        const presence = this.__xml(
            "presence",
            {
                from: job.actor.id,
                to: `${roomJid}/${job.actor.name || roomJid}`,
            },
            this.__xml(
                "x",
                { xmlns: "http://jabber.org/protocol/muc" },
                ...mucChildren,
            ),
        );

        if (this.__pendingJoins.has(roomKey)) {
            done(new Error("Join already pending"));
            return;
        }

        const client = this.__client;
        const error = await new Promise<Error | undefined>((resolve) => {
            const finish = (error?: Error) => {
                if (this.__pendingJoins.get(roomKey) !== finish) return;
                clearTimeout(timer);
                this.__pendingJoins.delete(roomKey);
                if (!error) {
                    this.__knownRooms.add(roomKey);
                    this.__mucRooms.add(roomKey);
                }
                resolve(error);
            };
            const timer = setTimeout(
                () => finish(new Error(`Join timed out for ${roomJid}`)),
                10000,
            );
            this.__pendingJoins.set(roomKey, finish);
            client.send(presence).catch((err: unknown) => finish(toError(err)));
        });
        if (error) done(error);
        else done();
    }

    /**
     * Leave a room
     *
     * @param job - activity streams object
     * @param done - callback when job is done
     */
    leave(job: ActivityStream, done: PlatformCallback): void {
        if (!this.__client) {
            done("not connected");
            return;
        }
        const roomJid = (job.target?.id ?? "").split("/")[0];
        this.log.debug(
            `sending leave from ${job.actor.id} to ` +
                `${roomJid}/${job.actor.name}`,
        );

        this.__client
            .send(
                this.__xml("presence", {
                    from: job.actor.id,
                    to: `${roomJid}/${job.actor.name || roomJid}`,
                    type: "unavailable",
                }),
            )
            .then(() => {
                this.__knownRooms.delete(bareJidKey(roomJid));
                done();
            })
            .catch((err: unknown) => done(toError(err)));
    }

    /**
     * Send a message to a room or private conversation.
     *
     * @param job - activity streams object
     * @param done - callback when job is done
     */
    send(job: ActivityStream, done: PlatformCallback): void {
        if (!this.__client) {
            done("not connected");
            return;
        }
        this.log.debug(`send() called for ${job.actor.id}`);
        const message = this.__xml(
            "message",
            {
                type: job.target?.type === "room" ? "groupchat" : "chat",
                to: job.target?.id,
                id: job.object?.id as string | undefined,
            },
            this.__xml("body", {}, job.object?.content as string | undefined),
            (job.object?.["xmpp:replace"] as { id: string } | undefined)
                ? this.__xml("replace", {
                      id: (job.object?.["xmpp:replace"] as { id: string }).id,
                      xmlns: "urn:xmpp:message-correct:0",
                  })
                : undefined,
        );
        this.__client
            .send(message)
            .then(() => done())
            .catch(done);
    }

    /**
     * @description
     * Indicate presence and status message.
     * Valid presence values are "away", "chat", "dnd", "xa", "offline", "online".
     *
     * @param job - activity streams object
     * @param done - callback when job is done
     */
    update(job: ActivityStream, done: PlatformCallback): void {
        if (!this.__client) {
            done("not connected");
            return;
        }
        this.log.debug(`update() called for ${job.actor.id}`);
        const props: Record<string, string | undefined> = {};
        const show: Record<string, string | undefined> = {};
        const status: Record<string, string | undefined> = {};
        if (job.object?.type === "presence") {
            if (job.object.presence === "offline") {
                props.type = "unavailable";
            } else if (job.object.presence !== "online") {
                show.show = job.object.presence as string;
            }
            if (job.object.content) {
                status.status = job.object.content as string;
            }
            this.log.debug(`setting presence: ${job.object.presence}`);
            this.__client
                .send(
                    this.__xml(
                        "presence",
                        props,
                        show as XmppElement,
                        status as XmppElement,
                        // Advertise our capabilities (XEP-0115) so the server
                        // pushes the displayed node's notifications (XEP-0490 §4.3).
                        this.__xml("c", {
                            xmlns: CAPS_NS,
                            hash: CAPS_HASH,
                            node: CAPS_NODE,
                            ver: CAPS_VER,
                        }),
                    ),
                )
                .then(() => done())
                .catch(done);
        } else if (job.object?.type === "displayed") {
            this.__publishDisplayed(job, done);
        } else if (job.object?.type === "carbons") {
            this.__updateCarbons(job, done);
        } else {
            done(`unknown update object type: ${job.object?.type}`);
        }
    }

    /**
     * Enable or disable XEP-0280 Message Carbons on the current stream.
     *
     * Sends `<iq type="set"><enable|disable xmlns="urn:xmpp:carbons:2"/></iq>`
     * and settles the job from the server's IQ result or error. When enabled,
     * the preference is remembered so an automatic reconnect re-enables it.
     */
    private __updateCarbons(job: ActivityStream, done: PlatformCallback): void {
        if (!this.__client) {
            done("not connected");
            return;
        }
        const obj = job.object as XmppCarbonsObject | undefined;
        if (typeof obj?.enabled !== "boolean") {
            done("carbons update requires a boolean enabled property");
            return;
        }
        const enabled = obj.enabled;
        this.__sendCarbonsIq(enabled, (err) => {
            if (!err) {
                this.__carbonsEnabled = enabled;
            }
            done(err);
        });
    }

    /**
     * Re-enable XEP-0280 Message Carbons after an automatic reconnect, since
     * servers drop the per-stream carbons setting when a session ends.
     */
    private __reEnableCarbons(): void {
        this.__sendCarbonsIq(
            true,
            (err) => {
                if (err) {
                    const accountJid = this.__bareJid ?? "";
                    this.log.warn(
                        `re-enabling carbons after reconnect failed for ${accountJid || "(unknown account)"}: ${err}`,
                    );
                    this.sendToClient({
                        "@context": buildCanonicalContext(
                            this.schema.contextUrl,
                        ),
                        type: "error",
                        actor: { id: accountJid, type: "person" },
                        target: { id: accountJid, type: "person" },
                        error: `failed to re-enable message carbons after reconnect: ${err}`,
                    });
                }
            },
            { reconnect: true },
        );
    }

    private __sendCarbonsIq(
        enabled: boolean,
        settle: PlatformCallback,
        options?: { reconnect?: boolean },
    ): void {
        if (!this.__client) {
            settle("not connected");
            return;
        }
        const action = enabled ? "enable" : "disable";
        const queryId = `${IQ_ID_CARBONS}${randomUUID()}`;
        const entry: XmppCarbonsRequest = {
            settle,
            reconnect: options?.reconnect,
            timer: setTimeout(() => {
                if (this.__carbonsRequests.get(queryId) !== entry) {
                    return;
                }
                this.__carbonsRequests.delete(queryId);
                this.log.warn(
                    `carbons ${action} ${queryId} timed out after ${CARBONS_REQUEST_TIMEOUT_MS}ms`,
                );
                settle(`carbons ${action} timed out`);
            }, CARBONS_REQUEST_TIMEOUT_MS),
        };
        this.__carbonsRequests.set(queryId, entry);
        this.log.debug(`sending carbons ${action} IQ ${queryId}`);

        this.__client
            .send(
                this.__xml(
                    "iq",
                    { id: queryId, type: "set" },
                    this.__xml(action, { xmlns: CARBONS_NS }),
                ),
            )
            .catch((err: unknown) => {
                if (this.__carbonsRequests.get(queryId) !== entry) {
                    return;
                }
                clearTimeout(entry.timer);
                this.__carbonsRequests.delete(queryId);
                this.log.warn(
                    `carbons ${action} ${queryId} failed: ${toError(err)}`,
                );
                settle(toError(err));
            });
    }

    /**
     * Publish the displayed state for a chat (XEP-0490) into the account's own
     * PEP node `urn:xmpp:mds:displayed:0`.
     *
     * Publishing MUST use publish-options with a whitelist access model
     * (XEP-0490 §7); the client confirms the server advertises
     * `pubsub#publish-options` (via `query`/`server-info`) and passes
     * `object.publishOptions`. Server-assist is deliberately not used: an
     * MDS-only client (no XEP-0333 marker) cannot send an otherwise-nonempty
     * message, which XEP-0490 §4.5.3 forbids.
     */
    private __publishDisplayed(
        job: ActivityStream,
        done: PlatformCallback,
    ): void {
        if (!this.__client) {
            done("not connected");
            return;
        }
        const object = job.object as XmppDisplayedPublishObject | undefined;
        const stanzaId = object?.stanzaId;
        const rawTarget = job.target?.id ?? "";
        const isRoom = job.target?.type === "room";
        // XEP-0490 §4.1: the item id is the chat's bare JID for an ordinary chat
        // or a room, but the participant's full JID for a private message in a
        // group chat. The client names the room via `object.room` when it is a
        // private message, so a caught-up marker keeps its full occupant JID
        // even before this client has (re-)joined the room; the rooms joined
        // earlier in the session (`__mucRooms`, kept across a reconnect) are the
        // fallback for clients that do not name it. A `room` target is the room
        // itself, never an occupant: an occupant-shaped id (`room@service/nick`)
        // is reduced to the room's bare JID so it cannot overwrite the marker of
        // a private message with that occupant.
        const chatJid = isRoom
            ? rawTarget.split("/")[0]
            : classifyDisplayedChat(
                  rawTarget,
                  undefined,
                  this.__bareJid,
                  this.__mucRooms,
                  object?.room,
              ).itemId;

        if (!chatJid) {
            done("displayed publish requires a target chat JID");
            return;
        }
        // A wrong room would file the marker under the wrong chat, possibly
        // overwriting another one, so refuse it rather than guess.
        if (
            object?.room &&
            object.room.split("/")[0].toLowerCase() !==
                rawTarget.split("/")[0].toLowerCase()
        ) {
            done("displayed publish object.room does not match the target");
            return;
        }
        if (typeof stanzaId !== "string" || stanzaId.length === 0) {
            done("displayed publish requires a non-empty object.stanzaId");
            return;
        }
        if (object?.publishOptions !== true) {
            done(
                "displayed publish requires object.publishOptions (the server must advertise " +
                    `${PUBSUB_PUBLISH_OPTIONS_FEATURE})`,
            );
            return;
        }

        // XEP-0490 §4.2 / XEP-0359: the room assigns the stanza-id for a group
        // chat, the account's own server for all other chats (including a
        // private message in a group chat, which is an ordinary `chat` stanza).
        const by = isRoom ? chatJid : (this.__bareJid ?? chatJid);

        const item = this.__xml(
            "item",
            { id: chatJid },
            this.__xml(
                "displayed",
                { xmlns: MDS_DISPLAYED_NS },
                this.__xml("stanza-id", {
                    xmlns: STANZA_ID_NS,
                    id: stanzaId,
                    by,
                }),
            ),
        );

        const publishOptions = this.__xml(
            "publish-options",
            {},
            this.__xml(
                "x",
                { xmlns: "jabber:x:data", type: "submit" },
                this.__xml(
                    "field",
                    { var: "FORM_TYPE", type: "hidden" },
                    this.__xml("value", {}, PUBSUB_PUBLISH_OPTIONS_FEATURE),
                ),
                this.__xml(
                    "field",
                    { var: "pubsub#persist_items" },
                    this.__xml("value", {}, "true"),
                ),
                this.__xml(
                    "field",
                    { var: "pubsub#max_items" },
                    this.__xml("value", {}, "max"),
                ),
                this.__xml(
                    "field",
                    { var: "pubsub#send_last_published_item" },
                    this.__xml("value", {}, "never"),
                ),
                this.__xml(
                    "field",
                    { var: "pubsub#access_model" },
                    this.__xml("value", {}, "whitelist"),
                ),
            ),
        );

        const queryId = `${IQ_ID_DISPLAYED_PUBLISH}${randomUUID()}`;
        const entry: XmppDisplayedPublish = {
            settle: done,
            timer: setTimeout(() => {
                // Only time out this publish; a stale timer must not remove a
                // newer entry (ids are unique, so this is just defensive).
                if (this.__displayedPublishes.get(queryId) !== entry) {
                    return;
                }
                this.__displayedPublishes.delete(queryId);
                this.log.warn(
                    `displayed publish ${queryId} for ${job.actor.id} to ${chatJid} timed out after ${DISPLAYED_PUBLISH_TIMEOUT_MS}ms`,
                );
                done("displayed publish timed out");
            }, DISPLAYED_PUBLISH_TIMEOUT_MS),
        };
        this.__displayedPublishes.set(queryId, entry);
        this.log.debug(
            `publishing displayed state for ${chatJid} from ${job.actor.id}`,
        );

        this.__client
            .send(
                this.__xml(
                    "iq",
                    { id: queryId, type: "set", from: job.actor.id },
                    this.__xml(
                        "pubsub",
                        { xmlns: PUBSUB_NS },
                        this.__xml("publish", { node: MDS_DISPLAYED_NS }, item),
                        publishOptions,
                    ),
                ),
            )
            // Resolution happens when the server's result/error arrives (see
            // IncomingHandlers#notifyDisplayedPublished), or the timer fires.
            // Only a send failure settles here.
            .catch((err: unknown) => {
                // A stale send failure (e.g. cleanup already settled the job)
                // must not settle it a second time.
                if (this.__displayedPublishes.get(queryId) !== entry) {
                    return;
                }
                clearTimeout(entry.timer);
                this.__displayedPublishes.delete(queryId);
                this.log.warn(
                    `displayed publish ${queryId} for ${job.actor.id} to ${chatJid} failed: ${toError(err)}`,
                );
                done(toError(err));
            });
    }

    /**
     * @description
     * Send friend request
     *
     * @param job - activity streams object
     * @param done - callback when job is done
     */
    "request-friend"(job: ActivityStream, done: PlatformCallback): void {
        if (!this.__client) {
            done("not connected");
            return;
        }
        this.log.debug(`request-friend() called for ${job.actor.id}`);
        this.__client
            .send(
                this.__xml("presence", {
                    type: "subscribe",
                    to: job.target?.id,
                }),
            )
            .then(() => done())
            .catch(done);
    }

    /**
     * @description
     * Send a remove friend request
     *
     * @param job - activity streams object
     * @param done - callback when job is done
     */
    "remove-friend"(job: ActivityStream, done: PlatformCallback): void {
        if (!this.__client) {
            done("not connected");
            return;
        }
        this.log.debug(`remove-friend() called for ${job.actor.id}`);
        this.__client
            .send(
                this.__xml("presence", {
                    type: "unsubscribe",
                    to: job.target?.id,
                }),
            )
            .then(() => done())
            .catch(done);
    }

    /**
     * @description
     * Confirm a friend request
     *
     * @param job - activity streams object
     * @param done - callback when job is done
     */
    "make-friend"(job: ActivityStream, done: PlatformCallback): void {
        if (!this.__client) {
            done("not connected");
            return;
        }
        this.log.debug(`make-friend() called for ${job.actor.id}`);
        this.__client
            .send(
                this.__xml("presence", {
                    type: "subscribed",
                    to: job.target?.id,
                }),
            )
            .then(() => done())
            .catch(done);
    }

    /**
     * Query the account roster, room attendance, room information, or chat history.
     *
     * @param job - activity streams object
     * @param done - callback when job is done
     */
    query(job: ActivityStream, done: PlatformCallback): void {
        if (!this.__client) {
            done("not connected");
            return;
        }
        const queryType = (job.object?.type as string) || "attendance";
        this.log.debug(
            `sending ${queryType} query from ${job.actor.id} for ${job.target?.id}`,
        );

        if (queryType === "roster") {
            this.__client
                .send(
                    this.__xml(
                        "iq",
                        { id: `${IQ_ID_ROSTER}${randomUUID()}`, type: "get" },
                        this.__xml("query", { xmlns: "jabber:iq:roster" }),
                    ),
                )
                .then(() => done())
                .catch(done);
        } else if (queryType === "mam") {
            // XEP-0313 MAM history query. See the platform README.
            // `iqId` is the internal `mam_` IQ id that correlates the
            // streamed results and the completion; it is distinct from the
            // client's own correlation token (`mam.queryId`).
            const iqId = `${IQ_ID_MAM}${randomUUID()}`;
            const mam = job.object as XmppMamQueryObject | undefined;

            // A user may only query their own archive or a MUC room's archive
            const isRoom = job.target?.type === "room";
            const roomJid = (job.target?.id ?? "").split("/")[0];

            // Reject a query with no usable archive/target: it would produce a
            // malformed IQ and a registry entry we could never validate (so the
            // query would hang and leak).
            if (isRoom && !roomJid) {
                done("MAM query target is missing a room JID");
                return;
            }
            if (!isRoom && !this.__bareJid) {
                done("MAM query has no archive to address");
                return;
            }

            // Rooms are addressed at the bare room JID (a resource would target
            // an occupant, not the archive); a 1:1 query goes to the account's
            // own bare JID (means "my archive").
            const to = isRoom ? roomJid : this.__bareJid;

            // The conversation the results belong to: the room itself for a MUC
            // (an explicit `with` there is an occupant/publisher filter), or the
            // peer selected by `with` for 1:1 (falling back to the target). Left
            // undefined when there is no peer, so results are attributed to the
            // archived sender instead of an empty id.
            const peer = (mam?.with ?? job.target?.id ?? "").split("/")[0];
            const target = isRoom
                ? { id: roomJid, type: "room" }
                : peer
                  ? { id: peer, type: "person" }
                  : undefined;
            // A MUC `with` matches the publisher (occupant JID), so pass it
            // through unchanged; a 1:1 `with` is the peer, normalized to bare.
            const withJid = isRoom ? mam?.with : peer;

            const fields: XmppElement[] = [
                this.__xml(
                    "field",
                    { var: "FORM_TYPE", type: "hidden" },
                    this.__xml("value", {}, "urn:xmpp:mam:2"),
                ),
            ];
            if (withJid) {
                fields.push(
                    this.__xml(
                        "field",
                        { var: "with" },
                        this.__xml("value", {}, withJid),
                    ),
                );
            }
            if (mam?.start) {
                fields.push(
                    this.__xml(
                        "field",
                        { var: "start" },
                        this.__xml("value", {}, mam.start),
                    ),
                );
            }
            if (mam?.end) {
                fields.push(
                    this.__xml(
                        "field",
                        { var: "end" },
                        this.__xml("value", {}, mam.end),
                    ),
                );
            }

            const form = this.__xml(
                "x",
                { xmlns: "jabber:x:data", type: "submit" },
                ...fields,
            );

            const rsmChildren: XmppElement[] = [];
            if (typeof mam?.max === "number") {
                rsmChildren.push(this.__xml("max", {}, String(mam.max)));
            }
            if (mam?.before === true) {
                // Empty <before/> = "from the most recent page" (XEP-0059 §2.5).
                rsmChildren.push(this.__xml("before"));
            } else if (typeof mam?.before === "string") {
                rsmChildren.push(this.__xml("before", {}, mam.before));
            }
            if (mam?.after) {
                rsmChildren.push(this.__xml("after", {}, mam.after));
            }
            const rsm =
                rsmChildren.length > 0
                    ? this.__xml(
                          "set",
                          { xmlns: "http://jabber.org/protocol/rsm" },
                          ...rsmChildren,
                      )
                    : undefined;

            const entry: XmppMamQuery = {
                target,
                // Compared case-insensitively against the stanza `from` and a
                // stanza-id's `by` (RFC 7622: bare JIDs are case-insensitive).
                archive: to.toLowerCase(),
                queryId: mam?.queryId,
                // The server-bound full JID (falling back to the account/actor
                // JID), so the timeout completion is addressed like the
                // `<fin>`/error completions, which use the response stanza's `to`.
                respondTo: this.__boundJid ?? this.__bareJid ?? job.actor.id,
            };
            const onTimeout = () => {
                // Only time out this query; a stale timer must not remove a
                // newer entry (ids are unique, so this is just defensive).
                if (this.__mamQueries.get(iqId) !== entry) {
                    return;
                }
                this.__mamQueries.delete(iqId);
                const object: ActivityObject = { type: "mam" };
                if (entry.queryId !== undefined) {
                    object.queryId = entry.queryId;
                }
                this.log.warn(
                    `MAM query ${iqId} timed out after ${MAM_QUERY_TIMEOUT_MS}ms for ${target?.id ?? entry.archive ?? "(unknown archive)"}`,
                );
                this.sendToClient(
                    mamCompletion(entry, object, {
                        error: "MAM query timed out",
                    }),
                );
            };
            // An idle timeout: `notifyMamMessage` re-arms it on every matching
            // result, so a slow page that keeps streaming is not cut off mid-way
            // (which would drop the real `<fin>` and its paging cursor).
            entry.timer = setTimeout(onTimeout, MAM_QUERY_TIMEOUT_MS);
            entry.resetTimer = () => {
                clearTimeout(entry.timer);
                entry.timer = setTimeout(onTimeout, MAM_QUERY_TIMEOUT_MS);
            };
            this.__mamQueries.set(iqId, entry);
            this.log.debug(
                `sending MAM query ${iqId} from ${job.actor.id} for ${target?.id}`,
            );

            this.__client
                .send(
                    this.__xml(
                        "iq",
                        { id: iqId, type: "set", from: job.actor.id, to },
                        this.__xml(
                            "query",
                            { xmlns: "urn:xmpp:mam:2", queryid: iqId },
                            form,
                            rsm,
                        ),
                    ),
                )
                .then(() => done())
                .catch((err: unknown) => {
                    clearTimeout(entry.timer);
                    this.__mamQueries.delete(iqId);
                    done(toError(err));
                });
        } else if (queryType === "server-info") {
            // disco#info on the account's own bare JID, normalized to the
            // capabilities the client needs (XEP-0490 §7).
            this.__sendAccountQuery(
                IQ_ID_SERVER_INFO,
                { type: "server-info" },
                job.actor.id,
                (id) =>
                    this.__xml(
                        "iq",
                        {
                            id,
                            type: "get",
                            from: job.actor.id,
                            to: this.__bareJid,
                        },
                        this.__xml("query", { xmlns: DISCO_INFO_NS }),
                    ),
                done,
            );
        } else if (queryType === "displayed") {
            // XEP-0490 §4.4 catch-up: fetch every item of the displayed node
            // (no `to` => the account's own PEP service).
            this.__sendAccountQuery(
                IQ_ID_DISPLAYED_QUERY,
                { type: "displayed" },
                job.actor.id,
                (id) =>
                    this.__xml(
                        "iq",
                        { id, type: "get", from: job.actor.id },
                        this.__xml(
                            "pubsub",
                            { xmlns: PUBSUB_NS },
                            this.__xml("items", { node: MDS_DISPLAYED_NS }),
                        ),
                    ),
                done,
            );
        } else {
            const kind = queryType === "room-info" ? "room-info" : "attendance";
            const room = job.target?.id?.split("/")[0];
            if (!room) {
                done(`${kind} query target is missing a room JID`);
                return;
            }
            const prefix =
                kind === "room-info" ? IQ_ID_ROOM_INFO : IQ_ID_ATTENDANCE;
            const xmlns =
                kind === "room-info"
                    ? DISCO_INFO_NS
                    : "http://jabber.org/protocol/disco#items";
            const id = `${prefix}${randomUUID()}`;
            const iq = this.__xml(
                "iq",
                { id, type: "get", from: job.actor.id, to: room },
                this.__xml("query", { xmlns }),
            );
            const timer = setTimeout(() => {
                this.__roomQueries.delete(id);
                this.log.warn(`${kind} query ${id} for ${room} timed out`);
            }, ROOM_QUERY_TIMEOUT_MS);
            this.__roomQueries.set(id, {
                kind,
                room: room.toLowerCase(),
                timer,
            });
            this.__client
                .send(iq)
                .then(() => done())
                .catch((err: unknown) => {
                    clearTimeout(timer);
                    this.__roomQueries.delete(id);
                    done(toError(err));
                });
        }
    }

    /**
     * Build the disco#info payload advertising our XEP-0115 capabilities
     * (including `urn:xmpp:mds:displayed:0+notify`, XEP-0490 §4.3). XEP-0030
     * §3.1: the response MUST mirror the request's `node`, so it is only included
     * when the request had one.
     * @internal
     */
    public __discoInfoPayload(requestNode?: string): XmppElement {
        const attrs: Record<string, string> = { xmlns: DISCO_INFO_NS };
        if (requestNode !== undefined) {
            attrs.node = requestNode;
        }
        return this.__xml(
            "query",
            attrs,
            this.__xml("identity", {
                category: CAPS_IDENTITY.category,
                type: CAPS_IDENTITY.type,
                name: CAPS_IDENTITY.name,
            }),
            ...CAPS_FEATURES.map((feature) =>
                this.__xml("feature", { var: feature }),
            ),
        );
    }

    /**
     * Answer disco#info requests through xmpp.js's IQ middleware, so exactly one
     * reply is sent: a raw stanza-listener reply would be duplicated by the
     * middleware's `service-unavailable` for the same (unclaimed) request. Per
     * XEP-0030 §3.1 only a request with no `node` or our caps node is answered;
     * any other node gets `item-not-found`.
     * @internal
     */
    public __registerDiscoInfo(): void {
        this.__client?.iqCallee?.get(DISCO_INFO_NS, "query", (ctx) => {
            const node = ctx.element?.attrs?.node;
            if (
                node !== undefined &&
                node !== CAPS_NODE &&
                node !== `${CAPS_NODE}#${CAPS_VER}`
            ) {
                return this.__xml(
                    "error",
                    { type: "cancel" },
                    this.__xml("item-not-found", {
                        xmlns: "urn:ietf:params:xml:ns:xmpp-stanzas",
                    }),
                );
            }
            return this.__discoInfoPayload(node);
        });
    }

    /**
     * Send an account-self query (`server-info`, `displayed`): give it an id
     * starting with `prefix`, track it with {@link __registerAccountQuery}, and
     * send the IQ `buildIq` makes for that id. Success is answered by the
     * server's reply (or the query's timeout), so only a send failure settles
     * here: it drops the query and cancels its timeout, then fails the job.
     * @internal
     */
    private __sendAccountQuery(
        prefix: string,
        object: ActivityObject,
        actorId: string,
        buildIq: (queryId: string) => XmppElement,
        done: PlatformCallback,
    ): void {
        const client = this.__client;
        if (!client) {
            done("not connected");
            return;
        }
        const queryId = `${prefix}${randomUUID()}`;
        const entry = this.__registerAccountQuery(queryId, object);
        client
            .send(buildIq(queryId))
            .then(() => done())
            .catch((err: unknown) => {
                clearTimeout(entry.timer);
                this.__accountQueries.delete(queryId);
                this.log.warn(
                    `sending ${object.type} query ${queryId} for ${actorId} failed: ${toError(err)}`,
                );
                done(toError(err));
            });
    }

    /**
     * Settle every in-flight displayed publish, account or room query whose
     * reply can no longer arrive (a new session, or the platform shutting down),
     * cancelling their timeouts. Publishes fail with `disconnected`. Account
     * queries get an error completion only when `notifyClient` is set: after a
     * reconnect the client is still listening, during cleanup it is not.
     * @internal
     */
    private __abandonInflightIqs(notifyClient: boolean): void {
        for (const pending of this.__displayedPublishes.values()) {
            clearTimeout(pending.timer);
            pending.settle("disconnected");
        }
        this.__displayedPublishes.clear();
        for (const pending of this.__carbonsRequests.values()) {
            clearTimeout(pending.timer);
            if (!pending.reconnect || notifyClient) {
                pending.settle("disconnected");
            }
        }
        this.__carbonsRequests.clear();
        for (const [queryId, query] of this.__accountQueries) {
            clearTimeout(query.timer);
            if (notifyClient) {
                this.log.warn(
                    `${query.object.type} query ${queryId} for ${this.__bareJid ?? "(unknown account)"} abandoned: the session was replaced`,
                );
                this.sendToClient(
                    accountCompletion(
                        this.__bareJid ?? "",
                        query.object,
                        `${query.object.type} query interrupted by a reconnect`,
                    ),
                );
            }
        }
        this.__accountQueries.clear();
        for (const query of this.__roomQueries.values()) {
            clearTimeout(query.timer);
        }
        this.__roomQueries.clear();
    }

    /**
     * Track an account-self query and arm its timeout: if the server never
     * answers, the entry is dropped and an error completion is emitted, so the
     * client is not left waiting (mirrors the MAM timeout).
     * @internal
     */
    private __registerAccountQuery(
        queryId: string,
        object: ActivityObject,
    ): XmppAccountQuery {
        const entry: XmppAccountQuery = {
            object,
            timer: setTimeout(() => {
                if (this.__accountQueries.get(queryId) !== entry) {
                    return;
                }
                this.__accountQueries.delete(queryId);
                this.log.warn(
                    `${object.type} query ${queryId} for ${this.__bareJid ?? "(unknown account)"} timed out after ${ACCOUNT_QUERY_TIMEOUT_MS}ms`,
                );
                this.sendToClient(
                    accountCompletion(
                        this.__bareJid ?? "",
                        object,
                        `${object.type} query timed out`,
                    ),
                );
            }, ACCOUNT_QUERY_TIMEOUT_MS),
        };
        this.__accountQueries.set(queryId, entry);
        return entry;
    }

    /**
     * Disconnect XMPP client
     * @param _job - activity streams object
     * @param done - callback when done
     */
    disconnect(_job: ActivityStream, done: PlatformCallback): void {
        this.log.debug("disconnecting");
        this.cleanup(done);
    }

    /**
     * Called when it's time to close any connections or clean data before being wiped
     * forcefully.
     * @param done - callback when complete
     */
    cleanup(done: PlatformCallback): void {
        this.log.debug("cleanup");
        this.__initialized = false;
        this.__hasConnected = false;
        this.__carbonsEnabled = false;
        // Clear the account identity so a stale bound resource can't outlive the
        // session if a query were ever sent before the next `online`.
        this.__bareJid = undefined;
        this.__boundJid = undefined;
        for (const finish of this.__pendingJoins.values()) {
            finish(new Error("Disconnected"));
        }
        // Only the current membership is connection-scoped. `__mucRooms` holds
        // the rooms ever joined and is kept: the platform instance is keyed on
        // the account, and a private message in a group chat must still be
        // recognised after a reconnect, before the client has re-joined it.
        this.__knownRooms.clear();
        for (const query of this.__mamQueries.values()) {
            clearTimeout(query.timer);
        }
        this.__mamQueries.clear();
        // The session is ending: fail pending publishes so their jobs don't
        // hang, and drop account queries without a completion.
        this.__abandonInflightIqs(false);
        if (this.__client) {
            if (typeof this.__client.stop === "function") {
                this.__client.stop();
            }
            this.__client.removeAllListeners();
        }
        this.__client = undefined;
        done();
    }

    private __registerHandlers(): void {
        const ih = new IncomingHandlers(this);
        this.__client?.on("close", ih.close.bind(ih));
        this.__client?.on("error", ih.error.bind(ih));
        this.__client?.on("online", ih.online.bind(ih));
        this.__client?.on("stanza", ih.stanza.bind(ih));
        this.__registerDiscoInfo();
    }
}
