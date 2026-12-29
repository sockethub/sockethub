import { afterEach, describe, expect, it } from "bun:test";
import net from "node:net";

import { IrcSession } from "./irc-session";
import type { PlatformIrcCredentialsObject } from "./types";

const log = {
    error: () => {},
    warn: () => {},
    info: () => {},
    debug: () => {},
};

interface FakeIrcServer {
    port: number;
    connections: number;
    dropAll: () => void;
    close: () => Promise<void>;
}

function startFakeIrcServer(
    options: { dropAfterWelcome?: boolean } = {},
): Promise<FakeIrcServer> {
    const sockets = new Set<net.Socket>();
    let connections = 0;
    const server = net.createServer((socket) => {
        connections += 1;
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        socket.on("error", () => {});
        let buf = "";
        let nick = "nick";
        socket.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            let idx = buf.indexOf("\n");
            while (idx !== -1) {
                const line = buf.slice(0, idx).replace(/\r$/, "");
                buf = buf.slice(idx + 1);
                if (line.startsWith("NICK ")) {
                    nick = line.slice(5).trim();
                    socket.write(`:fake 001 ${nick} :Welcome\r\n`);
                    if (options.dropAfterWelcome) {
                        socket.end();
                    }
                } else if (line.startsWith("PING ")) {
                    socket.write(`:fake PONG fake :${line.slice(5)}\r\n`);
                }
                idx = buf.indexOf("\n");
            }
        });
    });

    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            const port =
                typeof address === "object" && address ? address.port : 0;
            resolve({
                port,
                get connections() {
                    return connections;
                },
                dropAll: () => {
                    for (const socket of sockets) {
                        socket.destroy();
                    }
                },
                close: () =>
                    new Promise((done) => {
                        for (const socket of sockets) {
                            socket.destroy();
                        }
                        server.close(() => done());
                    }),
            });
        });
    });
}

function credentials(
    port: number,
    overrides: Partial<PlatformIrcCredentialsObject["object"]> = {},
): PlatformIrcCredentialsObject {
    return {
        "@context": [],
        type: "credentials",
        actor: { id: "nick@127.0.0.1", name: "nick", type: "person" },
        object: {
            type: "credentials",
            nick: "nick",
            username: "nick",
            server: "127.0.0.1",
            port,
            secure: false,
            sasl: false,
            ...overrides,
        },
    };
}

function connectSession(
    session: IrcSession,
    creds: PlatformIrcCredentialsObject,
): Promise<{ err: string | null; client: unknown }> {
    return new Promise((resolve) => {
        session.getClient(creds.actor.id, creds, (err, client) => {
            resolve({ err, client });
        });
    });
}

function makeSession(): IrcSession {
    return new IrcSession({
        log: log as never,
        config: () => ({
            persist: true,
            connectTimeoutMs: 2000,
            allowPrivateAddresses: true,
        }),
        onConnected: () => {},
    });
}

describe("IrcSession", () => {
    const servers: FakeIrcServer[] = [];

    afterEach(async () => {
        while (servers.length > 0) {
            await servers.pop()?.close();
        }
    });

    async function listen(
        options: { dropAfterWelcome?: boolean } = {},
    ): Promise<FakeIrcServer> {
        const server = await startFakeIrcServer(options);
        servers.push(server);
        return server;
    }

    it("opens a new socket when connect is retried after the server drops", async () => {
        const server = await listen();
        const session = makeSession();
        const creds = credentials(server.port);

        const first = await connectSession(session, creds);
        expect(first.err).toBeNull();
        expect(session.initialized).toBe(true);
        const firstClient = session.client;
        expect(firstClient).toBeDefined();

        server.dropAll();
        await new Promise((resolve) => setTimeout(resolve, 50));

        expect(session.client).toBeUndefined();
        expect(session.initialized).toBe(false);

        const second = await connectSession(session, creds);
        expect(second.err).toBeNull();
        expect(session.initialized).toBe(true);
        expect(session.client).toBeDefined();
        expect(session.client).not.toBe(firstClient);
        expect(server.connections).toBe(2);
    });

    it("retries connect on the same session after a failed attempt", async () => {
        const refused = await listen();
        const refusedPort = refused.port;
        await refused.close();
        servers.pop();

        const session = makeSession();
        const failed = await connectSession(
            session,
            credentials(refusedPort),
        );
        expect(failed.err).toBeTruthy();
        expect(session.client).toBeUndefined();
        expect(session.clientConnecting).toBe(false);

        const live = await listen();
        const retried = await connectSession(session, credentials(live.port));
        expect(retried.err).toBeNull();
        expect(session.initialized).toBe(true);
        expect(live.connections).toBe(1);
    });

    it("opens a new connection after an intentional session end", async () => {
        const server = await listen();
        const session = makeSession();
        const creds = credentials(server.port);

        const first = await connectSession(session, creds);
        expect(first.err).toBeNull();

        session.end();
        expect(session.initialized).toBe(false);
        expect(session.handledActors.size).toBe(0);

        const second = await connectSession(session, creds);
        expect(second.err).toBeNull();
        expect(second.client).not.toBe(first.client);
        expect(session.initialized).toBe(true);
        expect(server.connections).toBe(2);
    });

    it("abandons a connect in progress when the session ends", async () => {
        const server = await listen();
        const session = makeSession();

        const pending = connectSession(session, credentials(server.port));
        session.end();

        expect((await pending).err).toBe(
            "force disconnect active, aborting connect.",
        );
        expect(session.initialized).toBe(false);
    });
});
