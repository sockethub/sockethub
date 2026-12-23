import net, { isIP } from "node:net";
import tls from "node:tls";

import type { Logger, PersistentPlatformConfig } from "@sockethub/schemas";
import { createGuardedLookup, isBlockedAddress } from "@sockethub/util/net";
import IrcSocket, { type IrcSocketInstance } from "irc-socket-sasl";
import { ircLineBreakError } from "./irc-line.js";
import type { PlatformIrcCredentialsObject } from "./types.js";

// irc-socket-sasl >=4.1.2 already flattens connectOptions into a plain
// object before handing them to the transport (silverbucket/irc-socket-sasl#24),
// so this is now a defensive backstop rather than the primary fix: earlier
// versions built the options via `Object.create(connectOptions)`, which put
// our `rejectUnauthorized` setting on the prototype rather than as an own
// property, and Node's `tls.connect` only honors it as an own property.
// Keeping this here means we don't depend on the installed dependency
// version (or a future regression/fork) to get this right.
export function flattenConnectOptions(
    options: Record<string, unknown>,
): Record<string, unknown> {
    const flattened: Record<string, unknown> = Object.create(null);
    for (const key in options) {
        if (
            key === "__proto__" ||
            key === "constructor" ||
            key === "prototype"
        ) {
            continue;
        }
        flattened[key] = options[key];
    }
    return flattened;
}

const tlsTransport = {
    connect(options: Record<string, unknown>, ...rest: Array<unknown>) {
        return (tls.connect as unknown as (...args: Array<unknown>) => unknown)(
            flattenConnectOptions(options),
            ...rest,
        );
    },
};

export type GetClientCallback = (
    err: string | null,
    client?: IrcSocketInstance,
) => void;

/**
 * Nick to register on a new IRC connection.
 *
 * `object.nick` is the account nick submitted with the credentials. A rename
 * rewrites `actor.id` (`nick@server`) and leaves `object.nick` in place so
 * the credential fingerprint still finds the live worker. Those two agree
 * on a first connect. After a rename they do not, and a fresh worker (a
 * restart, or a platform process that exited) must register the actor nick:
 * registering `object.nick` leaves `handledActors` pointing at a nickname
 * this socket does not own. The next nick-change echo never matches, so
 * that command and every command queued behind it wait forever, and a nick
 * change by whoever now holds the actor nick is adopted as this session's.
 */
function ircRegistrationNick(
    credentials: PlatformIrcCredentialsObject,
): string {
    const server = credentials.object.server;
    const actorId = credentials.actor?.id;
    if (
        typeof server === "string" &&
        server.length > 0 &&
        typeof actorId === "string"
    ) {
        const suffix = `@${server}`;
        if (actorId.endsWith(suffix) && actorId.length > suffix.length) {
            return actorId.slice(0, -suffix.length);
        }
    }
    return credentials.object.nick;
}

interface IrcSocketConnectResponse {
    isFail(): boolean;
    fail(): string;
    ok(): boolean;
    end(): void;
}

interface IrcSocketOptions {
    username: string;
    nicknames: string[];
    server: string;
    realname: string;
    port: number;
    debug: typeof console.log;
    saslMechanism?: "PLAIN" | "OAUTHBEARER";
    saslPassword?: string;
    capabilities?: { requires: string[] };
    connectOptions?: {
        rejectUnauthorized?: boolean;
        lookup?: ReturnType<typeof createGuardedLookup>;
    };
}

interface IrcSocketSettings {
    options: IrcSocketOptions;
    secure: boolean;
    sasl: boolean;
    saslMechanism: "PLAIN" | "OAUTHBEARER";
}

