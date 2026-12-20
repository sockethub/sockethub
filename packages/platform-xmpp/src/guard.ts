import { isIP } from "node:net";
import { createGuardedLookup, isBlockedAddress } from "@sockethub/util/net";
import type { XmppClientInstance } from "@xmpp/client";
import { resolve as resolveDns } from "@xmpp/resolve/lib/dns.js";

type ResolvingClient = XmppClientInstance & {
    connect(service: string): Promise<void>;
    disconnect(): Promise<unknown>;
    _findTransport(uri: string): XmppTransportClass | undefined;
    _status(status: string, ...args: unknown[]): void;
    _attachSocket(socket: XmppTransportSocket): void;
    Transport?: XmppTransportClass;
    Socket?: unknown;
    Parser?: unknown;
};

type XmppTransportSocket = {
    connect(params: unknown): void;
    end(): void;
    once(event: string, listener: (...args: unknown[]) => void): unknown;
    removeListener(
        event: string,
        listener: (...args: unknown[]) => void,
    ): unknown;
    emit(event: string): boolean;
};

type XmppTransportClass = {
    prototype: {
        socketParameters(service: string): unknown;
        Socket: new () => XmppTransportSocket;
        Parser: unknown;
    };
};

/**
 * Resolve a bare XMPP host through DNS only, without `@xmpp/resolve`'s HTTP
 * host-meta discovery. For a bare host that discovery makes an unguarded
 * `fetch` to `https://<host>/.well-known/host-meta`, and its links can switch
 * the client onto the WebSocket transport.
 *
 * `@xmpp/resolve` is ESM, so its `http` module cannot be patched; this
 * replaces the `connect` that its plugin installs instead. A service that is
 * already a URI goes to that `connect` unchanged, and a bare host gets the
 * same SRV and A/AAAA candidates and failover as `@xmpp/resolve`, minus the
 * host-meta ones. It relies on xmpp.js internals (`_findTransport`,
 * `_status`, `_attachSocket`, and `lib/dns.js`), so recheck it on every
 * `@xmpp/*` bump; `dist.test.ts` checks the built bundle.
 */
export function resolveWithoutHostMeta(
    client: XmppClientInstance,
    resolve: typeof resolveDns = resolveDns,
): void {
    const entity = client as ResolvingClient;
    const connectUri = entity.connect;
    entity.connect = async function (service: string) {
        if (!service || /:\/\//.test(service)) {
            return connectUri.call(this, service);
        }
        const records = await resolve(service, {
            srv: [
                { service: "xmpps-client", protocol: "tcp" },
                { service: "xmpp-client", protocol: "tcp" },
            ],
        });
        const uris = [...new Set(records.map((record) => record.uri))].filter(
            (uri) => entity._findTransport(uri),
        );
        if (uris.length === 0) {
            throw new Error("No compatible transport found.");
        }
        try {
            await connectFirst(entity, uris);
        } catch (err) {
            // A stopped client is already offline. Marking it disconnected
            // again would arm the reconnect timer for it.
            if (err instanceof StoppedWhileConnecting) {
                throw err;
            }
            await entity.disconnect();
            entity._status("disconnect");
            throw err;
        }
    };
}

class StoppedWhileConnecting extends Error {
    constructor() {
        super("XMPP client was stopped while connecting");
    }
}

/**
 * Connect to the first candidate that accepts, as `@xmpp/resolve` does, but
 * give up if the client stops while a candidate is still dialing. Otherwise a
 * late socket would attach to the stopped client, which would then open a
 * stream and sign in with nobody holding it.
 */
async function connectFirst(
    entity: ResolvingClient,
    uris: string[],
): Promise<void> {
    for (const [index, uri] of uris.entries()) {
        if (index > 0 && entity.status !== "connecting") {
            throw new StoppedWhileConnecting();
        }
        const Transport = entity._findTransport(uri);
        if (!Transport) {
            continue;
        }
        entity._status("connecting", uri);
        const socket = new Transport.prototype.Socket();
        try {
            socket.connect(Transport.prototype.socketParameters(uri));
            await new Promise<void>((resolve, reject) => {
                const onConnect = () => {
                    socket.removeListener("error", onError);
                    resolve();
                };
                const onError = (err: unknown) => {
                    socket.removeListener("connect", onConnect);
                    reject(err);
                };
                socket.once("connect", onConnect);
                socket.once("error", onError);
            });
        } catch {
            continue;
        }
        if (entity.status !== "connecting") {
            socket.end();
            throw new StoppedWhileConnecting();
        }
        entity._attachSocket(socket);
        socket.emit("connect");
        entity.Transport = Transport;
        entity.Socket = Transport.prototype.Socket;
        entity.Parser = Transport.prototype.Parser;
        return;
    }
    throw new Error("Couldn't connect");
}

type SocketParams = { host?: unknown; lookup?: unknown };

interface GuardedTransportPrototype {
    socketParameters(service: string): unknown;
    __sockethubGuardOriginal?: (service: string) => unknown;
    __sockethubAllowPrivateAddresses?: boolean;
}

/**
 * Refuse XMPP connections to loopback, private, link-local, and cloud
 * metadata addresses, matching the outbound guard used by the HTTP platforms.
 *
 * Every socket gets the shared guarded DNS lookup, which checks the address
 * actually connected to. IP-literal hosts skip DNS, so they are checked
 * directly; `@xmpp/resolve` turns SRV and A records into IP literals, so
 * discovered candidates are checked here too. Transports that do not use a
 * host/port socket (WebSocket) are refused outright. xmpp.js treats a
 * refusal as "no transport" and skips that candidate.
 *
 * The wrapper lives on the shared module-level prototypes, like
 * {@link setTlsServername}, and its setting is refreshed on every call.
 */
export function guardXmppConnections(
    client: XmppClientInstance,
    allowPrivateAddresses: boolean,
): void {
    for (const transport of client.transports ?? []) {
        const proto = transport.prototype as GuardedTransportPrototype;
        if (!proto.__sockethubGuardOriginal) {
            const original = proto.socketParameters;
            proto.__sockethubGuardOriginal = original;
            proto.socketParameters = function (service: string) {
                const params = original.call(this, service);
                if (params === undefined) {
                    return params;
                }
                const allow = proto.__sockethubAllowPrivateAddresses === true;
                if (
                    !params ||
                    typeof params !== "object" ||
                    typeof (params as SocketParams).host !== "string"
                ) {
                    throw new Error(
                        `unsupported XMPP transport for ${service}`,
                    );
                }
                const socketParams = params as SocketParams & { host: string };
                // net.connect wants IPv6 literals without brackets.
                const host = socketParams.host.replace(/^\[|\]$/g, "");
                socketParams.host = host;
                if (isIP(host) !== 0) {
                    if (!allow && isBlockedAddress(host)) {
                        throw new Error(`blocked non-public address ${host}`);
                    }
                } else {
                    socketParams.lookup = createGuardedLookup(allow);
                }
                return socketParams;
            };
        }
        proto.__sockethubAllowPrivateAddresses = allowPrivateAddresses;
    }
}
