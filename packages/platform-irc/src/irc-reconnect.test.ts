import { afterEach, describe, expect, it } from "bun:test";
import net from "node:net";

import IRC from "./index";
import type { PlatformIrcCredentialsObject } from "./types";

const log = {
    error: () => {},
    warn: () => {},
    info: () => {},
    debug: () => {},
};

interface FakeIrcServer {
    port: number;
    joins: string[];
    dropAll: () => void;
    close: () => Promise<void>;
}

function startFakeIrcServer(
    options: { answerPing?: boolean } = {},
): Promise<FakeIrcServer> {
    const sockets = new Set<net.Socket>();
    const joins: string[] = [];
    const answerPing = options.answerPing !== false;
    const server = net.createServer((socket) => {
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
                } else if (line.startsWith("JOIN ")) {
                    joins.push(line.slice(5).trim());
                } else if (line.startsWith("PING ") && answerPing) {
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
                joins,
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

function credentials(port: number): PlatformIrcCredentialsObject {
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
        },
    };
}

function makePlatform(): IRC {
    const platform = new IRC({
        log: log as never,
        updateActor: async () => {},
        sendToClient: () => {},
    });
    platform.config.allowPrivateAddresses = true;
    platform.config.connectTimeoutMs = 2000;
    return platform;
}

function connectPlatform(
    platform: IRC,
    creds: PlatformIrcCredentialsObject,
): Promise<string | null> {
    return new Promise((resolve) => {
        platform.connect(
            {
                "@context": [],
                type: "connect",
                actor: creds.actor,
            },
            creds,
            (err) => resolve(err ? String(err) : null),
        );
    });
}

function joinRoom(platform: IRC, room: string): Promise<string | null> {
    return new Promise((resolve) => {
        platform.join(
            {
                "@context": [],
                type: "join",
                actor: { id: "nick@127.0.0.1", name: "nick", type: "person" },
                target: {
                    id: `${room}@127.0.0.1`,
                    name: room,
                    type: "room",
                },
            },
            (err) => resolve(err ? String(err) : null),
        );
    });
}

function sendToRoom(
    platform: IRC,
    room: string,
    content: string,
): Promise<string | null> {
    return new Promise((resolve) => {
        platform.send(
            {
                "@context": [],
                type: "send",
                actor: { id: "nick@127.0.0.1", name: "nick", type: "person" },
                target: {
                    id: `${room}@127.0.0.1`,
                    name: room,
                    type: "room",
                },
                object: { type: "message", content },
            },
            (err) => resolve(err ? String(err) : null),
        );
    });
}

describe("IRC reconnect after a socket drop", () => {
    const servers: FakeIrcServer[] = [];
    const platforms: IRC[] = [];

    afterEach(async () => {
        while (platforms.length > 0) {
            const platform = platforms.pop();
            await new Promise<void>((resolve) => {
                platform?.cleanup(() => resolve());
            });
        }
        while (servers.length > 0) {
            await servers.pop()?.close();
        }
    });

    it("sends JOIN again after reconnecting to a dropped socket", async () => {
        const server = await startFakeIrcServer();
        servers.push(server);
        const platform = makePlatform();
        platforms.push(platform);
        const creds = credentials(server.port);

        expect(await connectPlatform(platform, creds)).toBeNull();
        expect(await joinRoom(platform, "#room")).toBeNull();
        expect(server.joins).toEqual(["#room"]);

        server.dropAll();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(platform.isInitialized()).toBe(false);

        expect(await connectPlatform(platform, creds)).toBeNull();
        expect(platform.isInitialized()).toBe(true);

        expect(await joinRoom(platform, "#room")).toBeNull();
        expect(server.joins).toEqual(["#room", "#room"]);
    });

    it("refuses a channel send after reconnect until the room is joined again", async () => {
        const server = await startFakeIrcServer();
        servers.push(server);
        const platform = makePlatform();
        platforms.push(platform);
        const creds = credentials(server.port);

        expect(await connectPlatform(platform, creds)).toBeNull();
        expect(await joinRoom(platform, "#room")).toBeNull();

        server.dropAll();
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(await connectPlatform(platform, creds)).toBeNull();

        expect(await sendToRoom(platform, "#room", "hello")).toEqual(
            "cannot send message to a channel of which you've not first joined.",
        );
    });

    it("fails an in-flight send when the socket drops", async () => {
        const server = await startFakeIrcServer({ answerPing: false });
        servers.push(server);
        const platform = makePlatform();
        platforms.push(platform);
        const creds = credentials(server.port);

        expect(await connectPlatform(platform, creds)).toBeNull();

        const sendResult = new Promise<string | null>((resolve) => {
            platform.send(
                {
                    "@context": [],
                    type: "send",
                    actor: {
                        id: "nick@127.0.0.1",
                        name: "nick",
                        type: "person",
                    },
                    target: {
                        id: "other@127.0.0.1",
                        name: "other",
                        type: "person",
                    },
                    object: { type: "message", content: "hello" },
                },
                (err) => resolve(err ? String(err) : null),
            );
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        server.dropAll();

        expect(await sendResult).toEqual("IRC connection closed");
        expect(platform.isInitialized()).toBe(false);
    });
});