/** Translate credentials into irc-socket-sasl options. */
function ircSocketSettings(
    credentials: PlatformIrcCredentialsObject,
    nick: string,
    allowPrivate: boolean,
): IrcSocketSettings {
    const secure =
        typeof credentials.object.secure === "boolean"
            ? credentials.object.secure
            : true;
    const saslSecret = credentials.object.token || credentials.object.password;
    // saslMechanism must be set explicitly when using token. The schema
    // enforces this via allOf/anyOf constraints (PLAIN requires
    // password or token, OAUTHBEARER requires token). The runtime
    // fallback only applies to the password-only path where
    // saslMechanism was omitted.
    const saslMechanism: "PLAIN" | "OAUTHBEARER" =
        credentials.object.saslMechanism || "PLAIN";
    const sasl =
        typeof credentials.object.sasl === "boolean"
            ? credentials.object.sasl
            : !!saslSecret;

    const options: IrcSocketOptions = {
        // SASL account stays the credential nick. Only the registered
        // nickname follows the actor, so a renamed session still
        // authenticates as the account that owns the password.
        username: credentials.object.username || credentials.object.nick,
        nicknames: [nick],
        server: credentials.object.server || "irc.libera.chat",
        realname: credentials.actor.name || credentials.object.nick,
        port: credentials.object.port
            ? typeof credentials.object.port === "string"
                ? Number.parseInt(credentials.object.port, 10)
                : credentials.object.port
            : secure
              ? 6697
              : 6667,
        debug: console.log,
    };
    options.connectOptions = {
        lookup: createGuardedLookup(allowPrivate),
    };
    if (secure) {
        // Validate the server's TLS certificate by default. Only disable
        // validation when the caller explicitly opts in via
        // `allowInvalidCert` (e.g. for self-signed IRC networks). See #1056.
        options.connectOptions.rejectUnauthorized =
            !credentials.object.allowInvalidCert;
    }
    if (sasl) {
        options.saslMechanism = saslMechanism;
        options.saslPassword = saslSecret;
        options.capabilities = { requires: ["sasl"] };
    }
    return { options, secure, sasl, saslMechanism };
}

export interface IrcSessionOptions {
    log: Logger;
    /** Read on each connect; Sockethub replaces the platform config. */
    config: () => PersistentPlatformConfig;
    /** A new client is connected and should start receiving IRC lines. */
    onConnected: (client: IrcSocketInstance, server: string) => void;
    /**
     * The live socket dropped after registration. Channel membership and
     * commands waiting on that socket are no longer valid.
     */
    onDisconnected?: () => void;
}

/**
 * The connection to one IRC server: opening the socket (TLS, SASL, address
 * guards), sharing it with every action, the nick it holds, and closing it.
 */
export class IrcSession {
    client?: IrcSocketInstance;
    credentials?: PlatformIrcCredentialsObject;
    /**
     * Actor ids for the nick this socket holds. Incoming traffic from them
     * is this connection's own and can acknowledge a pending command.
     */
    readonly handledActors = new Set<string>();
    initialized = false;
    clientConnecting = false;
    private forceDisconnect = false;
    private readonly log: Logger;
    private readonly options: IrcSessionOptions;

    constructor(options: IrcSessionOptions) {
        this.log = options.log;
        this.options = options;
    }

    /**
     * A socket holds exactly one nick. Replace whatever handledActors held
     * rather than deleting the actor a job was addressed as: after a rename
     * the store rejected, the client still addresses jobs as the old actor,
     * so deleting by job actor leaves the nick the socket released behind
     * and whoever takes it next is treated as this connection.
     */
    setSocketNick(actorId: string): void {
        this.handledActors.clear();
        this.handledActors.add(actorId);
    }

    /**
     * Return the connected client. Without one, wait for a connect already
     * in progress, or open a new connection when `credentials` are given.
     */
    getClient(
        key: string,
        credentials: PlatformIrcCredentialsObject | false,
        cb: GetClientCallback,
    ) {
        this.log.debug(
            `getClient called, connecting: ${this.clientConnecting}`,
        );
        if (this.client) {
            // A live socket already knows its nicks; connect and nick changes
            // maintain handledActors. After a rename the server applied but
            // the store rejected, the client still addresses commands as the
            // released nick. Adding it again would make whoever takes that
            // nick next look like this session.
            return cb(null, this.client);
        }

        if (this.clientConnecting) {
            // client is in the process of connecting, wait
            setTimeout(() => {
                if (this.client) {
                    this.log.debug(
                        `resolving delayed getClient call for ${key}`,
                    );
                    return cb(null, this.client);
                }
                return cb("failed to get irc client, please try again.");
            }, this.options.config().connectTimeoutMs);
            return;
        }

        if (!credentials) {
            return cb(
                "no client found, and no credentials specified. you must connect first",
            );
        }

        this.ircConnect(credentials, (err, client) => {
            if (err) {
                this.initialized = false;
                return cb(err);
            }
            this.handledActors.add(key);
            this.client = client;
            this.credentials = credentials;
            this.options.onConnected(client, credentials.object.server);
            this.initialized = true;
            return cb(null, client);
        });
    }

