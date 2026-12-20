import { afterEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { createServer } from "node:net";
import { client as xmppClient, type XmppClientInstance } from "@xmpp/client";

import { guardXmppConnections, resolveWithoutHostMeta } from "./guard.js";

describe("resolveWithoutHostMeta", () => {
    const realFetch = globalThis.fetch;
    afterEach(() => {
        globalThis.fetch = realFetch;
    });

    type Entity = XmppClientInstance & {
        connect(service: string): Promise<unknown>;
        reconnect: { stop(): void };
    };

    const freePort = async () => {
        const server = createServer();
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as { port: number };
        await new Promise((resolve) => server.close(resolve));
        return port;
    };

    const run = async (connectTo: (port: number, refused: number) => string) => {
        const fetches: string[] = [];
        globalThis.fetch = (async (input: string | URL | Request) => {
            fetches.push(String(input instanceof Request ? input.url : input));
            return new Response("<XRD/>");
        }) as typeof fetch;
        let connections = 0;
        const server = createServer((socket) => {
            connections++;
            socket.on("error", () => {});
            socket.destroy();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const { port } = server.address() as { port: number };
        const refused = await freePort();
        const lookups: unknown[][] = [];
        // Controlled DNS: a refused candidate first, then the listener.
        const resolve = async (...args: unknown[]) => {
            lookups.push(args);
            return [
                { uri: `xmpp://127.0.0.1:${refused}` },
                { uri: `xmpp://127.0.0.1:${port}` },
                { uri: `xmpp://127.0.0.1:${port}` },
            ];
        };
        const xmpp = xmppClient({
            service: "example.org",
            domain: "example.org",
            username: "u",
            password: "p",
            timeout: 2000,
        }) as Entity;
        xmpp.reconnect.stop();
        xmpp.on("error", () => {});
        resolveWithoutHostMeta(xmpp, resolve as never);
        guardXmppConnections(xmpp, true);
        try {
            await xmpp.connect(connectTo(port, refused));
        } finally {
            await xmpp.stop().catch(() => {});
            await new Promise((resolve) => server.close(resolve));
        }
        return { fetches, lookups, connections };
    };

    it("resolves a bare host through DNS without fetching host-meta", async () => {
        const result = await run(() => "example.org");
        expect(result.fetches).toEqual([]);
        expect(result.lookups).toEqual([
            [
                "example.org",
                {
                    srv: [
                        { service: "xmpps-client", protocol: "tcp" },
                        { service: "xmpp-client", protocol: "tcp" },
                    ],
                },
            ],
        ]);
        // The refused candidate is first, so connecting proves the failover.
        expect(result.connections).toBe(1);
    });

    describe("when the client is stopped mid-connect", () => {
        class FakeSocket extends EventEmitter {
            destroyed = false;
            connect() {
                fakeSockets.push(this);
            }
            end() {}
            destroy() {
                this.destroyed = true;
                // A net.Socket destroyed mid-dial emits only `close`.
                this.emit("close");
            }
        }
        class FakeTransport {
            socketParameters(uri: string) {
                return uri.startsWith("xmpp:") ? { host: "192.0.2.1", port: 5222 } : undefined;
            }
        }
        Object.assign(FakeTransport.prototype, { Socket: FakeSocket, Parser: class {} });
        let fakeSockets: FakeSocket[] = [];

        const fakeClient = (resolve: () => Promise<Array<{ uri: string }>>) => {
            fakeSockets = [];
            const xmpp = xmppClient({
                service: "example.org",
                domain: "example.org",
                username: "u",
                password: "p",
                timeout: 2000,
            }) as Entity & { socket: unknown; stop(): Promise<unknown> };
            xmpp.reconnect.stop();
            xmpp.on("error", () => {});
            xmpp.transports.splice(0, xmpp.transports.length, FakeTransport as never);
            resolveWithoutHostMeta(xmpp, resolve as never);
            return xmpp;
        };
        const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
        const settled = (connecting: Promise<unknown>) =>
            Promise.race([
                connecting,
                new Promise((_resolve, reject) =>
                    setTimeout(() => reject(new Error("connect never settled")), 500),
                ),
            ]);

        it.each([1, 2])("aborts the dial and tries no other candidate (%i candidates)", async (count) => {
            const uris = ["xmpp://192.0.2.1:5222", "xmpp://192.0.2.2:5222"].slice(0, count);
            const xmpp = fakeClient(async () => uris.map((uri) => ({ uri })));
            const connecting = xmpp.connect("example.org");
            await tick();
            expect(fakeSockets).toHaveLength(1);

            await xmpp.stop();
            await expect(settled(connecting)).rejects.toThrow("stopped while connecting");
            expect(fakeSockets[0].destroyed).toBe(true);
            expect(fakeSockets).toHaveLength(1);
            expect(xmpp.socket).toBeNull();
            // Still offline, so the reconnect timer is not armed.
            expect(xmpp.status).toBe("offline");
            // A reset while the abandoned socket closes is handled.
            expect(() => fakeSockets[0].emit("error", new Error("ECONNRESET"))).not.toThrow();
        });

        it("dials nothing when stopped during DNS", async () => {
            let answer!: (records: Array<{ uri: string }>) => void;
            const xmpp = fakeClient(() => new Promise((resolve) => { answer = resolve; }));
            const connecting = xmpp.connect("example.org");
            await tick();
            await xmpp.stop();
            answer([{ uri: "xmpp://192.0.2.1:5222" }]);

            await expect(settled(connecting)).rejects.toThrow("stopped while connecting");
            expect(fakeSockets).toHaveLength(0);
            expect(xmpp.status).toBe("offline");
        });
    });

    it("connects a URI service directly, without DNS", async () => {
        const result = await run((port) => `xmpp://127.0.0.1:${port}`);
        expect(result.fetches).toEqual([]);
        expect(result.lookups).toEqual([]);
        expect(result.connections).toBe(1);
    });
});

describe("guardXmppConnections", () => {
    const makeClient = () => {
        class Tcp {
            socketParameters(service: string) {
                const { hostname, port, protocol } = new URL(service);
                return protocol === "xmpp:" ? { host: hostname, port: Number(port) } : undefined;
            }
        }
        class Ws {
            socketParameters(service: string) {
                return service.startsWith("ws") ? service : undefined;
            }
        }
        return {
            client: { transports: [Tcp, Ws] } as unknown as XmppClientInstance,
            Tcp,
            Ws,
        };
    };

    it("refuses blocked IP literals", () => {
        const { client, Tcp } = makeClient();
        guardXmppConnections(client, false);
        for (const host of ["127.0.0.1", "10.0.0.5", "169.254.169.254", "[::1]", "[fe80::1]"]) {
            expect(() => Tcp.prototype.socketParameters(`xmpp://${host}:5222`)).toThrow(
                "blocked non-public address",
            );
        }
    });

    it("allows public IP literals and strips IPv6 brackets", () => {
        const { client, Tcp } = makeClient();
        guardXmppConnections(client, false);
        expect(Tcp.prototype.socketParameters("xmpp://8.8.8.8:5222")).toEqual({
            host: "8.8.8.8",
            port: 5222,
        });
        expect(Tcp.prototype.socketParameters("xmpp://[2606:4700:4700::1111]:5222")).toEqual({
            host: "2606:4700:4700::1111",
            port: 5222,
        });
    });

    it("attaches a guarded DNS lookup for host names", async () => {
        const { client, Tcp } = makeClient();
        guardXmppConnections(client, false);
        const params = Tcp.prototype.socketParameters("xmpp://localhost:5222") as {
            lookup: (h: string, o: object, cb: (err: Error | null) => void) => void;
        };
        const err = await new Promise<Error | null>((resolve) =>
            params.lookup("localhost", {}, (e) => resolve(e)),
        );
        expect(err?.message).toContain("blocked non-public address");
    });

    it("permits private addresses only when allowPrivateAddresses is set", () => {
        const { client, Tcp } = makeClient();
        guardXmppConnections(client, true);
        expect(Tcp.prototype.socketParameters("xmpp://127.0.0.1:5222")).toEqual({
            host: "127.0.0.1",
            port: 5222,
        });
        // The setting is refreshed on every call, not frozen by the first one.
        guardXmppConnections(client, false);
        expect(() => Tcp.prototype.socketParameters("xmpp://127.0.0.1:5222")).toThrow(
            "blocked non-public address",
        );
    });

    it("refuses transports without a host/port socket (WebSocket)", () => {
        const { client, Ws } = makeClient();
        guardXmppConnections(client, true);
        expect(() => Ws.prototype.socketParameters("ws://127.0.0.1:8080/x")).toThrow(
            "unsupported XMPP transport",
        );
    });

    describe("with a real xmpp.js client", () => {
        type Entity = XmppClientInstance & {
            connect(service: string): Promise<unknown>;
            reconnect: { stop(): void };
        };

        const connectTo = async (
            service: string,
            allowPrivateAddresses: boolean,
            candidates: string[] = [],
        ) => {
            const xmpp = xmppClient({
                service,
                domain: "example.org",
                username: "u",
                password: "p",
                timeout: 2000,
            }) as Entity;
            xmpp.reconnect.stop();
            xmpp.on("error", () => {});
            // As the platform does, with DNS controlled by the test.
            resolveWithoutHostMeta(xmpp, (async () => candidates.map((uri) => ({ uri }))) as never);
            guardXmppConnections(xmpp, allowPrivateAddresses);
            try {
                await xmpp.connect(service);
                return undefined;
            } catch (err) {
                return err as Error;
            } finally {
                await xmpp.stop().catch(() => {});
            }
        };

        const withListener = async (run: (port: number) => Promise<void>) => {
            const state = { connections: 0 };
            const server = createServer((socket) => {
                state.connections++;
                socket.on("error", () => {});
                socket.destroy();
            });
            await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
            const { port } = server.address() as { port: number };
            try {
                await run(port);
            } finally {
                await new Promise((resolve) => server.close(resolve));
            }
            return state.connections;
        };

        it("never opens a socket to a blocked loopback target", async () => {
            const connections = await withListener(async (port) => {
                // xmpp.js reports a refused IP literal as having no transport.
                expect((await connectTo(`xmpp://127.0.0.1:${port}`, false))?.message).toContain(
                    "No compatible connection method found",
                );
                expect((await connectTo(`xmpp://localhost:${port}`, false))?.message).toContain(
                    "blocked non-public address",
                );
                // A bare host resolves to IP literals, which are all refused.
                const resolved = [`xmpps://127.0.0.1:${port}`, `xmpp://127.0.0.1:${port}`];
                expect((await connectTo("localhost", false, resolved))?.message).toContain(
                    "No compatible transport found",
                );
            });
            expect(connections).toBe(0);
        });

        it("connects to loopback when allowPrivateAddresses is set", async () => {
            const connections = await withListener(async (port) => {
                expect(await connectTo(`xmpp://127.0.0.1:${port}`, true)).toBeUndefined();
                // Let the listener observe the accepted socket.
                await new Promise((resolve) => setTimeout(resolve, 20));
            });
            expect(connections).toBe(1);
        });
    });
});
