import { expect } from "chai";
import EventEmitter from "eventemitter3";
import { resolvePlatformId, type ActivityStream } from "@sockethub/schemas";
import { buildCanonicalContext, platformIdFromContext } from "@sockethub/schemas/context";
import { createSandbox, restore } from "sinon";

import SockethubClient, {
    type ClientReadyInfo,
    type ClientReplayError,
    type ClientReplayInfo,
    type PlatformRegistryPayload,
    type SockethubClientOptions,
} from "./sockethub-client";

const TEST_REGISTRY = {
    apiVersion: 5,
    contexts: {
        as: "https://example.com/as2",
        sockethub: "https://example.com/sh",
    },
    platforms: [
        {
            id: "test-xmpp",
            apiVersion: 1,
            contextUrl:
                "https://example.com/context/platform/test-xmpp/v9.jsonld",
            contextVersion: "9",
            schemaVersion: "9",
            types: ["connect", "send", "join", "leave", "disconnect"],
            schemas: {
                messages: {
                    properties: {
                        object: {
                            properties: {
                                type: { enum: ["message"] },
                                "xmpp:replace": { type: "object" },
                                "xmpp:stanza-id": { type: "string" },
                            },
                        },
                    },
                },
                credentials: {},
            },
        },
        {
            id: "dummy",
            apiVersion: 1,
            contextUrl: "https://example.com/context/platform/dummy/v1.jsonld",
            contextVersion: "1",
            schemaVersion: "1",
            types: ["echo"],
            schemas: {
                messages: {},
                credentials: {},
            },
        },
    ],
};

describe("SockethubClient bad initialization", () => {
    it("no socket.io instance", () => {
        expect(() => {
            // eslint-disable-next-line @typescript-eslint/ban-ts-comment
            // @ts-ignore
            new SockethubClient();
        }).to.throw("SockethubClient requires a socket.io instance");
    });
});

