import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import net from "node:net";

import type { ActivityStream } from "@sockethub/schemas";
import {
    addPlatformContext,
    addPlatformSchema,
    validateActivityStreamResponse,
} from "@sockethub/schemas";
import IRC from "./index";
import { PlatformIrcSchema } from "./schema";
import type { PlatformIrcCredentialsObject } from "./types";

addPlatformSchema(PlatformIrcSchema.responses, "irc/responses");
addPlatformContext("irc", PlatformIrcSchema.contextUrl);

const log = {
    error: () => {},
    warn: () => {},
    info: () => {},
    debug: () => {},
};

interface FakeIrcServer {
    port: number;
    joins: string[];
    /** Registrations seen, accepted or not. */
    registrations: string[];
    /** Answer registration with 464 instead of 001. */
    rejectPassword: boolean;
    /** Accept sockets but never answer registration. */
    silent: boolean;
    /** Sockets currently open. */
    readonly open: number;
    /** Answer JOIN for these channels with 474. */
    banned: Set<string>;
    dropAll: () => void;
    close: () => Promise<void>;
}

function startFakeIrcServer(
    options: { answerPing?: boolean; port?: number; chantypes?: string } = {},
): Promise<FakeIrcServer> {
    const sockets = new Set<net.Socket>();
    const joins: string[] = [];
    const registrations: string[] = [];
    const banned = new Set<string>();
    const state = { rejectPassword: false, silent: false };
    const answerPing = options.answerPing !== false;
    // Real servers send 005 with 001, in the same chunk.
    const isupport = (nick: string) =>
        options.chantypes === undefined
            ? ""
            : `:fake 005 ${nick} CHANTYPES=${options.chantypes} :are supported\r\n`;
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
                    registrations.push(nick);
                    if (!state.silent) {
                        socket.write(
                            state.rejectPassword
                                ? `:fake 464 ${nick} :Password incorrect\r\n`
                                : `:fake 001 ${nick} :Welcome\r\n${isupport(nick)}`,
                        );
                    }
                } else if (line.startsWith("JOIN ")) {
                    const channel = line.slice(5).trim();
                    joins.push(channel);
                    if (banned.has(channel)) {
                        socket.write(
                            `:fake 474 ${nick} ${channel} :Cannot join channel (+b)\r\n`,
                        );
                    }
                } else if (line.startsWith("PING ") && answerPing) {
                    socket.write(`:fake PONG fake :${line.slice(5)}\r\n`);
                }
                idx = buf.indexOf("\n");
            }
        });
    });

    return new Promise((resolve) => {
        server.listen(options.port ?? 0, "127.0.0.1", () => {
            const address = server.address();
            const port =
                typeof address === "object" && address ? address.port : 0;
            resolve({
                port,
                joins,
                registrations,
                banned,
                get rejectPassword() {
                    return state.rejectPassword;
                },
                set rejectPassword(value: boolean) {
                    state.rejectPassword = value;
                },
                get silent() {
                    return state.silent;
                },
                set silent(value: boolean) {
                    state.silent = value;
                },
                get open() {
                    return sockets.size;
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

function makePlatform(received: ActivityStream[] = []): IRC {
    const platform = new IRC({
        log: log as never,
        updateActor: async () => {},
        sendToClient: (msg) => received.push(msg),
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
    type: "room" | "person" = "room",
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
                    type,
                },
                object: { type: "message", content },
            },
            (err) => resolve(err ? String(err) : null),
        );
    });
}

/** Connection states reported to the client, oldest first. */
function statuses(received: ActivityStream[]): unknown[] {
    return received
        .filter((msg) => msg.type === "connect")
        .map((msg) => msg.object?.status);
}

async function waitUntil(check: () => boolean): Promise<void> {
    const deadline = Date.now() + 4000;
    while (!check()) {
        if (Date.now() > deadline) throw new Error("condition not met");
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

describe("IRC reconnect after a socket drop", () => {
    const servers: FakeIrcServer[] = [];
    const platforms: IRC[] = [];
    let random: ReturnType<typeof spyOn>;

    beforeEach(() => {
        // Shortest retry delays: 500ms, then 1s.
        random = spyOn(Math, "random").mockReturnValue(0);
    });

    afterEach(async () => {
        random.mockRestore();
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

    async function connected(
        received: ActivityStream[] = [],
        chantypes?: string,
        answerPing = true,
    ) {
        const server = await startFakeIrcServer({ chantypes, answerPing });
        servers.push(server);
        const platform = makePlatform(received);
        platforms.push(platform);
        const creds = credentials(server.port);
        expect(await connectPlatform(platform, creds)).toBeNull();
        return { server, platform, creds };
    }

    it("fails every overlapping send when the socket drops, written or not", async () => {
        const { server, platform } = await connected([], undefined, false);
        const sends = Array.from({ length: 7 }, (_, i) =>
            sendToRoom(platform, "someone", `message ${i}`, "person"),
        );
        server.dropAll();
        expect(await Promise.all(sends)).toEqual(
            Array(7).fill("IRC connection closed"),
        );
    });

    it("does not take the PONG to the socket library's own PING for a send's", async () => {
        const { platform } = await connected([], undefined, false);
        const first = sendToRoom(platform, "someone", "one", "person");
        const second = sendToRoom(platform, "someone", "two", "person");
        for (const line of [
            ":fake PONG fake :ignored",
            ":fake 401 nick someone :No such nick",
            ":fake PONG fake :sockethub",
            ":fake PONG fake :sockethub",
        ]) {
            // biome-ignore lint/suspicious/noExplicitAny: private in the class
            (platform as any).session.client.emit("data", line);
        }
        expect(await first).toContain("No such nick");
        expect(await second).toBeNull();
    });

    it("reports the loss, reconnects, rejoins its channels, then reports online", async () => {
        const received: ActivityStream[] = [];
        const { server, platform } = await connected(received);
        expect(await joinRoom(platform, "#room")).toBeNull();
        expect(await joinRoom(platform, "#other")).toBeNull();
        expect(statuses(received)).toEqual([]);

        server.dropAll();
        await waitUntil(() => received.length > 0);
        const actor = { id: "nick@127.0.0.1", type: "person" };
        expect(received[0]).toMatchObject({
            type: "connect",
            actor,
            error: "Connection lost. Attempting automatic reconnection...",
            object: {
                type: "connect",
                status: "reconnecting",
                condition: "network",
            },
        });
        // The worker must keep accepting jobs while it reconnects.
        expect(platform.isInitialized()).toBe(true);
        expect(await sendToRoom(platform, "#room", "hello")).toEqual(
            "IRC connection lost, reconnecting",
        );

        await waitUntil(() => statuses(received).includes("online"));
        expect(statuses(received)).toEqual(["reconnecting", "online"]);
        const online = received[received.length - 1];
        expect(online).toMatchObject({
            actor,
            object: { type: "connect", status: "online" },
        });
        expect(online.error).toBeUndefined();
        expect(validateActivityStreamResponse(online)).toEqual("");
        expect(server.joins).toEqual(["#room", "#other", "#room", "#other"]);
        expect(await sendToRoom(platform, "#room", "hello")).toBeNull();
    });

    it("uses the CHANTYPES sent during registration, also after a reconnect", async () => {
        const received: ActivityStream[] = [];
        const { server, platform } = await connected(received, "+!");
        expect(await joinRoom(platform, "+room")).toBeNull();
        expect(await joinRoom(platform, "#room")).toContain("CHANTYPES");

        server.dropAll();
        await waitUntil(() => statuses(received).includes("online"));
        expect(server.joins).toEqual(["+room", "+room"]);
        expect(await sendToRoom(platform, "+room", "hello")).toBeNull();
        expect(await joinRoom(platform, "#room")).toContain("CHANTYPES");
    });

    it("keeps trying until the server is back", async () => {
        const received: ActivityStream[] = [];
        const { server } = await connected(received);
        const debug = spyOn(log, "debug");
        await server.close();
        servers.pop();
        await waitUntil(() =>
            debug.mock.calls.some(([line]: unknown[]) =>
                String(line).startsWith("irc reconnect failed"),
            ),
        );
        debug.mockRestore();
        expect(statuses(received)).toEqual(["reconnecting"]);

        servers.push(await startFakeIrcServer({ port: server.port }));
        await waitUntil(() => statuses(received).includes("online"));
        expect(statuses(received)).toEqual(["reconnecting", "online"]);
    });

    it("stops after the server refuses the credentials", async () => {
        const received: ActivityStream[] = [];
        const { server, platform, creds } = await connected(received);
        server.rejectPassword = true;
        server.dropAll();

        await waitUntil(() => statuses(received).includes("failed"));
        expect(received[received.length - 1]).toMatchObject({
            error: "Connection failed: unable to connect to server: bad password. Manual reconnection required.",
            object: { status: "failed", condition: "not-authorized" },
        });
        expect(platform.isInitialized()).toBe(false);
        // Longer than the second delay (1s).
        await new Promise((resolve) => setTimeout(resolve, 1100));
        expect(server.registrations.length).toBe(2);

        server.rejectPassword = false;
        expect(await connectPlatform(platform, creds)).toBeNull();
        expect(platform.isInitialized()).toBe(true);
    });

    it("does not reconnect after a requested disconnect", async () => {
        const received: ActivityStream[] = [];
        const { server, platform, creds } = await connected(received);
        server.dropAll();
        await waitUntil(() => received.length > 0);

        await new Promise<void>((resolve) => {
            platform.disconnect(
                { "@context": [], type: "disconnect", actor: creds.actor },
                () => resolve(),
            );
        });
        expect(platform.isInitialized()).toBe(false);
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(server.registrations.length).toBe(1);
        expect(statuses(received)).toEqual(["reconnecting"]);
    });

    it("refuses commands, and closes the socket on disconnect, while an attempt is open", async () => {
        const { server, platform, creds } = await connected();
        server.silent = true;
        server.dropAll();
        await waitUntil(() => server.registrations.length === 2);
        expect(server.open).toBe(1);

        // Well under the 2s attempt timeout for both.
        const started = Date.now();
        expect(await sendToRoom(platform, "#room", "hello")).toEqual(
            "IRC connection lost, reconnecting",
        );
        await new Promise<void>((resolve) => {
            platform.disconnect(
                { "@context": [], type: "disconnect", actor: creds.actor },
                () => resolve(),
            );
        });
        await waitUntil(() => server.open === 0);
        expect(Date.now() - started).toBeLessThan(500);
    });

    it("reconnects at once when a client sends connect", async () => {
        const received: ActivityStream[] = [];
        const { server, platform, creds } = await connected(received);
        expect(await joinRoom(platform, "#room")).toBeNull();
        // Minutes away, so only the client's connect can open a socket.
        random.mockReturnValue(1000);
        server.dropAll();
        await waitUntil(() => received.length > 0);

        expect(await connectPlatform(platform, creds)).toBeNull();
        expect(server.registrations.length).toBe(2);
        await waitUntil(() => statuses(received).includes("online"));
        expect(server.joins).toEqual(["#room", "#room"]);
    });

    it("drops the scheduled retry when a client sends connect", async () => {
        const received: ActivityStream[] = [];
        const { server, platform, creds } = await connected(received);
        server.dropAll();
        await waitUntil(() => received.length > 0);

        expect(await connectPlatform(platform, creds)).toBeNull();
        // Longer than the 500ms the retry was scheduled for.
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(server.registrations.length).toBe(2);
    });

    it("reports a channel the server refuses to let it rejoin", async () => {
        const received: ActivityStream[] = [];
        const { server, platform } = await connected(received);
        expect(await joinRoom(platform, "#room")).toBeNull();
        expect(await joinRoom(platform, "#other")).toBeNull();
        server.banned.add("#room");
        server.dropAll();

        await waitUntil(() => statuses(received).includes("online"));
        const refused = received.filter((msg) => msg.type === "join");
        expect(refused).toHaveLength(1);
        expect(refused[0]).toMatchObject({
            actor: { id: "nick@127.0.0.1", type: "person" },
            target: { id: "#room@127.0.0.1", type: "room", name: "#room" },
        });
        expect(refused[0].error).toBeTruthy();
        expect(await sendToRoom(platform, "#room", "hello")).toContain(
            "not first joined",
        );
        expect(await sendToRoom(platform, "#other", "hello")).toBeNull();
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
    });
});