    /** Open a socket and register with the server. */
    ircConnect(
        credentials: PlatformIrcCredentialsObject,
        cb: GetClientCallback,
    ) {
        const nick = ircRegistrationNick(credentials);
        const lineBreakError = ircLineBreakError([
            nick,
            credentials.object.nick,
            credentials.object.username,
            credentials.actor.name,
        ]);
        if (lineBreakError) return cb(lineBreakError);

        // Clients pick the server, so refuse internal hosts (SSRF / port probing).
        // IP literals skip DNS lookup, so check them here; names go through the guarded lookup.
        const allowPrivate =
            this.options.config().allowPrivateAddresses === true;
        const host = (credentials.object.server || "").replace(/^\[|\]$/g, "");
        if (!allowPrivate && isIP(host) !== 0 && isBlockedAddress(host))
            return cb(`blocked non-public address ${host}`);

        this.clientConnecting = true;
        const { options, secure, sasl, saslMechanism } = ircSocketSettings(
            credentials,
            nick,
            allowPrivate,
        );

        this.log.debug(
            `attempting to connect to ${options.server}:${options.port} transport: ${
                secure ? "secure" : "clear"
            } sasl: ${sasl}${sasl ? ` (${saslMechanism})` : ""}`,
        );

        const client = new IrcSocket(options, secure ? tlsTransport : net);
        // Connect, close, error, timeout and a failed registration can all
        // settle the same attempt. Only the first one may call back, and a
        // later close of this socket must not tear down a replacement.
        let settled = false;

        const dropSocket = () => {
            this.clientConnecting = false;
            if (this.client === client) {
                this.client = undefined;
                this.initialized = false;
                this.handledActors.clear();
            }
            if (typeof client.end === "function") {
                client.end();
            }
        };

        const failAttempt = (err: string) => {
            if (settled) {
                return;
            }
            settled = true;
            dropSocket();
            cb(err);
        };

        const onSocketGone = (err: string) => {
            if (!settled) {
                failAttempt(err);
                return;
            }
            // Registration already finished. An unexpected drop must release
            // the dead socket so the next connect opens a new one. Latching
            // forceDisconnect here used to make every later connect abort,
            // and leaving this.client set made connect report success on the
            // closed socket.
            if (this.forceDisconnect) {
                return;
            }
            if (this.client === client) {
                this.log.debug(
                    "irc socket closed after connect; releasing client",
                );
                dropSocket();
                this.options.onDisconnected?.();
            }
        };

        client.once("error", (err: string) => {
            this.log.debug(`irc client 'error' occurred.`, { err });
            onSocketGone("error connecting to server.");
        });

        client.once("close", () => {
            this.log.debug(`irc client 'close' event fired.`);
            onSocketGone("connection to server closed.");
        });

        client.once("timeout", () => {
            this.log.debug("timeout occurred, force-disconnect");
            onSocketGone("connection timeout to server.");
        });

        client.connect().then((res: IrcSocketConnectResponse) => {
            if (settled) {
                return;
            }
            if (res.isFail()) {
                failAttempt(`unable to connect to server: ${res.fail()}`);
                return;
            }
            const capabilities = res.ok();
            this.clientConnecting = false;
            if (this.forceDisconnect) {
                settled = true;
                dropSocket();
                return cb("force disconnect active, aborting connect.");
            }

            settled = true;
            this.log.debug(`connected to ${options.server} capabilities: `, {
                capabilities,
            });
            return cb(null, client);
        });
    }

    /** Close the socket. Later connects on this session are refused. */
    end(): void {
        this.initialized = false;
        this.forceDisconnect = true;
        if (typeof this.client === "object") {
            if (typeof this.client.end === "function") {
                this.client.end();
            }
        }
        this.client = undefined;
    }
}