describe("SockethubClient", () => {
    let socket: any;
    let sc: any;
    let sandbox: any;

    beforeEach(() => {
        sandbox = createSandbox();
        socket = new EventEmitter();
        socket.connected = false;
        socket.__instance = "socketio"; // used to uniquely identify the object we're passing in
        sandbox.spy(socket, "on");
        sandbox.spy(socket, "emit");
        sc = new SockethubClient(socket);
        sandbox.spy(sc.socket, "on");
        sandbox.spy(sc.socket, "emit");
        sandbox.spy(sc.socket, "_emit");
    });

    afterEach(() => {
        restore();
    });

    it("contains the socket property", () => {
        expect(sc.socket instanceof EventEmitter).to.be.true;
        // the object we passed in should not be the publicly available one
        expect(sc.socket.__instance).to.not.equal("socketio");
        expect(sc.debug).to.be.true;
        expect(sc.socket.connected).to.be.false;
    });

    it("registers a listeners for socket events", () => {
        expect(socket.on.callCount).to.equal(5);
        expect(socket.on.calledWithMatch("connect")).to.be.true;
        expect(socket.on.calledWithMatch("connect_error")).to.be.true;
        expect(socket.on.calledWithMatch("disconnect")).to.be.true;
        expect(socket.on.calledWithMatch("message")).to.be.true;
        expect(socket.on.calledWithMatch("schemas")).to.be.true;
    });

    describe("contextFor", () => {
        it("tracks schema readiness", () => {
            expect(sc.isSchemasReady()).to.equal(false);
            socket.emit("schemas", TEST_REGISTRY);
            expect(sc.isSchemasReady()).to.equal(true);
        });

        it("waitForSchemas resolves once registry arrives", async () => {
            socket.io = {};
            socket.connected = true;
            sc.socket.connected = true;
            socket.on("schemas", (...args: any[]) => {
                const ack = args.find((a) => typeof a === "function");
                if (ack) {
                    ack(TEST_REGISTRY);
                }
            });
            const registry = await sc.waitForSchemas();
            expect(registry.contexts).to.eql({
                as: "https://example.com/as2",
                sockethub: "https://example.com/sh",
            });
            expect(registry.platforms?.[0]?.id).to.equal("test-xmpp");
        });

        it("throws before schema registry is loaded", () => {
            expect(() => sc.contextFor("test-xmpp")).to.throw(
                "Schema registry not loaded yet",
            );
        });

        it("throws when platform is missing", () => {
            expect(() => sc.contextFor("")).to.throw(
                "requires a non-empty platform string",
            );
        });

        it("uses server-provided contexts and platform context URL", () => {
            socket.emit("schemas", TEST_REGISTRY);

            expect(sc.contextFor("test-xmpp")).to.eql([
                "https://example.com/as2",
                "https://example.com/sh",
                "https://example.com/context/platform/test-xmpp/v9.jsonld",
            ]);
        });

        it("throws for unknown platform when registry is loaded", () => {
            socket.emit("schemas", TEST_REGISTRY);

            expect(() => sc.contextFor("irc")).to.throw(
                "unknown platform 'irc'",
            );
        });
    });

    describe("initialization API", () => {
        it("ready() resolves with ClientReadyInfo after server emits schemas", async () => {
            socket.io = {};
            socket.connected = true;
            sc.socket.connected = true;
            socket.on("schemas", (...args: any[]) => {
                const ack = args.find((a) => typeof a === "function");
                if (ack) {
                    ack(TEST_REGISTRY);
                }
            });
            const info = await sc.ready(2000);
            expect(info.state).to.equal("ready");
            expect(info.reason).to.be.a("string");
            expect(info.apiVersion).to.equal(5);
            expect(info.platforms).to.be.an("array").with.length.greaterThan(0);
            expect(info.contexts.as).to.equal("https://example.com/as2");
        });

        it("ready() resolves immediately when already ready", async () => {
            socket.emit("schemas", TEST_REGISTRY);
            const info = await sc.ready();
            expect(info.state).to.equal("ready");
        });

        it("echoes the fingerprint and reuses the registry on an 'unchanged' reply (#1117)", () => {
            socket.io = {};
            socket.connected = true;
            sc.socket.connected = true;
            const FP = "deadbeefdeadbeef";
            const fingerprinted = { ...TEST_REGISTRY, fingerprint: FP };
            const echoed: unknown[] = [];
            socket.on("schemas", (...args: any[]) => {
                const ack = args.find((a) => typeof a === "function");
                const clientFp = args.find((a) => typeof a === "string");
                echoed.push(clientFp);
                if (!ack) {
                    return;
                }
                ack(
                    clientFp === FP
                        ? { fingerprint: FP, unchanged: true }
                        : fingerprinted,
                );
            });

            // initial connect: no fingerprint echoed -> full registry sent
            socket.emit("connect");
            expect(sc.isSchemasReady()).to.equal(true);
            expect(echoed[0]).to.equal(undefined);
            const ctxBefore = sc.contextFor("test-xmpp");

            // reconnect: client echoes the stored fingerprint and the server
            // replies "unchanged"; the cached registry must survive.
            socket.emit("disconnect");
            socket.emit("connect");
            expect(echoed).to.contain(FP);
            expect(sc.isSchemasReady()).to.equal(true);
            expect(sc.contextFor("test-xmpp")).to.eql(ctxBefore);
        });

        it("ignores an 'unchanged' reply when no registry is cached (#1117)", () => {
            // A malformed or premature "unchanged" reply must not fast-path the
            // client to ready with no validators registered.
            expect(sc.isSchemasReady()).to.equal(false);
            socket.emit("schemas", {
                fingerprint: "deadbeefdeadbeef",
                unchanged: true,
            });
            expect(sc.isSchemasReady()).to.equal(false);
            expect(() => sc.contextFor("test-xmpp")).to.throw(
                "Schema registry not loaded yet",
            );
        });

        it("ready() rejects on timeout when schemas never arrive", async () => {
            const timeoutSocket = new EventEmitter();
            timeoutSocket.connected = true;
            timeoutSocket.__instance = "socketio";
            timeoutSocket.io = {};
            sandbox.spy(timeoutSocket, "on");
            sandbox.spy(timeoutSocket, "emit");

            const client = new SockethubClient(timeoutSocket);
            client.socket.connected = true;
            try {
                await client.ready(50);
                expect.fail("should have rejected");
            } catch (err: any) {
                expect(err.message).to.contain("timed out");
            }
            timeoutSocket.emit("disconnect");
        });

        it("emits ready payload including sockethub and platform API versions", (done) => {
            sc.socket.on("ready", (info: any) => {
                expect(info.state).to.equal("ready");
                expect(info.apiVersion).to.equal(5);
                expect(info.platforms[0]).to.include.keys([
                    "id",
                    "apiVersion",
                    "contextVersion",
                    "schemaVersion",
                ]);
                expect(info.platforms[0].apiVersion).to.equal(1);
                done();
            });
            socket.emit("schemas", TEST_REGISTRY);
        });

        it("never exposes exact package versions, deriving API versions from a legacy registry", (done) => {
            let registry: PlatformRegistryPayload | undefined;
            sc.socket.on("schemas", (payload: PlatformRegistryPayload) => {
                registry = payload;
            });
            sc.socket.on("ready", (info: ClientReadyInfo) => {
                expect(info.apiVersion).to.equal(5);
                expect(info).to.not.have.any.keys("version", "sockethubVersion");
                expect(info.platforms[0].apiVersion).to.equal(2);
                expect(info.platforms[0]).to.not.have.property("version");
                expect(registry?.apiVersion).to.equal(5);
                expect(registry).to.not.have.property("version");
                expect(registry?.platforms?.[0]).to.not.have.property(
                    "version",
                );
                done();
            });
            socket.emit("schemas", {
                ...TEST_REGISTRY,
                apiVersion: undefined,
                version: "5.0.0-alpha.11",
                platforms: TEST_REGISTRY.platforms.map((platform) => ({
                    ...platform,
                    apiVersion: undefined,
                    version: "2.1.3",
                })),
            });
        });

        for (const invalid of [-1, 1.5, Number.NaN, "5", 2 ** 53]) {
            it(`rejects a registry whose apiVersion is invalid (${String(invalid)})`, (done) => {
                sc.socket.on("ready", () => {
                    done(new Error("should not become ready"));
                });
                sc.socket.on("init_error", (err: { phase: string }) => {
                    expect(err.phase).to.equal("schemas-apply");
                    done();
                });
                socket.emit("schemas", {
                    ...TEST_REGISTRY,
                    apiVersion: invalid,
                });
            });

            it(`skips a platform whose apiVersion is invalid (${String(invalid)})`, (done) => {
                sc.socket.on("ready", (info: ClientReadyInfo) => {
                    expect(info.apiVersion).to.equal(5);
                    expect(info.platforms.map((p) => p.id)).to.eql(["dummy"]);
                    done();
                });
                socket.emit("schemas", {
                    ...TEST_REGISTRY,
                    platforms: [
                        { ...TEST_REGISTRY.platforms[0], apiVersion: invalid },
                        TEST_REGISTRY.platforms[1],
                    ],
                });
            });
        }

        it("rejects a registry with no API version, including a malformed legacy version", (done) => {
            let errors = 0;
            sc.socket.on("ready", () => {
                done(new Error("should not become ready"));
            });
            sc.socket.on("init_error", (err: { phase: string }) => {
                expect(err.phase).to.equal("schemas-apply");
                errors += 1;
                if (errors === 2) {
                    done();
                }
            });
            socket.emit("schemas", {
                contexts: TEST_REGISTRY.contexts,
                platforms: TEST_REGISTRY.platforms,
            });
            socket.emit("schemas", {
                ...TEST_REGISTRY,
                apiVersion: undefined,
                version: "5.invalid",
            });
        });

        it("skips platform entries with malformed context or schema versions", (done) => {
            sc.socket.on("ready", (info: ClientReadyInfo) => {
                expect(info.platforms.map((p) => p.id)).to.eql(["dummy"]);
                done();
            });
            socket.emit("schemas", {
                ...TEST_REGISTRY,
                platforms: [
                    { ...TEST_REGISTRY.platforms[0], contextVersion: 9 },
                    TEST_REGISTRY.platforms[1],
                    { ...TEST_REGISTRY.platforms[1], id: "no-schema-version", schemaVersion: undefined },
                ],
            });
        });

        it("normalizes malformed nested types and schemas instead of re-emitting them", (done) => {
            sc.socket.on("schemas", (payload: PlatformRegistryPayload) => {
                const platform = payload.platforms?.[0];
                expect(platform?.types).to.eql(["connect", "send"]);
                expect(platform?.schemas).to.eql({
                    credentials: undefined,
                    messages: undefined,
                });
                done();
            });
            socket.emit("schemas", {
                ...TEST_REGISTRY,
                platforms: [
                    {
                        ...TEST_REGISTRY.platforms[0],
                        types: ["connect", 7, null, "send"],
                        schemas: { credentials: "nope", messages: [1, 2] },
                    },
                ],
            });
        });

        it("emits init_error and timeout warning when schemas never arrive", (done) => {
            const timeoutSocket = new EventEmitter();
            timeoutSocket.connected = false;
            timeoutSocket.__instance = "socketio";
            sandbox.spy(timeoutSocket, "on");
            sandbox.spy(timeoutSocket, "emit");
            const warnStub = sandbox.stub(console, "warn");

            const timeoutClient = new SockethubClient(timeoutSocket, {
                initTimeoutMs: 10,
            });
            timeoutClient.socket.on("init_error", (err: any) => {
                expect(err.phase).to.equal("timeout");
                expect(err.error).to.contain("timed out");
                expect(
                    warnStub.calledWithMatch(
                        "Initialization timed out after 10ms",
                    ),
                ).to.equal(true);
                timeoutSocket.emit("disconnect");
                done();
            });

            timeoutSocket.emit("connect");
        });
    });

    describe("event handling", () => {
        it("connect", (done) => {
            expect(sc.socket.connected).to.be.false;
            socket.io = {};
            socket.on("schemas", (...args: any[]) => {
                const ack = args.find((a) => typeof a === "function");
                if (ack) {
                    ack({
                        contexts: {
                            as: "https://example.com/as2",
                            sockethub: "https://example.com/sh",
                        },
                        platforms: [],
                    });
                }
            });
            sc.socket.on("connect", () => {
                setTimeout(() => {
                    expect(sc.socket.connected).to.be.true;
                    expect(sc.socket._emit.callCount).to.be.greaterThanOrEqual(
                        1,
                    );
                    expect(sc.socket._emit.calledWithMatch("connect"));
                    expect(socket.emit.calledWithMatch("schemas")).to.be.true;
                    done();
                }, 0);
            });
            socket.emit("connect");
        });

        it("disconnect", (done) => {
            sc.socket.connected = true;
            sc.socket.on("disconnect", () => {
                expect(sc.socket.connected).to.be.false;
                expect(sc.socket._emit.callCount).to.equal(1);
                expect(sc.socket._emit.calledWithMatch("disconnect"));
                done();
            });
            socket.emit("disconnect");
        });

        it("connect_error", (done) => {
            sc.socket.on("connect_error", () => {
                expect(sc.socket._emit.callCount).to.equal(1);
                expect(sc.socket._emit.calledWithMatch("connect_error"));
                done();
            });
            socket.emit("connect_error");
        });

        it("schemas", (done) => {
            sc.socket.on("schemas", (registry: any) => {
                expect(registry.contexts).to.eql({
                    as: "https://example.com/as2",
                    sockethub: "https://example.com/sh",
                });
                expect(registry.platforms).to.be.an("array");
                expect(registry.platforms[0]?.id).to.equal("test-xmpp");
                done();
            });
            socket.emit("schemas", {
                apiVersion: 5,
                contexts: {
                    as: "https://example.com/as2",
                    sockethub: "https://example.com/sh",
                },
                platforms: [
                    {
                        id: "test-xmpp",
                        apiVersion: 1,
                        contextUrl:
                            "https://example.com/context/platform/test-xmpp/v9.jsonld",
                        contextVersion: "9",
                        schemaVersion: "9",
                        types: ["connect"],
                        schemas: {
                            messages: {},
                            credentials: {},
                        },
                    },
                ],
            });
        });

        it("message", (done) => {
            sc.socket.on("message", () => {
                expect(sc.socket._emit.callCount).to.equal(1);
                expect(sc.socket._emit.calledWithMatch("message"));
                done();
            });
            socket.emit("message");
        });
    });

    describe("event emitting", () => {
        beforeEach(() => {
            sc._socket.connected = true;
            sc.socket.connected = true;
            socket.emit("schemas", TEST_REGISTRY);
            sandbox.stub(sc, "validateActivity").returns("");
        });

        it("message (no actor) returns callback error", () => {
            const callback = sandbox.spy();
            sc.socket.emit("message", { foo: "bar" }, callback);
            expect(callback.calledOnce).to.equal(true);
            expect(callback.firstCall.args[0]?.error).to.contain(
                "actor property not present",
            );
        });

        it("returns validation error via callback when registry is loaded", () => {
            (sc.validateActivity as any).returns(
                "[xmpp] /actor: invalid actor for this activity",
            );
            const callback = sandbox.spy();
            socket.emit.resetHistory();

            expect(() => {
                sc.socket.emit(
                    "message",
                    { actor: "bar", type: "send" },
                    callback,
                );
            }).to.not.throw();

            expect(sc.validateActivity.calledOnce).to.equal(true);
            expect(callback.calledOnce).to.equal(true);
            expect(callback.firstCall.args[0]).to.eql({
                error:
                    "SockethubClient validation failed: [xmpp] /actor: invalid actor for this activity",
            });
            expect(socket.emit.calledWithMatch("message")).to.equal(false);
        });

        it("emits a CardDAV query with an addressBook target", (done) => {
            (sc.validateActivity as any).restore();
            socket.emit("schemas", {
                apiVersion: 5,
                contexts: {
                    as: "https://www.w3.org/ns/activitystreams",
                    sockethub: "https://sockethub.org/ns/context/v1.jsonld",
                },
                platforms: [
                    {
                        id: "carddav-client-test",
                        apiVersion: 1,
                        contextUrl:
                            "https://sockethub.org/ns/context/platform/carddav-client-test/v1.jsonld",
                        contextVersion: "1",
                        schemaVersion: "1",
                        types: ["query"],
                        schemas: {
                            messages: {
                                required: ["type", "actor", "target"],
                                properties: {
                                    type: { const: "query" },
                                    target: {
                                        required: ["id", "type"],
                                        properties: {
                                            id: { type: "string" },
                                            type: { const: "addressBook" },
                                        },
                                    },
                                },
                            },
                        },
                    },
                ],
            });
            const activity = {
                "@context": sc.contextFor("carddav-client-test"),
                type: "query",
                actor: { id: "carddav:alice", type: "person" },
                target: {
                    id: "https://contacts.example/addressbooks/alice/",
                    type: "addressBook",
                },
            };

            socket.once("message", (emitted: unknown) => {
                expect(emitted).to.eql(activity);
                done();
            });
            sc.socket.emit("message", activity, done);
        });

        it("rejects a CardDAV query with an incomplete addressBook target", () => {
            (sc.validateActivity as any).restore();
            socket.emit("schemas", {
                apiVersion: 5,
                contexts: {
                    as: "https://www.w3.org/ns/activitystreams",
                    sockethub: "https://sockethub.org/ns/context/v1.jsonld",
                },
                platforms: [
                    {
                        id: "carddav-client-test",
                        apiVersion: 1,
                        contextUrl:
                            "https://sockethub.org/ns/context/platform/carddav-client-test/v1.jsonld",
                        contextVersion: "1",
                        schemaVersion: "1",
                        types: ["query"],
                        schemas: {
                            messages: {
                                required: ["type", "actor", "target"],
                                properties: {
                                    type: { const: "query" },
                                    target: {
                                        required: ["id", "type"],
                                        properties: {
                                            id: { type: "string" },
                                            type: { const: "addressBook" },
                                        },
                                    },
                                },
                            },
                        },
                    },
                ],
            });
            socket.emit.resetHistory();
            const callback = sandbox.spy();

            sc.socket.emit(
                "message",
                {
                    "@context": sc.contextFor("carddav-client-test"),
                    type: "query",
                    actor: { id: "carddav:alice", type: "person" },
                    target: {
                        id: "https://contacts.example/addressbooks/alice/",
                    },
                },
                callback,
            );

            expect(callback.calledOnce).to.equal(true);
            expect(callback.firstCall.args[0]?.error).to.contain(
                "SockethubClient validation failed",
            );
            expect(socket.emit.calledWithMatch("message")).to.equal(false);
        });

        it("message", (done) => {
            sc.socket.connected = true;
            const callback = () => {};
            socket.once("message", (data: any, cb: any) => {
                expect(data).to.be.eql({
                    actor: { id: "bar", type: "person" },
                    type: "bar",
                });
                expect(cb).to.be.eql(callback);
                done();
            });
            sc.socket.emit("message", { actor: "bar", type: "bar" }, callback);
        });

        it("message (join)", (done) => {
            sc.socket.connected = true;
            const callback = () => {};
            socket.once("message", (data: any, cb: any) => {
                expect(data).to.be.eql({
                    actor: { id: "bar", type: "person" },
                    type: "join",
                });
                expect(cb).to.be.eql(callback);
                done();
            });
            sc.socket.emit("message", { actor: "bar", type: "join" }, callback);
        });

        it("message (leave)", (done) => {
            sc.socket.connected = true;
            const callback = () => {};
            socket.once("message", (data: any, cb: any) => {
                expect(data).to.be.eql({
                    actor: { id: "bar", type: "person" },
                    type: "leave",
                });
                expect(cb).to.be.eql(callback);
                done();
            });
            sc.socket.emit(
                "message",
                { actor: "bar", type: "leave" },
                callback,
            );
        });

        it("message (connect)", (done) => {
            sc.socket.connected = true;
            const callback = () => {};
            socket.once("message", (data: any, cb: any) => {
                expect(data).to.be.eql({
                    actor: { id: "bar", type: "person" },
                    type: "connect",
                });
                expect(cb).to.be.eql(callback);
                done();
            });
            sc.socket.emit(
                "message",
                { actor: "bar", type: "connect" },
                callback,
            );
        });

        it("message (disconnect)", (done) => {
            sc.socket.connected = true;
            const callback = () => {};
            socket.once("message", (data: any, cb: any) => {
                expect(data).to.be.eql({
                    actor: { id: "bar", type: "person" },
                    type: "disconnect",
                });
                expect(cb).to.be.eql(callback);
                done();
            });
            sc.socket.emit(
                "message",
                { actor: "bar", type: "disconnect" },
                callback,
            );
        });

        it("message (offline)", (done) => {
            sc.socket.connected = false;
            sc._socket.connected = false;
            socket.emit("disconnect");
            const callback = () => {};
            sc.socket.emit("message", { actor: "bar" }, callback);
            setTimeout(() => {
                expect(
                    socket.emit
                        .getCalls()
                        .some((call: any) => call.args[0] === "message"),
                ).to.equal(false);
                done();
            }, 0);
        });

        it("credentials", (done) => {
            sc.socket.connected = true;
            const callback = () => {};
            socket.once("credentials", (data: any, cb: any) => {
                expect(data).to.be.eql({
                    type: "credentials",
                    actor: { id: "bar", type: "person" },
                });
                expect(cb).to.be.eql(callback);
                done();
            });
            sc.socket.emit("credentials", { actor: "bar" }, callback);
        });

        it("queues outbound messages before ready and flushes after schemas", (done) => {
            const preReadySocket = new EventEmitter();
            preReadySocket.connected = false;
            preReadySocket.__instance = "socketio";
            sandbox.spy(preReadySocket, "on");
            sandbox.spy(preReadySocket, "emit");

            const preReadyClient = new SockethubClient(preReadySocket);
            sandbox.spy(preReadyClient.socket, "_emit");
            sandbox.stub(preReadyClient, "validateActivity").returns("");

            const callback = sandbox.spy();
            preReadyClient.socket.emit(
                "message",
                { actor: "bar", type: "join" },
                callback,
            );
            expect(
                preReadySocket.emit
                    .getCalls()
                    .some((call: any) => call.args[0] === "message"),
            ).to.equal(false);

            preReadySocket.connected = true;
            preReadyClient.socket.connected = true;
            preReadySocket.emit("schemas", TEST_REGISTRY);

            setTimeout(() => {
                expect(
                    preReadySocket.emit
                        .getCalls()
                        .some((call: any) => call.args[0] === "message"),
                ).to.equal(true);
                expect(callback.called).to.equal(false);
                done();
            }, 0);
        });
    });

    describe("replay functionality", () => {
        it("replays credentials through stream processing", (done) => {
            const credentials = {
                actor: { id: "user@example.com", type: "person" },
                object: { type: "credentials", password: "secret" },
            };
            sc.replayStore.events.credentials.set(credentials.actor.id, credentials);

            socket.emit.resetHistory();
            socket.emit("connect");
            socket.emit("schemas", TEST_REGISTRY);

            setTimeout(() => {
                const replayCalls = socket.emit
                    .getCalls()
                    .filter((call: any) => call.args[0] === "credentials");
                expect(replayCalls).to.have.length(1);
                done();
            }, 0);
        });
    });

    describe("replay results", () => {
        type Ack = (...args: unknown[]) => void;
        type Wire = EventEmitter & {
            connected: boolean;
            receive: (event: string, payload?: unknown) => void;
            disconnect: () => void;
        };
        let wire: Wire;
        let client: SockethubClient;
        let sent: Array<{ activity: ActivityStream; ack: Ack }>;
        let errors: ClientReplayError[];
        let completed: ClientReplayInfo[];

        const activity = (type: string, name: string) => ({
            "@context": client.contextFor("test-xmpp"),
            type,
            actor: { id: `${name}@example.com`, type: "person" },
            ...(type === "credentials" ? { object: { type: "credentials" } } : {}),
            ...(type === "join" || type === "send"
                ? { target: { id: "room@example.com", type: "room" } }
                : {}),
            ...(type === "send"
                ? { object: { type: "message", content: "hi" } }
                : {}),
        });
        const summary = () =>
            sent.map(({ activity: a }) => `${a.type} ${a.actor.id.split("@")[0]}`);
        const settle = () => new Promise((resolve) => setImmediate(resolve));
        const reconnect = () => {
            wire.receive("disconnect");
            sent = [];
            wire.receive("connect");
            wire.receive("schemas", TEST_REGISTRY);
        };

        beforeEach(() => {
            // Outgoing emits are captured with their ack instead of looping
            // back into the client's own listeners.
            const emitter = new EventEmitter();
            const receive = emitter.emit.bind(emitter);
            wire = Object.assign(emitter, {
                connected: true,
                receive,
                disconnect: () => receive("disconnect"),
                emit: (_event: string, content: ActivityStream, ack: Ack) => {
                    sent.push({ activity: content, ack });
                    return true;
                },
            });
            sent = [];
            client = new SockethubClient(
                wire as unknown as ConstructorParameters<typeof SockethubClient>[0],
                { validation: "off" },
            );
            client.debug = false;
            errors = [];
            completed = [];
            client.socket.on("replay_error", (e: ClientReplayError) => errors.push(e));
            client.socket.on("replay_complete", (i: ClientReplayInfo) => completed.push(i));
            wire.receive("schemas", TEST_REGISTRY);
            for (const name of ["alice", "bob"]) {
                client.socket.emit("credentials", activity("credentials", name));
                client.socket.emit("message", activity("connect", name));
                client.socket.emit("message", activity("join", name));
            }
        });

        it("reports refused credentials and skips what depends on them", async () => {
            reconnect();
            expect(summary()).to.deep.equal(["credentials alice", "credentials bob"]);

            sent[0].ack({ error: "store unavailable" });
            sent[1].ack({});
            await settle();

            const failure = {
                type: "credentials",
                platform: "test-xmpp",
                actorId: "alice@example.com",
                error: "store unavailable",
            };
            expect(errors).to.deep.equal([failure]);
            expect(summary().slice(2)).to.deep.equal(["connect bob", "join bob"]);
            expect(completed).to.deep.equal([]);

            sent[2].ack({});
            sent[3].ack({});
            await settle();
            expect(completed).to.deep.equal([{ failures: [failure] }]);
        });

        it("reports a failed connect and join, including error-first acks", async () => {
            reconnect();
            for (const { ack } of sent) ack({});
            await settle();
            expect(summary().slice(2)).to.deep.equal([
                "connect alice", "connect bob", "join alice", "join bob",
            ]);

            sent[2].ack({ error: "login failed" });
            sent[3].ack(null, {});
            sent[4].ack(null, { error: "not connected" });
            sent[5].ack(new Error("operation has timed out"));
            await settle();

            expect(errors.map((e) => [e.type, e.actorId, e.targetId, e.error])).to.deep.equal([
                ["connect", "alice@example.com", undefined, "login failed"],
                ["join", "alice@example.com", "room@example.com", "not connected"],
                ["join", "bob@example.com", "room@example.com", "operation has timed out"],
            ]);
            expect(completed).to.deep.equal([{ failures: errors }]);
        });

        it("sends messages emitted during replay after the replayed joins", async () => {
            reconnect();
            client.socket.emit("message", activity("send", "alice"));
            // A registry push must not release the queue early either.
            wire.receive("schemas", { ...TEST_REGISTRY });
            expect(summary()).to.deep.equal(["credentials alice", "credentials bob"]);

            for (const { ack } of [...sent]) ack({});
            await settle();
            expect(summary().slice(2)).to.deep.equal([
                "connect alice", "connect bob", "join alice", "join bob", "send alice",
            ]);
        });

        it("abandons a replay when the socket drops and reports the next one", async () => {
            reconnect();
            const stale = sent;
            reconnect();
            for (const { ack } of stale) ack({ error: "late" });
            await settle();
            expect(errors).to.deep.equal([]);
            expect(summary()).to.deep.equal(["credentials alice", "credentials bob"]);

            for (const { ack } of [...sent]) ack({});
            await settle();
            for (const { ack } of sent.slice(2)) ack({});
            await settle();
            expect(completed).to.deep.equal([{ failures: [] }]);
        });

        it("does not replay when a ready listener disconnects", async () => {
            client.socket.once("ready", () => client.socket.disconnect());
            reconnect();
            await settle();
            expect(sent).to.deep.equal([]);
            expect(errors).to.deep.equal([]);
            expect(completed).to.deep.equal([]);
        });

        it("stops resending when a replay_error listener disconnects", async () => {
            const emit = wire.emit;
            wire.emit = (event, content, ack) => {
                if (content.actor.id.startsWith("alice")) {
                    throw new Error("cannot serialize");
                }
                return emit(event, content, ack);
            };
            client.socket.once("replay_error", () => client.socket.disconnect());
            reconnect();
            await settle();
            expect(errors.map((e) => e.error)).to.deep.equal(["cannot serialize"]);
            expect(sent).to.deep.equal([]);
            expect(completed).to.deep.equal([]);
        });

        it("keeps messages queued when a callback disconnects during the flush", async () => {
            reconnect();
            // Has no actor, so it fails locally and its callback runs mid-flush.
            client.socket.emit("message", { type: "send" }, () =>
                client.socket.disconnect(),
            );
            client.socket.emit("message", activity("send", "alice"));
            for (const { ack } of [...sent]) ack({});
            await settle();
            expect(summary()).to.not.include("send alice");

            reconnect();
            for (const { ack } of [...sent]) ack({});
            await settle();
            expect(summary()).to.deep.equal([
                "credentials alice", "credentials bob",
                "connect alice", "connect bob", "join alice", "join bob", "send alice",
            ]);
        });

        it("reports activities the server never answers", async () => {
            const clock = sandbox.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
            try {
                reconnect();
                sent[1].ack({});
                clock.tick(10000);
                await settle();
                expect(errors).to.have.length(1);
                expect(errors[0].type).to.equal("credentials");
                expect(errors[0].error).to.include("no answer from the server");
                expect(summary().slice(2)).to.deep.equal(["connect bob", "join bob"]);

                clock.tick(60000);
                await settle();
                expect(errors.map((e) => e.type)).to.deep.equal([
                    "credentials", "connect", "join",
                ]);
                expect(completed).to.have.length(1);
            } finally {
                clock.restore();
            }
        });

        it("completes with no failures when nothing is stored", async () => {
            expect(completed).to.deep.equal([]);
            for (const name of ["alice", "bob"]) {
                client.clearCredentials({
                    platform: "test-xmpp",
                    actorId: `${name}@example.com`,
                });
            }
            reconnect();
            await settle();
            expect(sent).to.deep.equal([]);
            expect(completed).to.deep.equal([{ failures: [] }]);
        });
    });

    describe("replay keys are scoped by platform", () => {
        beforeEach(() => {
            sc.socket.connected = true;
            sc._socket.connected = true;
            socket.emit("schemas", TEST_REGISTRY);
            sandbox.stub(sc, "validateActivity").returns("");
        });

        it("keeps credentials for one actor id on two platforms separate", () => {
            // Regression: keyed by actor alone, the second platform's
            // credentials replaced the first, so a reconnect replayed only one.
            const actor = { id: "alice@example.org", type: "person" };
            sc.socket.emit("credentials", {
                "@context": sc.contextFor("test-xmpp"),
                actor,
                object: { type: "credentials", password: "xmpp-pass" },
            });
            sc.socket.emit("credentials", {
                "@context": sc.contextFor("dummy"),
                actor,
                object: { type: "credentials", password: "dummy-pass" },
            });

            expect(sc.replayStore.events.credentials.size).to.equal(2);
        });
    });

    describe("replay state follows an actor rename", () => {
        const room = {
            id: "#room@irc.example.org",
            type: "room",
            name: "#room",
        };
        const alice = {
            id: "alice@irc.example.org",
            type: "person",
            name: "alice",
        };
        let credentials: any;

        beforeEach(() => {
            sc.socket.connected = true;
            sc._socket.connected = true;
            socket.emit("schemas", TEST_REGISTRY);
            sandbox.stub(sc, "validateActivity").returns("");
            credentials = {
                "@context": sc.contextFor("test-xmpp"),
                type: "credentials",
                actor: { ...alice },
                object: { type: "credentials", nick: "alice", password: "pw" },
            };
            sc.socket.emit("credentials", credentials);
            sc.socket.emit("message", {
                "@context": sc.contextFor("test-xmpp"),
                type: "connect",
                actor: { ...alice },
            });
            sc.socket.emit("message", {
                "@context": sc.contextFor("test-xmpp"),
                type: "join",
                actor: { ...alice },
                target: room,
            });
        });

        /**
         * Delivers the incoming update the server sends for a NICK line.
         */
        function rename(platform: string, from: string, to: string) {
            socket.emit("message", {
                "@context": sc.contextFor(platform),
                type: "update",
                actor: {
                    type: "person",
                    id: `${from}@irc.example.org`,
                    name: from,
                },
                target: {
                    type: "person",
                    id: `${to}@irc.example.org`,
                    name: to,
                },
                object: { type: "address" },
            });
        }

        it("moves credentials, connect, and join to the new actor", () => {
            rename("test-xmpp", "alice", "alice_away");

            for (const name of ["credentials", "connect", "join"]) {
                const map = sc.replayStore.events[name];
                expect(map.size, name).to.equal(1);
                const [key, entry] = [...map.entries()][0];
                expect(key, name).to.include("alice_away@irc.example.org");
                expect(entry.actor).to.deep.include({
                    id: "alice_away@irc.example.org",
                    name: "alice_away",
                });
            }
            expect(sc.replayStore.events.join.values().next().value.target).to.deep.equal(
                room,
            );
            // The credential object stays as sent: the server fingerprints
            // it to find the live connection, and the worker accepts the hash
            // it was authorized with.
            expect(
                sc.replayStore.events.credentials.values().next().value.object,
            ).to.deep.equal({
                type: "credentials",
                nick: "alice",
                password: "pw",
            });
        });

        it("replays the renamed identity on reconnect", (done) => {
            rename("test-xmpp", "alice", "alice_away");
            socket.on("credentials", (_creds: any, ack: any) => ack({}));

            socket.emit.resetHistory();
            socket.emit("connect");
            socket.emit("schemas", TEST_REGISTRY);

            setTimeout(() => {
                const replayed = socket.emit
                    .getCalls()
                    .filter(
                        (call: any) =>
                            call.args[0] === "credentials" ||
                            call.args[0] === "message",
                    )
                    .map((call: any) => call.args[1]);
                expect(replayed).to.have.length(3);
                for (const payload of replayed) {
                    expect(payload.actor.id).to.equal(
                        "alice_away@irc.example.org",
                    );
                }
                const creds = replayed.find((p: any) => p.type === "credentials");
                expect(creds.object.nick).to.equal("alice");
                done();
            }, 0);
        });

        /**
         * Sends a client-requested nick change and returns the ack the
         * server would invoke for it, plus the application's callback.
         */
        function requestRename(to: string) {
            const callback = sandbox.spy();
            // The fake socket is a plain EventEmitter, so an outgoing emit
            // would also fire the client's own incoming listeners. Capture
            // the outgoing call instead, the way a real socket would.
            let sent: any[] = [];
            const realEmit = socket.emit;
            socket.emit = (...args: any[]) => {
                sent = args;
            };
            try {
                sc.socket.emit(
                    "message",
                    {
                        "@context": sc.contextFor("test-xmpp"),
                        type: "update",
                        actor: { ...alice },
                        object: { type: "address" },
                        target: {
                            type: "person",
                            id: `${to}@irc.example.org`,
                            name: to,
                        },
                    },
                    callback,
                );
            } finally {
                socket.emit = realEmit;
            }
            expect(sent[0]).to.equal("message");
            // The ack the server would send for this job.
            const ack = sent[2];
            expect(ack).to.be.a("function");
            return { ack, callback };
        }

        it("moves replay state when its own nick change is acknowledged", () => {
            // The platform consumes the server's NICK confirmation as the
            // job's completion, so no incoming update arrives for a
            // client-requested rename.
            const { ack, callback } = requestRename("alice_away");
            ack({ type: "update" });

            for (const name of ["credentials", "connect", "join"]) {
                const entry = sc.replayStore.events[name].values().next().value;
                expect(entry.actor.id, name).to.equal(
                    "alice_away@irc.example.org",
                );
            }
            expect(callback.calledOnceWith({ type: "update" })).to.equal(true);
        });

        it("keeps replay state when its own nick change is rejected", () => {
            const { ack, callback } = requestRename("alice_away");
            ack({ error: "Nickname is already in use." });

            for (const name of ["credentials", "connect", "join"]) {
                const entry = sc.replayStore.events[name].values().next().value;
                expect(entry.actor.id, name).to.equal("alice@irc.example.org");
            }
            expect(callback.calledOnce).to.equal(true);
        });

        // With `ackTimeout` set, Socket.IO delivers acks as `(err, result)`.
        it("moves replay state on an error-first success ack", () => {
            const { ack, callback } = requestRename("alice_away");
            ack(null, { type: "update" });

            expect(
                sc.replayStore.events.credentials.values().next().value.actor.id,
            ).to.equal("alice_away@irc.example.org");
            expect(callback.calledOnceWith(null, { type: "update" })).to.equal(
                true,
            );
        });

        it("keeps replay state on an error-first rejection", () => {
            const { ack, callback } = requestRename("alice_away");
            ack(null, { error: "Nickname is already in use." });

            expect(
                sc.replayStore.events.credentials.values().next().value.actor.id,
            ).to.equal("alice@irc.example.org");
            expect(
                callback.calledOnceWith(null, {
                    error: "Nickname is already in use.",
                }),
            ).to.equal(true);
        });

        it("keeps replay state when the ack times out", () => {
            const { ack, callback } = requestRename("alice_away");
            const timeout = new Error("operation has timed out");
            ack(timeout);

            expect(
                sc.replayStore.events.credentials.values().next().value.actor.id,
            ).to.equal("alice@irc.example.org");
            expect(callback.calledOnceWith(timeout)).to.equal(true);
        });

        it("does not follow a rename of a nick it already released", () => {
            // Someone else took alice after this client became alice_away.
            // Their rename must not move this client's state.
            const { ack } = requestRename("alice_away");
            ack({ type: "update" });
            rename("test-xmpp", "alice", "attacker");

            for (const name of ["credentials", "connect", "join"]) {
                const entry = sc.replayStore.events[name].values().next().value;
                expect(entry.actor.id, name).to.equal(
                    "alice_away@irc.example.org",
                );
            }
        });

        it("does not mutate the object the application passed in", () => {
            rename("test-xmpp", "alice", "alice_away");

            expect(credentials.actor.id).to.equal("alice@irc.example.org");
            expect(credentials.object.nick).to.equal("alice");
        });

        it("does not follow a rejected nick change echoed to this session", () => {
            // Another session on the same connection tried to rename and the
            // server refused. The failure is broadcast as the original update
            // plus `error`. This session still holds the old nick.
            socket.emit("message", {
                "@context": sc.contextFor("test-xmpp"),
                type: "update",
                actor: {
                    type: "person",
                    id: "alice@irc.example.org",
                    name: "alice",
                },
                target: {
                    type: "person",
                    id: "alice_away@irc.example.org",
                    name: "alice_away",
                },
                object: { type: "address" },
                error: "Nickname is already in use.",
            });

            for (const name of ["credentials", "connect", "join"]) {
                const entry = sc.replayStore.events[name].values().next().value;
                expect(entry.actor.id, name).to.equal("alice@irc.example.org");
            }
        });

        it("ignores a rename of another user", () => {
            rename("test-xmpp", "bob", "bob_away");

            for (const name of ["credentials", "connect", "join"]) {
                const entry = sc.replayStore.events[name].values().next().value;
                expect(entry.actor.id, name).to.equal("alice@irc.example.org");
            }
            expect(sc.replayStore.events.credentials.values().next().value.object.nick).to.equal(
                "alice",
            );
        });

        it("ignores a rename of the same actor id on another platform", () => {
            rename("dummy", "alice", "alice_away");

            for (const name of ["credentials", "connect", "join"]) {
                const entry = sc.replayStore.events[name].values().next().value;
                expect(entry.actor.id, name).to.equal("alice@irc.example.org");
            }
        });
    });

    describe("replay state follows a disconnect from another session", () => {
        const alice = {
            id: "alice@irc.example.org",
            type: "person",
            name: "alice",
        };

        beforeEach(() => {
            sc.socket.connected = true;
            sc._socket.connected = true;
            socket.emit("schemas", TEST_REGISTRY);
            sandbox.stub(sc, "validateActivity").returns("");
            for (const platform of ["test-xmpp", "dummy"]) {
                sc.socket.emit("message", {
                    "@context": sc.contextFor(platform),
                    type: "connect",
                    actor: { ...alice },
                });
            }
        });

        function disconnected(extra: Record<string, unknown> = {}) {
            socket.emit("message", {
                "@context": sc.contextFor("test-xmpp"),
                type: "disconnect",
                actor: { ...alice },
                object: { type: "disconnect", allSessions: true },
                ...extra,
            });
        }

        it("stops replaying connect for that account only", () => {
            disconnected();

            const stored = [...sc.replayStore.events.connect.values()];
            expect(stored).to.have.length(1);
            expect(stored[0]["@context"]).to.deep.equal(
                sc.contextFor("dummy"),
            );
        });

        it("stops replaying connect when the disconnect names a target", () => {
            disconnected({ target: { ...alice } });

            const stored = [...sc.replayStore.events.connect.values()];
            expect(stored).to.have.length(1);
            expect(stored[0]["@context"]).to.deep.equal(
                sc.contextFor("dummy"),
            );
        });

        it("delivers the disconnect to the application", () => {
            const received = sandbox.spy();
            sc.socket.on("message", received);
            disconnected();
            expect(received.calledOnce).to.equal(true);
            expect(received.firstCall.args[0].type).to.equal("disconnect");
        });

        it("keeps replaying connect after a disconnect that failed", () => {
            disconnected({ error: "disconnect called on uninitialized platform" });
            expect(sc.replayStore.events.connect.size).to.equal(2);
        });
    });

    describe("clearCredentials", () => {
        beforeEach(() => {
            sc.socket.connected = true;
            sc._socket.connected = true;
            socket.emit("schemas", TEST_REGISTRY);
            sandbox.stub(sc, "validateActivity").returns("");
        });

        it("clears stored credentials", () => {
            // Store some credentials
            sc.socket.emit("credentials", {
                actor: { id: "user@example.com" },
                object: { type: "credentials", username: "user", password: "pass" },
            });

            // Verify credentials are stored
            expect(sc.replayStore.events.credentials.size).to.equal(1);

            // Clear credentials
            sc.clearCredentials();

            // Verify credentials are cleared
            expect(sc.replayStore.events.credentials.size).to.equal(0);
        });

        it("clears only the selected platform and actor on a shared client", () => {
            for (const [platform, actorId] of [["dummy", "same@example.com"], ["test-xmpp", "same@example.com"], ["dummy", "other@example.com"]]) {
                sc.replayStore.recordCredentials({
                    "@context": sc.contextFor(platform), type: "credentials",
                    actor: { id: actorId, type: "person" },
                    object: { type: "credentials", password: "test-password" },
                });
                sc.replayStore.recordMessage({ "@context": sc.contextFor(platform), type: "connect", actor: { id: actorId, type: "person" } });
                sc.replayStore.recordMessage({ "@context": sc.contextFor(platform), type: "join", actor: { id: actorId, type: "person" }, target: { id: "room", type: "room" } });
            }
            sc.clearCredentials({ platform: "dummy", actorId: "same@example.com" });
            const remaining = [...sc.replayStore.events.credentials.values()];
            expect(remaining).to.have.length(2);
            expect(remaining.map(entry => [resolvePlatformId(entry), entry.actor.id])).to.deep.equal([["test-xmpp", "same@example.com"], ["dummy", "other@example.com"]]);
            for (const kind of ["connect", "join"]) {
                expect([...sc.replayStore.events[kind].values()].map(entry => [resolvePlatformId(entry), entry.actor.id])).to.deep.equal([["test-xmpp", "same@example.com"], ["dummy", "other@example.com"]]);
            }
            sc.clearCredentials({ platform: "dummy", actorId: "not-connected@example.com" });
            expect(sc.replayStore.events.credentials.size).to.equal(2);
            sc.clearCredentials();
            expect(sc.replayStore.events.credentials.size).to.equal(0);
        });

        it("cancels only matching queued credentials before initialization", () => {
            const wire = Object.assign(new EventEmitter(), { connected: false });
            const client = new SockethubClient(wire as never);
            sandbox.stub(client, "validateActivity").returns("");
            const credentials: ActivityStream[] = [];
            const messages: ActivityStream[] = [];
            wire.on("credentials", entry => credentials.push(entry));
            wire.on("message", entry => messages.push(entry));
            const cancelled = sandbox.spy();
            for (const [platform, actorId] of [["dummy", "same@example.com"], ["test-xmpp", "same@example.com"], ["dummy", "other@example.com"]]) {
                client.socket.emit("credentials", {
                    "@context": buildCanonicalContext(`https://sockethub.org/ns/context/platform/${platform}/v1.jsonld`),
                    type: "credentials", actor: actorId,
                    object: { type: "credentials", password: "test-password" },
                }, platform === "dummy" && actorId === "same@example.com" ? cancelled : undefined);
            }
            client.socket.emit("message", { "@context": buildCanonicalContext("https://sockethub.org/ns/context/platform/dummy/v1.jsonld"), type: "echo", actor: { id: "other@example.com", type: "person" } });
            client.clearCredentials({ platform: "dummy", actorId: "same@example.com" });
            expect(cancelled.callCount).to.equal(1);
            expect(cancelled.firstCall.args[0].error).to.contain("cancelled");
            wire.connected = true;
            wire.emit("schemas", TEST_REGISTRY);
            expect(credentials.map(entry => [platformIdFromContext(entry["@context"]), entry.actor.id])).to.deep.equal([["test-xmpp", "same@example.com"], ["dummy", "other@example.com"]]);
            expect(messages).to.have.length(1);
            wire.emit("connect"); wire.emit("schemas", TEST_REGISTRY);
            expect(credentials.every(entry => platformIdFromContext(entry["@context"]) !== "dummy" || entry.actor.id !== "same@example.com")).to.equal(true);
            expect(cancelled.callCount).to.equal(1);
        });

        it("cancels queued credentials with a registered noncanonical context cleared before schemas arrive", () => {
            // Context URL unseen by the shared registry until this test's schemas event.
            const dummyUrl = "https://example.com/context/platform/dummy/v2.jsonld";
            const registry = {
                ...TEST_REGISTRY,
                platforms: TEST_REGISTRY.platforms.map((p) =>
                    p.id === "dummy" ? { ...p, contextUrl: dummyUrl, contextVersion: "2" } : p,
                ),
            };
            const wire = Object.assign(new EventEmitter(), { connected: false });
            const client = new SockethubClient(wire as never);
            sandbox.stub(client, "validateActivity").returns("");
            const sent: ActivityStream[] = [];
            wire.on("credentials", (entry) => sent.push(entry));
            const cancelled = sandbox.spy();
            const creds = (url: string) => ({
                "@context": buildCanonicalContext(url),
                type: "credentials",
                actor: "same@example.com",
                object: { type: "credentials", password: "p" },
            });
            client.socket.emit("credentials", creds(dummyUrl), cancelled);
            client.socket.emit("credentials", creds(TEST_REGISTRY.platforms[0].contextUrl));
            client.clearCredentials({ platform: "dummy", actorId: "same@example.com" });
            // re-queued after the clear: must survive
            client.socket.emit("credentials", creds(dummyUrl));
            expect(cancelled.callCount).to.equal(0);
            wire.connected = true;
            wire.emit("schemas", registry);
            expect(cancelled.callCount).to.equal(1);
            expect(cancelled.firstCall.args[0].error).to.contain("cancelled");
            expect(sent.map((entry) => [resolvePlatformId(entry), entry.actor.id])).to.deep.equal([
                ["test-xmpp", "same@example.com"],
                ["dummy", "same@example.com"],
            ]);
        });

        it("honours clearCredentials called from a cancellation callback during flush", () => {
            // First credential uses a context only registered by this test's
            // schemas event, so its scoped clear is deferred to the flush.
            const dummyUrl = "https://example.com/context/platform/dummy/v3.jsonld";
            const registry = {
                ...TEST_REGISTRY,
                platforms: TEST_REGISTRY.platforms.map((p) =>
                    p.id === "dummy" ? { ...p, contextUrl: dummyUrl, contextVersion: "3" } : p,
                ),
            };
            const wire = Object.assign(new EventEmitter(), { connected: false });
            const client = new SockethubClient(wire as never);
            sandbox.stub(client, "validateActivity").returns("");
            const sent = sandbox.spy();
            wire.on("credentials", sent);
            const creds = (url: string, actor: string) => ({
                "@context": buildCanonicalContext(url),
                type: "credentials",
                actor,
                object: { type: "credentials", password: "p" },
            });
            const secondCancelled = sandbox.spy();
            client.socket.emit("credentials", creds(dummyUrl, "first@example.com"), () => {
                client.clearCredentials({ platform: "dummy", actorId: "second@example.com" });
            });
            client.socket.emit("credentials", creds(dummyUrl, "second@example.com"), secondCancelled);
            client.socket.emit("credentials", creds(dummyUrl, "third@example.com"));
            client.clearCredentials({ platform: "dummy", actorId: "first@example.com" });
            wire.connected = true;
            wire.emit("schemas", registry);
            expect(secondCancelled.callCount).to.equal(1);
            expect(sent.callCount).to.equal(1);
            expect(sent.firstCall.args[0].actor.id).to.equal("third@example.com");
        });

        it("cancels all queued credentials without a scope and reports client_error without an ack", () => {
            const wire = Object.assign(new EventEmitter(), { connected: false });
            const client = new SockethubClient(wire as never);
            sandbox.stub(client, "validateActivity").returns("");
            const cancelled = sandbox.spy();
            const errorEvent = sandbox.spy();
            const sent = sandbox.spy();
            client.socket.on("client_error", errorEvent);
            wire.on("credentials", sent);
            client.socket.emit("credentials", { actor: { id: "first" }, object: { type: "credentials" } }, cancelled);
            client.socket.emit("credentials", { actor: { id: "second" }, object: { type: "credentials" } });
            client.clearCredentials();
            expect(cancelled.callCount).to.equal(1);
            expect(errorEvent.callCount).to.equal(1);
            expect(errorEvent.firstCall.args[0].error).to.contain("cancelled");
            wire.connected = true; wire.emit("schemas", TEST_REGISTRY);
            expect(sent.callCount).to.equal(0);
        });

        it("prevents credential replay after clearing", (done) => {
            // Store credentials
            sc.socket.emit("credentials", {
                actor: { id: "user@example.com" },
                object: { type: "credentials", username: "user", password: "pass" },
            });

            // Clear credentials
            sc.clearCredentials();

            // Trigger reconnect
            let replayAttempts = 0;
            socket.on("credentials", () => {
                replayAttempts++;
            });

            socket.emit("connect");
            socket.emit("schemas", TEST_REGISTRY);

            setTimeout(() => {
                // No credentials should have been replayed
                expect(replayAttempts).to.equal(0);
                done();
            }, 10);
        });
    });
});

describe("SockethubClient validation option", () => {
    function makeClient(options: SockethubClientOptions): SockethubClient {
        const socket = new EventEmitter() as unknown as ConstructorParameters<
            typeof SockethubClient
        >[0];
        (socket as { connected: boolean }).connected = false;
        return new SockethubClient(socket, options);
    }

    it('skips validation when validation is "off"', () => {
        const client = makeClient({ validation: "off" });
        expect(
            client.validateActivity({
                type: "send",
                actor: { id: "x", type: "person" },
            } as never),
        ).to.equal("");
    });

    it('defaults to "auto" validation', () => {
        const client = makeClient({});
        const options = (
            client as unknown as { options: { validation: string } }
        ).options;
        expect(options.validation).to.equal("auto");
    });
});
