import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { TLSSocket } from "node:tls";
import type { EventEmitter } from "node:events";
import sinon from "sinon";
import { buildCanonicalContext } from "@sockethub/schemas";

import XMPP, { setTlsServername } from "./index.js";
import { PlatformSchema } from "./schema.js";
import {
    CAPS_HASH,
    CAPS_NS,
    CAPS_NODE,
    CAPS_VER,
} from "./caps.js";
import type { XmppClientInstance, XmppClientOptions, XmppElement } from "@xmpp/client";
import { client, xml } from "@xmpp/client";
import parse from "@xmpp/xml/lib/parse.js";

const actor = {
    type: "person",
    id: "testingham@jabber.net",
    name: "testing ham",
};

const credentials = {
    actor: actor,
    object: {
        type: "credentials",
        userAddress: "testingham@jabber.net",
        password: "foobar",
        resource: "home",
    },
};

const target = {
    mrfoobar: {
        type: "person",
        id: "mrfoobar@jabber.net",
        name: "Mr FooBar",
    },
    partyroom: {
        type: "room",
        id: "partyroom@jabber.net",
    },
    roomuser: {
        type: "room",
        id: "partyroom@jabber.net/ms tut",
    },
};

const XMPP_CONTEXT = buildCanonicalContext(PlatformSchema.contextUrl);

const job = {
    connect: {
        "@context": XMPP_CONTEXT,
        type: "connect",
        actor: {
            id: "slvrbckt@jabber.net/Home",
            type: "person",
            name: "Nick Jennings",
            userName: "slvrbckt",
        },
    },
    join: {
        actor: actor,
        object: {
            type: "update",
            name: "Frank",
        },
        target: target.partyroom,
    },
    leave: {
        actor: actor,
        target: target.partyroom,
    },
    send: {
        chat: {
            actor: actor,
            object: {
                type: "message",
                id: "hc-1234abcd",
                content: "hello",
            },
            target: target.mrfoobar,
        },
        groupchat: {
            actor: actor,
            object: {
                type: "message",
                id: "hc-1234abcd",
                content: "hi all",
            },
            target: target.roomuser,
        },
        correction: {
            actor: actor,
            object: {
                type: "message",
                id: "hc-1234abcd",
                content: "hi yall",
                "xmpp:replace": { id: "hc-234bcde" },
            },
            target: target.roomuser,
        },
    },
    update: {
        presenceOnline: {
            actor: actor,
            object: {
                type: "presence",
                presence: "online",
                content: "ready to chat",
            },
        },
        presenceUnavailable: {
            actor: actor,
            object: {
                type: "presence",
                presence: "away",
                content: "eating popcorn",
            },
        },
        presenceOffline: {
            actor: actor,
            object: {
                type: "presence",
                presence: "offline",
                content: "",
            },
        },
    },
    "request-friend": {
        actor: actor,
        target: target.mrfoobar,
    },
    "remove-friend": {
        actor: actor,
        target: target.mrfoobar,
    },
    "make-friend": {
        actor: actor,
        target: target.mrfoobar,
    },
    query: {
        actor: actor,
        target: target.partyroom,
        object: {
            type: "attendance",
        },
    },
    queryRoomInfo: {
        actor: actor,
        target: target.partyroom,
        object: {
            type: "room-info",
        },
    },
    queryServerInfo: {
        actor: actor,
        object: {
            type: "server-info",
        },
    },
    queryDisplayed: {
        actor: actor,
        object: {
            type: "displayed",
        },
    },
    queryMam: {
        actor: actor,
        target: target.partyroom,
        object: {
            type: "mam",
            max: 20,
            before: "arch-xyz",
        },
    },
    queryMamPerson: {
        actor: actor,
        target: target.mrfoobar,
        object: {
            type: "mam",
        },
    },
    queryMamLatest: {
        actor: actor,
        target: target.partyroom,
        object: {
            type: "mam",
            before: true,
        },
    },
};

/** A stanza built by {@link fakeXmlPlatform}'s `__xml`, as a plain object. */
interface FakeElement {
    name: string;
    attrs?: Record<string, string | undefined>;
    children: Array<FakeElement | string>;
}

function child(element: FakeElement, name: string): FakeElement {
    const found = element.children.find(
        (c): c is FakeElement => typeof c !== "string" && c.name === name,
    );
    if (!found) {
        throw new Error(`no <${name}> child`);
    }
    return found;
}

/**
 * A platform for `actor` whose `__xml` builds plain {@link FakeElement}s, so a
 * test can walk the stanzas it sends. The caller attaches a fake `__client`.
 */
function fakeXmlPlatform(): XMPP {
    const xmlFake = sinon.fake(
        (
            name: string,
            attrs?: Record<string, string | undefined>,
            ...children: unknown[]
        ) => ({ name, attrs, children }) as unknown as FakeElement,
    );

    class TestXMPP extends XMPP {
        protected createXml(): void {
            this.__xml = xmlFake as unknown as typeof this.__xml;
        }
    }

    const instance = new TestXMPP({
        id: actor.id,
        log: {
            debug: sinon.fake(),
            error: sinon.fake(),
            warn: sinon.fake(),
            info: sinon.fake(),
        },
        sendToClient: sinon.fake(),
        updateActor: sinon.fake.resolves(),
    });
    instance.__bareJid = actor.id;
    return instance;
}

describe("setTlsServername", () => {
    const makeClient = () => {
        class Tls {
            socketParameters(service: string) {
                return service.startsWith("xmpps:") ? { host: "1.2.3.4", port: 5223 } : undefined;
            }
        }
        class Ws {
            socketParameters(service: string) {
                return service.startsWith("ws") ? service : undefined;
            }
        }
        return { client: { transports: [Tls, Ws] } as unknown as XmppClientInstance, Tls, Ws };
    };

    it("sets servername to the JID domain on object params, both call paths", () => {
        const { client, Tls } = makeClient();
        setTlsServername(client, "example.org");
        setTlsServername(client, "example.org"); // idempotent
        expect(Tls.prototype.socketParameters("xmpps://1.2.3.4:5223")).toEqual({
            host: "1.2.3.4",
            port: 5223,
            servername: "example.org",
        });
        expect(Tls.prototype.socketParameters("xmpp://1.2.3.4")).toBeUndefined();
    });

    it("updates the servername when a later connection uses a different domain", () => {
        const { client, Tls } = makeClient();
        setTlsServername(client, "first.example.org");
        setTlsServername(client, "second.example.org");
        expect(Tls.prototype.socketParameters("xmpps://1.2.3.4:5223")).toEqual({
            host: "1.2.3.4",
            port: 5223,
            servername: "second.example.org",
        });
    });

    it("stops sending servername after an IP-literal domain", () => {
        const { client, Tls } = makeClient();
        setTlsServername(client, "example.org");
        setTlsServername(client, "10.0.0.5");
        expect(Tls.prototype.socketParameters("xmpps://10.0.0.5")).toEqual({
            host: "1.2.3.4",
            port: 5223,
        });
    });

    it("leaves string params (websocket) untouched", () => {
        const { client, Ws } = makeClient();
        setTlsServername(client, "example.org");
        expect(Ws.prototype.socketParameters("wss://example.org/ws")).toBe("wss://example.org/ws");
    });

    it("skips IP-literal domains", () => {
        const { client, Tls } = makeClient();
        setTlsServername(client, "10.0.0.5");
        expect(Tls.prototype.socketParameters("xmpps://10.0.0.5")).toEqual({ host: "1.2.3.4", port: 5223 });
    });
});

describe("XMPP", () => {
    let clientFake: ReturnType<typeof sinon.fake>;
    let xmlFake: ReturnType<typeof sinon.fake>;
    let clientObjectFake: Partial<XmppClientInstance> & { on: ReturnType<typeof sinon.fake>; start: ReturnType<typeof sinon.fake>; send: ReturnType<typeof sinon.fake>; stop: ReturnType<typeof sinon.fake>; join: ReturnType<typeof sinon.fake>; removeAllListeners: ReturnType<typeof sinon.fake> };
    let xp: XMPP;

    beforeEach(() => {
        clientObjectFake = {
            on: sinon.fake(),
            listeners: sinon.fake.returns([]),
            removeListener: sinon.fake(),
            start: sinon.fake.resolves(),
            send: sinon.fake.resolves(),
            join: sinon.fake.resolves(),
            stop: sinon.fake.resolves(),
            removeAllListeners: sinon.fake(),
            hook: sinon.fake(),
        };
        clientFake = sinon.stub().returns(clientObjectFake);

        const mockXmlElement: Partial<XmppElement> & { c: ReturnType<typeof sinon.fake>; getChild: ReturnType<typeof sinon.fake> } = {
            name: "presence",
            attrs: {},
            children: [],
            c: sinon.fake.returns({
                name: "x",
                attrs: { xmlns: "http://jabber.org/protocol/muc" },
                parent: null,
            }),
            getChild: sinon.fake((name: string, xmlns?: string) => {
                if (name === "x" && xmlns === "http://jabber.org/protocol/muc") {
                    return { attrs: { xmlns: "http://jabber.org/protocol/muc" } };
                }
                return null;
            }),
        };

        xmlFake = sinon.fake((elementName: string) => {
            if (elementName === "presence") {
                return mockXmlElement;
            }
            return undefined;
        });

        class TestXMPP extends XMPP {
            protected createClient(): void {
                this.__clientConstructor = clientFake as unknown as typeof this.__clientConstructor;
            }
            protected createXml(): void {
                this.__xml = xmlFake as unknown as typeof this.__xml;
            }
        }

        xp = new TestXMPP({
            id: actor.id,
            log: {
                error: sinon.fake(),
                warn: sinon.fake(),
                info: sinon.fake(),
                debug: sinon.fake(),
            },
            sendToClient: sinon.fake(),
            updateActor: sinon.fake.resolves(),
        });
    });

    afterEach(() => {
        sinon.restore();
    });

    describe("Successful initialization", () => {
        it("works as intended", (done) => {
            xp.connect(job.connect, credentials as never, () => {
                sinon.assert.calledOnce(clientFake);
                expect(xp.__client!.on).toBeDefined();
                expect(xp.__client!.start).toBeDefined();
                expect(xp.__client!.send).toBeDefined();
                expect((xp.__client!.send as ReturnType<typeof sinon.fake>).callCount).toEqual(0);
                sinon.assert.calledOnce(clientObjectFake.start);
                sinon.assert.notCalled(xp.sendToClient as ReturnType<typeof sinon.fake>);
                done();
            });
        });

        it("records the bare JID from credentials, then from the bound address", (done) => {
            xp.connect(job.connect, credentials as never, () => {
                expect(xp.__bareJid).toEqual("testingham@jabber.net");
                const online = clientObjectFake.on
                    .getCalls()
                    .find((c) => c.args[0] === "online")!.args[1];
                online({ toString: () => "Testingham@jabber.net/bound" });
                expect(xp.__bareJid).toEqual("Testingham@jabber.net");
                expect(xp.__boundJid).toEqual("Testingham@jabber.net/bound");
                done();
            });
        });

        it("emits a connect activity only on a reconnect, not the initial online", (done) => {
            xp.connect(job.connect, credentials as never, () => {
                const online = clientObjectFake.on
                    .getCalls()
                    .find((c) => c.args[0] === "online")!.args[1];
                const sent = xp.sendToClient as ReturnType<typeof sinon.fake>;
                const onlineActivity = () =>
                    sent
                        .getCalls()
                        .find((c) => c.args[0]?.object?.status === "online");

                online({ toString: () => "testingham@jabber.net/one" });
                expect(onlineActivity()).toBeUndefined();

                online({ toString: () => "testingham@jabber.net/two" });
                const call = onlineActivity();
                expect(call).toBeDefined();
                expect(call?.args[0].type).toEqual("connect");
                expect(call?.args[0].object.type).toEqual("connect");
                expect(call?.args[0].actor.id).toEqual("testingham@jabber.net");
                done();
            });
        });

        it("settles pending displayed and account IQs when a fresh session comes online", (done) => {
            xp.connect(job.connect, credentials as never, async () => {
                const online = clientObjectFake.on
                    .getCalls()
                    .find((c) => c.args[0] === "online")!.args[1];
                online({ toString: () => "testingham@jabber.net/one" });

                await new Promise<void>((resolve) =>
                    xp.query(job.queryServerInfo as never, () => resolve()),
                );
                const publishDone = sinon.fake();
                xp.update(
                    {
                        actor,
                        target: { id: "mrfoobar@jabber.net", type: "person" },
                        object: {
                            type: "displayed",
                            stanzaId: "sid-reconnect",
                            publishOptions: true,
                        },
                    } as never,
                    publishDone,
                );
                expect(xp.__accountQueries.size).toEqual(1);
                expect(xp.__displayedPublishes.size).toEqual(1);

                // A new session: replies to the old one's IQs can't arrive.
                online({ toString: () => "testingham@jabber.net/two" });
                expect(xp.__accountQueries.size).toEqual(0);
                expect(xp.__displayedPublishes.size).toEqual(0);
                sinon.assert.calledOnceWithExactly(publishDone, "disconnected");
                const sent = xp.sendToClient as ReturnType<typeof sinon.fake>;
                const completion = sent
                    .getCalls()
                    .find((c) => c.args[0]?.object?.type === "server-info");
                expect(String(completion?.args[0].error)).toContain(
                    "interrupted by a reconnect",
                );
                done();
            });
        });

        it("re-enables carbons on reconnect when previously enabled, and not otherwise", (done) => {
            xp.connect(job.connect, credentials as never, () => {
                const online = clientObjectFake.on
                    .getCalls()
                    .find((c) => c.args[0] === "online")!.args[1];
                const stanza = clientObjectFake.on
                    .getCalls()
                    .find((c) => c.args[0] === "stanza")!.args[1];
                online({ toString: () => "testingham@jabber.net/one" });

                // Reconnect before carbons were enabled: no carbons enable IQ sent.
                clientObjectFake.send.resetHistory();
                xmlFake.resetHistory();
                online({ toString: () => "testingham@jabber.net/two" });
                const enableCallsBefore = xmlFake
                    .getCalls()
                    .filter(
                        (c) =>
                            c.args[0] === "enable" &&
                            c.args[1]?.xmlns === "urn:xmpp:carbons:2",
                    );
                expect(enableCallsBefore.length).toEqual(0);

                // Enable carbons and confirm with server result IQ.
                const enableDone = sinon.fake();
                xp.update(
                    {
                        actor,
                        object: { type: "carbons", enabled: true },
                    } as never,
                    enableDone,
                );
                const [iqId] = Array.from(xp.__carbonsRequests.keys());
                expect(iqId?.startsWith("carbons_")).toBe(true);
                sinon.assert.calledWith(xmlFake, "enable", {
                    xmlns: "urn:xmpp:carbons:2",
                });
                stanza(
                    parse(
                        `<iq to="testingham@jabber.net/two" type="result" id="${iqId}"/>`,
                    ),
                );
                sinon.assert.calledOnceWithExactly(enableDone, undefined);

                // Reconnect after carbons were enabled: sends <enable/> again.
                xmlFake.resetHistory();
                online({ toString: () => "testingham@jabber.net/three" });
                sinon.assert.calledWith(xmlFake, "enable", {
                    xmlns: "urn:xmpp:carbons:2",
                });
                const [reEnableId] = Array.from(xp.__carbonsRequests.keys());
                expect(reEnableId?.startsWith("carbons_")).toBe(true);
                stanza(
                    parse(
                        `<iq to="testingham@jabber.net/three" type="result" id="${reEnableId}"/>`,
                    ),
                );
                expect(xp.__carbonsRequests.size).toEqual(0);

                // Disable carbons and verify error/result handling + no re-enable on reconnect.
                const failDone = sinon.fake();
                xp.update(
                    {
                        actor,
                        object: { type: "carbons", enabled: false },
                    } as never,
                    failDone,
                );
                const [failId] = Array.from(xp.__carbonsRequests.keys());
                sinon.assert.calledWith(xmlFake, "disable", {
                    xmlns: "urn:xmpp:carbons:2",
                });
                stanza(
                    parse(
                        `<iq to="testingham@jabber.net/three" type="error" id="${failId}"><error type="cancel"><service-unavailable xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error></iq>`,
                    ),
                );
                sinon.assert.calledOnce(failDone);
                expect(String(failDone.getCall(0).args[0])).toContain(
                    "service-unavailable",
                );

                // Now succeed disabling carbons.
                const disableDone = sinon.fake();
                xp.update(
                    {
                        actor,
                        object: { type: "carbons", enabled: false },
                    } as never,
                    disableDone,
                );
                const [disableId] = Array.from(xp.__carbonsRequests.keys());
                stanza(
                    parse(
                        `<iq to="testingham@jabber.net/three" type="result" id="${disableId}"/>`,
                    ),
                );
                sinon.assert.calledOnceWithExactly(disableDone, undefined);

                // Reconnect after disabling: must NOT send <enable/>.
                xmlFake.resetHistory();
                online({ toString: () => "testingham@jabber.net/four" });
                const enableCallsAfterDisable = xmlFake
                    .getCalls()
                    .filter((c) => c.args[0] === "enable");
                expect(enableCallsAfterDisable.length).toEqual(0);
                done();
            });
        });

        it("notifies client when reconnect carbons restoration fails while active, but suppresses notification on cleanup", (done) => {
            xp.connect(job.connect, credentials as never, () => {
                const sent = xp.sendToClient as ReturnType<typeof sinon.fake>;
                const online = clientObjectFake.on
                    .getCalls()
                    .find((c) => c.args[0] === "online")!.args[1];
                const stanza = clientObjectFake.on
                    .getCalls()
                    .find((c) => c.args[0] === "stanza")!.args[1];
                online({ toString: () => "testingham@jabber.net/one" });

                // Enable carbons and confirm with server result IQ.
                const enableDone = sinon.fake();
                xp.update(
                    {
                        actor,
                        object: { type: "carbons", enabled: true },
                    } as never,
                    enableDone,
                );
                const [iqId] = Array.from(xp.__carbonsRequests.keys());
                stanza(
                    parse(
                        `<iq to="testingham@jabber.net/one" type="result" id="${iqId}"/>`,
                    ),
                );
                sinon.assert.calledOnceWithExactly(enableDone, undefined);

                // Reconnect triggers automatic re-enable; IQ error notifies the client.
                sent.resetHistory();
                online({ toString: () => "testingham@jabber.net/two" });
                const [reEnableId] = Array.from(xp.__carbonsRequests.keys());
                expect(reEnableId?.startsWith("carbons_")).toBe(true);
                stanza(
                    parse(
                        `<iq to="testingham@jabber.net/two" type="error" id="${reEnableId}"><error type="cancel"><service-unavailable xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error></iq>`,
                    ),
                );
                const errorEvents = sent
                    .getCalls()
                    .map((c) => c.args[0])
                    .filter((msg) => msg?.type === "error");
                expect(errorEvents.length).toEqual(1);
                expect(errorEvents[0].actor?.id).toEqual(
                    "testingham@jabber.net",
                );
                expect(errorEvents[0].target?.id).toEqual(
                    "testingham@jabber.net",
                );
                expect(String(errorEvents[0].error)).toContain(
                    "service-unavailable",
                );

                // A later reconnect retries; intentional cleanup suppresses any error notification.
                sent.resetHistory();
                online({ toString: () => "testingham@jabber.net/three" });
                expect(xp.__carbonsRequests.size).toEqual(1);
                sent.resetHistory();

                xp.cleanup(() => {
                    expect(xp.__carbonsRequests.size).toEqual(0);
                    const cleanupErrors = sent
                        .getCalls()
                        .map((c) => c.args[0])
                        .filter((msg) => msg?.type === "error");
                    expect(cleanupErrors.length).toEqual(0);
                    done();
                });
            });
        });

        it("settles user-initiated carbons update jobs with disconnected on cleanup", (done) => {
            xp.connect(job.connect, credentials as never, () => {
                const online = clientObjectFake.on
                    .getCalls()
                    .find((c) => c.args[0] === "online")!.args[1];
                online({ toString: () => "testingham@jabber.net/one" });

                const updateDone = sinon.fake();
                xp.update(
                    {
                        actor,
                        object: { type: "carbons", enabled: true },
                    } as never,
                    updateDone,
                );
                expect(xp.__carbonsRequests.size).toEqual(1);

                xp.cleanup(() => {
                    sinon.assert.calledOnceWithExactly(
                        updateDone,
                        "disconnected",
                    );
                    expect(xp.__carbonsRequests.size).toEqual(0);
                    done();
                });
            });
        });
    });

    describe("Encrypted authentication", () => {
        const refusal = "refusing to authenticate over an unencrypted XMPP stream";
        const mechanisms = ["SCRAM-SHA-1", "PLAIN", "ANONYMOUS"];

        async function authentication() {
            await new Promise<void>((resolve) => {
                xp.connect(job.connect, credentials as never, () => resolve());
            });
            const options = clientFake.firstCall.args[0] as XmppClientOptions;
            expect(options).not.toHaveProperty("username");
            expect(options).not.toHaveProperty("password");
            expect(options).not.toHaveProperty("tls");
            return options.credentials;
        }

        it("rejects missing and plaintext transports before sending credentials", async () => {
            const authenticate = await authentication();
            const send = sinon.fake.resolves();
            for (const socket of [undefined, { writable: true }, { writable: true, url: "ws://localhost/xmpp" }]) {
                clientObjectFake.socket = socket;
                await expect(authenticate(send, mechanisms)).rejects.toThrow(refusal);
            }
            sinon.assert.notCalled(send);
        });

        it("accepts direct TLS and STARTTLS and rechecks the socket on reconnect", async () => {
            const authenticate = await authentication();
            const send = sinon.fake.resolves();
            const tls = new TLSSocket();
            try {
                for (const socket of [tls, { writable: true, socket: tls }]) {
                    clientObjectFake.socket = socket;
                    await authenticate(send, mechanisms);
                }
                sinon.assert.calledTwice(send);
                sinon.assert.alwaysCalledWithExactly(send, {
                    username: "testingham",
                    password: "foobar",
                }, "SCRAM-SHA-1");
                clientObjectFake.socket = { writable: true };
                await expect(authenticate(send, mechanisms)).rejects.toThrow(refusal);
                sinon.assert.calledTwice(send);
            } finally {
                tls.destroy();
            }
        });

        it("does not trust a secure replacement when an older client authenticates", async () => {
            const authenticateOld = await authentication();
            clientObjectFake.socket = { writable: true };
            const replacement = {
                ...clientObjectFake,
                socket: { writable: true, url: "wss://jabber.net/xmpp" },
            };
            (clientFake as sinon.SinonStub).onSecondCall().returns(replacement);
            await new Promise<void>((resolve) => {
                xp.connect(job.connect, credentials as never, () => resolve());
            });
            expect(xp.__client).toBe(replacement);

            const send = sinon.fake.resolves();
            await expect(authenticateOld(send, mechanisms)).rejects.toThrow(refusal);
            sinon.assert.notCalled(send);

            const options = clientFake.secondCall.args[0] as XmppClientOptions;
            await options.credentials(send, mechanisms);
            sinon.assert.calledOnce(send);
        });

        it("detaches interrupted SASL exchanges before a plaintext reconnect can challenge them", async () => {
            let authSent!: () => void;
            const firstAuth = new Promise<void>((resolve) => { authSent = resolve; });
            const send = sinon.fake((element: XmppElement) => {
                if (element.name === "auth") authSent();
                return Promise.resolve();
            });
            (clientFake as sinon.SinonStub).callsFake((options: XmppClientOptions) => {
                const instance = client(options) as XmppClientInstance & {
                    reconnect: { stop(): void };
                };
                instance.reconnect.stop();
                instance.start = sinon.fake.resolves();
                instance.stop = sinon.fake.resolves();
                instance.send = send;
                instance.socket = { writable: true, url: "wss://jabber.net/xmpp" };
                return instance;
            });
            await authentication();
            const instance = xp.__client! as XmppClientInstance & EventEmitter;
            const namespace = "urn:ietf:params:xml:ns:xmpp-sasl";
            const unrelatedListener = sinon.fake();
            instance.on("nonza", unrelatedListener);
            const existingListeners = instance.listenerCount("nonza");
            const authFailed = new Promise<Error>((resolve) => instance.once("error", resolve));
            instance.emit("element", xml("features", { xmlns: "http://etherx.jabber.org/streams" },
                xml("mechanisms", { xmlns: namespace }, xml("mechanism", {}, "PLAIN"))));
            await firstAuth;
            expect(instance.listenerCount("nonza")).toBe(existingListeners + 1);
            expect(send.firstCall.args[0].name).toBe("auth");

            instance.socket = { writable: true };
            instance.emit("disconnect");
            instance.emit("nonza", xml("challenge", { xmlns: namespace }, ""));
            expect(send.getCalls().some((call) => call.args[0].name === "response")).toBe(false);
            expect(instance.listenerCount("nonza")).toBe(existingListeners);
            sinon.assert.calledOnce(unrelatedListener);
            expect((await authFailed).message).toContain("authentication interrupted");
            expect(xp.__client).toBe(instance);
            expect(xp.isInitialized()).toBe(true);
            sinon.assert.notCalled(instance.stop as sinon.SinonSpy);
            expect((xp.sendToClient as sinon.SinonSpy).getCalls().some(
                (call) => call.args[0].object?.status === "reconnecting",
            )).toBe(true);
        });

        it("uses the server's preferred mechanism but never ANONYMOUS", async () => {
            const authenticate = await authentication();
            clientObjectFake.socket = { writable: true, url: "wss://jabber.net/xmpp" };
            const send = sinon.fake.resolves();
            await authenticate(send, ["PLAIN", "ANONYMOUS"]);
            sinon.assert.calledOnceWithExactly(send, {
                username: "testingham",
                password: "foobar",
            }, "PLAIN");
            await expect(authenticate(send, ["ANONYMOUS"])).rejects.toThrow(
                "no supported SASL mechanism",
            );
            sinon.assert.calledOnce(send);
        });

        it("does not request a FAST token when the server offers one", async () => {
            const sent: XmppElement[] = [];
            (clientFake as sinon.SinonStub).callsFake((options: XmppClientOptions) => {
                const instance = client(options) as XmppClientInstance & {
                    reconnect: { stop(): void };
                };
                instance.reconnect.stop();
                instance.start = sinon.fake.resolves();
                instance.stop = sinon.fake.resolves();
                instance.send = sinon.fake((element: XmppElement) => {
                    sent.push(element);
                    return Promise.resolve();
                });
                instance.socket = { writable: true, url: "wss://jabber.net/xmpp" };
                return instance;
            });
            await authentication();
            const instance = xp.__client! as XmppClientInstance & EventEmitter;
            instance.emit("element", xml("features", { xmlns: "http://etherx.jabber.org/streams" },
                xml("authentication", { xmlns: "urn:xmpp:sasl:2" },
                    xml("mechanism", {}, "PLAIN"),
                    xml("inline", {},
                        xml("fast", { xmlns: "urn:xmpp:fast:0" },
                            xml("mechanism", {}, "HT-SHA-256-NONE"))))));
            await new Promise((resolve) => setTimeout(resolve, 10));
            const request = sent.find((element) => element.name === "authenticate");
            expect(request?.attrs.mechanism).toBe("PLAIN");
            expect(request?.toString()).not.toContain("urn:xmpp:fast:0");

            // A token the server sends anyway is not kept.
            instance.emit("nonza", xml("success", { xmlns: "urn:xmpp:sasl:2" },
                xml("authorization-identifier", {}, "testingham@jabber.net"),
                xml("token", {
                    xmlns: "urn:xmpp:fast:0",
                    token: "unrequested",
                    expiry: "2099-01-01T00:00:00Z",
                })));
            await new Promise((resolve) => setTimeout(resolve, 10));
            const { fast } = instance as unknown as { fast: { fetchToken(): Promise<unknown> } };
            expect(await fast.fetchToken()).toBeUndefined();
        });

        it("accepts a secure WebSocket transport", async () => {
            const authenticate = await authentication();
            clientObjectFake.socket = { writable: true, url: "wss://jabber.net/xmpp" };
            const send = sinon.fake.resolves();
            await authenticate(send, mechanisms);
            sinon.assert.calledOnce(send);
            const onDisconnect = (clientObjectFake.on as sinon.SinonSpy).getCalls()
                .find((call) => call.args[0] === "disconnect")!.args[1];
            sinon.assert.calledWithExactly(clientObjectFake.removeListener as sinon.SinonSpy,
                "disconnect", onDisconnect);
        });

        it("propagates authentication failures", async () => {
            const authenticate = await authentication();
            clientObjectFake.socket = { writable: true, url: "wss://jabber.net/xmpp" };
            await expect(authenticate(sinon.fake.rejects(new Error("not-authorized")), mechanisms))
                .rejects.toThrow("not-authorized");
            const onDisconnect = (clientObjectFake.on as sinon.SinonSpy).getCalls()
                .find((call) => call.args[0] === "disconnect")!.args[1];
            sinon.assert.calledWithExactly(clientObjectFake.removeListener as sinon.SinonSpy,
                "disconnect", onDisconnect);
        });
    });

    describe("Bad initialization", () => {
        it("returns the existing __client object", (done) => {
            const dummyClient = {
                foo: "bar",
                socket: {
                    writable: true,
                },
                status: "online",
            };
            xp.__client = dummyClient as unknown as XmppClientInstance;
            xp.connect(job.connect, credentials as never, (d) => {
                console.log("result: ", d);
                expect(xp.__client).toEqual(dummyClient);
                sinon.assert.notCalled(clientFake);
                sinon.assert.notCalled(xp.sendToClient as ReturnType<typeof sinon.fake>);
                done();
            });
        });

        it("rejects a non-XMPP server override before creating a client", (done) => {
            const wsCredentials = {
                ...credentials,
                object: { ...credentials.object, server: "ws://127.0.0.1:8080/v-verifier/path?x=1" },
            };
            xp.connect(job.connect, wsCredentials as never, (err) => {
                expect(String(err)).toContain("credentials.object.server");
                sinon.assert.notCalled(clientFake);
                expect(xp.__client).toBeUndefined();
                done();
            });
        });

        it("deletes the __client property on failed connect", (done) => {
            clientObjectFake.start = sinon.fake.rejects("foo");
            xp.connect(job.connect, credentials as never, () => {
                expect(xp.__client).toBeUndefined();
                sinon.assert.notCalled(xp.sendToClient as ReturnType<typeof sinon.fake>);
                done();
            });
        });
    });

    describe("Error handling", () => {
        let processExitStub: sinon.SinonStub;

        beforeEach(() => {
            processExitStub = sinon.stub(process, "exit");
        });

        afterEach(() => {
            processExitStub.restore();
        });

        it("terminates process on TypeError (internal code error)", (done) => {
            xp.connect(job.connect, credentials as never, () => {
                const errorHandler = clientObjectFake.on.getCalls().find(
                    (call: sinon.SinonSpyCall) => call.args[0] === "error",
                )!.args[1] as (err: Error) => void;

                const typeError = new TypeError("this.session.debug is not a function");
                errorHandler(typeError);

                sinon.assert.calledOnce(processExitStub);
                sinon.assert.calledWith(processExitStub, 1);

                sinon.assert.called(xp.log.error as ReturnType<typeof sinon.fake>);
                expect(
                    (xp.log.error as ReturnType<typeof sinon.fake>)
                        .getCalls()
                        .some((call: sinon.SinonSpyCall) =>
                            (call.args[0] as string).includes("FATAL: Internal code error"),
                        ),
                ).toBeTrue();

                done();
            });
        });

        it("terminates process on ReferenceError (internal code error)", (done) => {
            xp.connect(job.connect, credentials as never, () => {
                const errorHandler = clientObjectFake.on.getCalls().find(
                    (call: sinon.SinonSpyCall) => call.args[0] === "error",
                )!.args[1] as (err: Error) => void;

                const refError = new ReferenceError("foo is not defined");
                errorHandler(refError);

                sinon.assert.calledOnce(processExitStub);
                sinon.assert.calledWith(processExitStub, 1);
                sinon.assert.called(xp.log.error as ReturnType<typeof sinon.fake>);

                done();
            });
        });

        it("does NOT terminate process on network errors (recoverable)", (done) => {
            xp.connect(job.connect, credentials as never, () => {
                const errorHandler = clientObjectFake.on.getCalls().find(
                    (call: sinon.SinonSpyCall) => call.args[0] === "error",
                )!.args[1] as (err: Error & { code?: string }) => void;

                const networkError = Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" });
                errorHandler(networkError);

                sinon.assert.notCalled(processExitStub);
                sinon.assert.called(xp.sendToClient as ReturnType<typeof sinon.fake>);

                done();
            });
        });

        it.each([
            "refusing to authenticate over an unencrypted XMPP stream",
            "not-authorized",
        ])("stops reconnection for fatal authentication error: %s", async (message) => {
            await new Promise<void>((resolve) => {
                xp.connect(job.connect, credentials as never, () => resolve());
            });
            const errorHandler = clientObjectFake.on.getCalls().find(
                (call: sinon.SinonSpyCall) => call.args[0] === "error",
            )!.args[1] as (err: Error) => void;
            errorHandler(new Error(message));
            sinon.assert.calledOnce(clientObjectFake.stop);
            expect(xp.__client).toBeUndefined();
            expect((xp.sendToClient as sinon.SinonSpy).lastCall.args[0].object.status)
                .toBe("failed");
        });

        it("ignores errors a stopped client emits while it closes", async () => {
            (clientFake as sinon.SinonStub).callsFake((options: XmppClientOptions) => {
                const instance = client(options) as XmppClientInstance & {
                    reconnect: { stop(): void };
                };
                instance.reconnect.stop();
                instance.start = sinon.fake.resolves();
                instance.stop = sinon.fake.resolves();
                return instance;
            });
            await new Promise<void>((resolve) => {
                xp.connect(job.connect, credentials as never, () => resolve());
            });
            const instance = xp.__client! as XmppClientInstance & EventEmitter;
            const sendToClient = xp.sendToClient as sinon.SinonSpy;
            sendToClient.resetHistory();

            instance.emit("error", Object.assign(new Error("Replaced by new connection"), {
                condition: "conflict",
            }));
            sinon.assert.calledOnce(instance.stop as sinon.SinonSpy);
            expect(sendToClient.getCalls().map((call) => call.args[0].type))
                .toEqual(["connect", "error"]);
            expect(sendToClient.firstCall.args[0].object.status).toBe("failed");

            // Writing the closing stream tag fails on the closed socket.
            instance.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
            sinon.assert.calledTwice(sendToClient);
        });

        it("does NOT terminate process on XMPP protocol errors (non-recoverable)", (done) => {
            xp.connect(job.connect, credentials as never, () => {
                const errorHandler = clientObjectFake.on.getCalls().find(
                    (call: sinon.SinonSpyCall) => call.args[0] === "error",
                )!.args[1] as (err: Error & { condition?: string }) => void;

                const authError = Object.assign(new Error("not-authorized"), { condition: "not-authorized" });
                errorHandler(authError);

                sinon.assert.notCalled(processExitStub);
                sinon.assert.called(xp.sendToClient as ReturnType<typeof sinon.fake>);

                done();
            });
        });
    });

    describe("Platform functionality", () => {
        beforeEach((done) => {
            xp.connect(job.join as never, credentials as never, () => done());
        });

        const room = target.partyroom.id;
        function receive(stanza: XmppElement) {
            clientObjectFake.on.getCalls().find(call => call.args[0] === "stanza")!.args[1](stanza);
        }
        function confirm(from = room + "/" + actor.name, ...extra: string[]) {
            receive(xml("presence", { from }, xml("x", { xmlns: "http://jabber.org/protocol/muc#user" },
                ...["110", ...extra].map(code => xml("status", { code })))));
        }

        describe("#join", () => {
            it("calls xmpp.js correctly", (done) => {
                expect(xp.__client!.send).toBeInstanceOf(Function);
                xp.join(job.join as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);

                    sinon.assert.calledWith(xmlFake, "x", { xmlns: "http://jabber.org/protocol/muc" });

                    sinon.assert.calledWith(xmlFake, "presence", {
                        from: "testingham@jabber.net",
                        to: "partyroom@jabber.net/testing ham",
                    });

                    done();
                });
                confirm();
            });

            it("waits for the room's own available presence", async () => {
                const done = sinon.fake();
                const joining = xp.join(job.join as never, done);
                await Promise.resolve();
                const occupant = "PartyRoom@Jabber.net/other";
                receive(xml("presence", { from: occupant, to: actor.id }));
                const sent = xp.sendToClient as sinon.SinonSpy;
                sinon.assert.calledOnce(sent);
                expect(sent.firstCall.args[0].actor).toEqual({ type: "room", id: occupant });
                confirm("other@jabber.net/nick");
                sinon.assert.notCalled(done);
                expect(xp.__knownRooms.has(room)).toBeFalse();
                expect(xp.__mucRooms.has(room)).toBeFalse();
                confirm();
                await joining;
                sinon.assert.calledOnceWithExactly(done);
                expect(xp.__knownRooms.has(room)).toBeTrue();
                expect(xp.__mucRooms.has(room)).toBeTrue();
            });

            it("accepts a changed nick and strips the target resource", async () => {
                const done = sinon.fake();
                const joining = xp.join({ ...job.join, target: target.roomuser } as never, done);
                confirm(room + "/assigned", "210");
                await joining;
                sinon.assert.calledOnceWithExactly(done);
                expect([...xp.__knownRooms]).toEqual([room]);
            });

            it("confirms a join when the room reflects a different JID case", async () => {
                const done = sinon.fake();
                const joining = xp.join(
                    { ...job.join, target: { type: "room", id: "PartyRoom@Jabber.net" } } as never,
                    done,
                );
                confirm("partyroom@jabber.net/testing ham");
                await joining;
                sinon.assert.calledOnceWithExactly(done);
                expect([...xp.__knownRooms]).toEqual(["partyroom@jabber.net"]);
            });

            it("treats a second join of the same room in another case as already pending", async () => {
                const first = sinon.fake();
                const joining = xp.join(job.join as never, first);
                const second = sinon.fake();
                const duplicate = xp.join(
                    { ...job.join, target: { type: "room", id: "PartyRoom@Jabber.net" } } as never,
                    second,
                );
                expect(second.firstCall.args[0].message).toBe("Join already pending");
                confirm();
                await joining;
                await duplicate;
                sinon.assert.calledOnceWithExactly(first);
            });

            it("reports a room refusal when the error JID differs only by case", async () => {
                const done = sinon.fake();
                const joining = xp.join(
                    { ...job.join, target: { type: "room", id: "PartyRoom@Jabber.net" } } as never,
                    done,
                );
                receive(xml("presence", { from: "partyroom@jabber.net/nick", type: "error" },
                    xml("error", { type: "cancel" }, xml("conflict", { xmlns: "urn:ietf:params:xml:ns:xmpp-stanzas" }))));
                await joining;
                sinon.assert.calledOnce(done);
                expect(done.firstCall.args[0].message).toBe("conflict");
                expect(xp.__knownRooms.has("partyroom@jabber.net")).toBeFalse();
            });

            it("reports a room refusal only through the join callback", async () => {
                const done = sinon.fake();
                const joining = xp.join(job.join as never, done);
                receive(xml("presence", { from: room + "/nick", type: "error" },
                    xml("error", { type: "cancel" }, xml("conflict", { xmlns: "urn:ietf:params:xml:ns:xmpp-stanzas" }))));
                await joining;
                sinon.assert.calledOnce(done);
                expect(done.firstCall.args[0].message).toBe("conflict");
                sinon.assert.notCalled(xp.sendToClient as sinon.SinonSpy);
                expect(xp.__knownRooms.has(room)).toBeFalse();

                receive(xml("presence", { from: room + "/other" }));
                expect((xp.sendToClient as sinon.SinonSpy).firstCall.args[0].actor.type).toBe("person");
            });

            it("times out and ignores late confirmation", async () => {
                const clock = sinon.useFakeTimers();
                const done = sinon.fake();
                const joining = xp.join(job.join as never, done);
                clock.tick(10000);
                await joining;
                confirm();
                sinon.assert.calledOnce(done);
                expect(done.firstCall.args[0].message).toContain("timed out");
                expect(xp.__knownRooms.has(room)).toBeFalse();
            });

            it("suppresses discussion history when object.history is false", (done) => {
                xp.join(
                    { ...job.join, object: { type: "join", history: false } } as never,
                    () => {
                        sinon.assert.calledWith(xmlFake, "history", {
                            maxchars: "0",
                        });
                        done();
                    },
                );
                confirm();
            });

            it("does not request history by default", (done) => {
                xp.join({ ...job.join, object: { type: "join" } } as never, () => {
                    sinon.assert.neverCalledWith(xmlFake, "history");
                    done();
                });
                confirm();
            });
        });

        describe("#leave", () => {
            it("calls xmpp.js correctly", (done) => {
                expect(xp.__client).toBeDefined();
                expect(xp.__client!.send).toBeInstanceOf(Function);
                xp.leave(job.leave as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);
                    sinon.assert.calledWith(xmlFake, "presence", {
                        from: "testingham@jabber.net",
                        to: "partyroom@jabber.net/testing ham",
                        type: "unavailable",
                    });
                    done();
                });
            });

            it("removes room bare JID from __knownRooms but keeps __mucRooms", (done) => {
                xp.__knownRooms.add("partyroom@jabber.net");
                xp.__mucRooms.add("partyroom@jabber.net");
                xp.leave(job.leave as never, () => {
                    expect(xp.__knownRooms.has("partyroom@jabber.net")).toBeFalse();
                    expect(xp.__mucRooms.has("partyroom@jabber.net")).toBeTrue();
                    done();
                });
            });

            it("removes the room when the leave target differs only by case", (done) => {
                xp.__knownRooms.add("partyroom@jabber.net");
                xp.leave(
                    { ...job.leave, target: { type: "room", id: "PartyRoom@Jabber.net" } } as never,
                    () => {
                        expect(xp.__knownRooms.has("partyroom@jabber.net")).toBeFalse();
                        done();
                    },
                );
            });

            it("strips resource from target JID before sending unavailable presence", (done) => {
                const jobWithResource = {
                    ...job.leave,
                    target: { type: "room", id: "partyroom@jabber.net/someroom" },
                };

                xp.leave(jobWithResource as never, () => {
                    sinon.assert.calledWith(xmlFake, "presence", {
                        from: "testingham@jabber.net",
                        to: "partyroom@jabber.net/testing ham",
                        type: "unavailable",
                    });
                    done();
                });
            });
        });

        describe("#send", () => {
            it("calls xmpp.js correctly", (done) => {
                expect(xp.__client).toBeDefined();
                expect(xp.__client!.send).toBeInstanceOf(Function);
                xp.send(job.send.chat as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);
                    expect(xmlFake.getCall(0).args).toEqual([
                        "body",
                        {},
                        job.send.chat.object.content,
                    ]);
                    expect(xmlFake.getCall(1).args).toEqual([
                        "message",
                        {
                            type: "chat",
                            to: job.send.chat.target.id,
                            id: job.send.chat.object.id,
                        },
                        undefined,
                        undefined,
                    ]);
                    done();
                });
            });

            it("calls xmpp.js correctly for a groupchat", (done) => {
                xp.send(job.send.groupchat as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);
                    expect(xmlFake.getCall(0).args).toEqual([
                        "body",
                        {},
                        job.send.groupchat.object.content,
                    ]);
                    expect(xmlFake.getCall(1).args).toEqual([
                        "message",
                        {
                            type: "groupchat",
                            to: job.send.groupchat.target.id,
                            id: job.send.groupchat.object.id,
                        },
                        undefined,
                        undefined,
                    ]);
                    done();
                });
            });

            it("calls xmpp.js correctly for a message correction", (done) => {
                xp.send(job.send.correction as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);
                    expect(xmlFake.getCall(0).args).toEqual([
                        "body",
                        {},
                        job.send.correction.object.content,
                    ]);
                    expect(xmlFake.getCall(1).args).toEqual([
                        "replace",
                        {
                            id: job.send.correction.object["xmpp:replace"].id,
                            xmlns: "urn:xmpp:message-correct:0",
                        },
                    ]);
                    expect(xmlFake.getCall(2).args).toEqual([
                        "message",
                        {
                            type: "groupchat",
                            to: job.send.correction.target.id,
                            id: job.send.correction.object.id,
                        },
                        undefined,
                        undefined,
                    ]);
                    done();
                });
            });
        });

        describe("#update", () => {
            it("calls xml() correctly for available", (done) => {
                xp.update(job.update.presenceOnline as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);
                    expect(xmlFake.getCall(1).args).toEqual([
                        "presence",
                        {},
                        {},
                        { status: "ready to chat" },
                        undefined,
                    ]);
                    done();
                });
            });
            it("calls xml() correctly for unavailable", (done) => {
                xp.update(job.update.presenceUnavailable as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);
                    expect(xmlFake.getCall(1).args).toEqual([
                        "presence",
                        {},
                        { show: "away" },
                        { status: "eating popcorn" },
                        undefined,
                    ]);
                    done();
                });
            });
            it("calls xml() correctly for offline", (done) => {
                xp.update(job.update.presenceOffline as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);
                    expect(xmlFake.getCall(1).args).toEqual([
                        "presence",
                        { type: "unavailable" },
                        {},
                        {},
                        undefined,
                    ]);
                    done();
                });
            });
            it("advertises the displayed +notify capability (XEP-0115)", (done) => {
                xp.update(job.update.presenceOnline as never, () => {
                    const capsCall = xmlFake
                        .getCalls()
                        .find((c) => c.args[0] === "c");
                    expect(capsCall?.args).toEqual([
                        "c",
                        {
                            xmlns: CAPS_NS,
                            hash: CAPS_HASH,
                            node: CAPS_NODE,
                            ver: CAPS_VER,
                        },
                    ]);
                    done();
                });
            });
        });

        describe("#update (XEP-0490 displayed publish)", () => {
            function fields(element: FakeElement): FakeElement[] {
                return element.children.filter(
                    (c): c is FakeElement =>
                        typeof c !== "string" && c.name === "field",
                );
            }

            function setup(send = sinon.fake.resolves()) {
                const instance = fakeXmlPlatform();
                const iqCallee = { get: sinon.fake() };
                instance.__client = {
                    send,
                    stop: sinon.fake(),
                    removeAllListeners: sinon.fake(),
                    iqCallee,
                } as unknown as XmppClientInstance;
                return { instance, send, done: sinon.fake(), iqCallee };
            }

            it("publishes via pubsub with publish-options and registers the job", () => {
                const { instance, send, done } = setup();
                instance.update(
                    {
                        actor,
                        target: { id: "partyroom@jabber.net/ms tut", type: "room" },
                        object: {
                            type: "displayed",
                            stanzaId: "sid-1",
                            publishOptions: true,
                        },
                    } as never,
                    done,
                );

                const iq = send.getCall(0).args[0] as FakeElement;
                expect(iq.name).toEqual("iq");
                expect(iq.attrs?.type).toEqual("set");
                expect(iq.attrs?.id).toMatch(/^displayed_publish_/);

                const pubsub = child(iq, "pubsub");
                const publish = child(pubsub, "publish");
                expect(publish.attrs?.node).toEqual("urn:xmpp:mds:displayed:0");

                // The item id is the bare room JID, and `by` the room too.
                const item = child(publish, "item");
                expect(item.attrs?.id).toEqual("partyroom@jabber.net");
                const displayed = child(item, "displayed");
                expect(displayed.attrs?.xmlns).toEqual("urn:xmpp:mds:displayed:0");
                const sid = child(displayed, "stanza-id");
                expect(sid.attrs?.id).toEqual("sid-1");
                expect(sid.attrs?.by).toEqual("partyroom@jabber.net");

                // The required publish-options (XEP-0490 §7).
                const options = child(pubsub, "publish-options");
                const x = child(options, "x");
                expect(x.attrs?.xmlns).toEqual("jabber:x:data");
                const formFields = fields(x);
                const formType = formFields.find(
                    (f) => f.attrs?.var === "FORM_TYPE",
                );
                expect(
                    child(formType as FakeElement, "value").children,
                ).toEqual(["http://jabber.org/protocol/pubsub#publish-options"]);
                const access = formFields.find(
                    (f) => f.attrs?.var === "pubsub#access_model",
                );
                expect(child(access as FakeElement, "value").children).toEqual([
                    "whitelist",
                ]);

                expect(instance.__displayedPublishes.size).toEqual(1);
                expect(done.called).toBe(false);
            });

            it("publishes a room target under the bare room JID even when it names an occupant", () => {
                const { instance, send, done } = setup();
                // The room is known, so an occupant JID on a `person` target
                // would be a private message; on a `room` target it must not
                // become one, or it would overwrite that private marker.
                instance.__mucRooms.add("partyroom@jabber.net");
                instance.update(
                    {
                        actor,
                        target: { id: "partyroom@jabber.net/alice", type: "room" },
                        object: {
                            type: "displayed",
                            stanzaId: "sid-room",
                            publishOptions: true,
                        },
                    } as never,
                    done,
                );

                const iq = send.getCall(0).args[0] as FakeElement;
                const item = child(child(child(iq, "pubsub"), "publish"), "item");
                expect(item.attrs?.id).toEqual("partyroom@jabber.net");
                const sid = child(child(item, "displayed"), "stanza-id");
                expect(sid.attrs?.by).toEqual("partyroom@jabber.net");
            });

            it("uses the own bare JID as `by` for a 1:1 target", () => {
                const { instance, send, done } = setup();
                instance.update(
                    {
                        actor,
                        target: { id: "mrfoobar@jabber.net", type: "person" },
                        object: {
                            type: "displayed",
                            stanzaId: "sid-2",
                            publishOptions: true,
                        },
                    } as never,
                    done,
                );

                const iq = send.getCall(0).args[0] as FakeElement;
                const sid = child(
                    child(
                        child(
                            child(child(iq, "pubsub"), "publish"),
                            "item",
                        ),
                        "displayed",
                    ),
                    "stanza-id",
                );
                expect(sid.attrs?.by).toEqual(actor.id);
            });

            it("rejects a publish without object.publishOptions", () => {
                const { instance, send, done } = setup();
                instance.update(
                    {
                        actor,
                        target: { id: "mrfoobar@jabber.net", type: "person" },
                        object: { type: "displayed", stanzaId: "sid-3" },
                    } as never,
                    done,
                );
                expect(send.called).toBe(false);
                sinon.assert.calledOnce(done);
                expect(String(done.getCall(0).args[0])).toContain(
                    "publishOptions",
                );
                expect(instance.__displayedPublishes.size).toEqual(0);
            });

            it("rejects a publish without a stanzaId", () => {
                const { instance, send, done } = setup();
                instance.update(
                    {
                        actor,
                        target: { id: "mrfoobar@jabber.net", type: "person" },
                        object: { type: "displayed", publishOptions: true },
                    } as never,
                    done,
                );
                expect(send.called).toBe(false);
                expect(String(done.getCall(0).args[0])).toContain("stanzaId");
            });

            it("rejects a publish without a target JID", () => {
                const { instance, send, done } = setup();
                instance.update(
                    {
                        actor,
                        target: { id: "", type: "person" },
                        object: {
                            type: "displayed",
                            stanzaId: "sid-4",
                            publishOptions: true,
                        },
                    } as never,
                    done,
                );
                expect(send.called).toBe(false);
                expect(String(done.getCall(0).args[0])).toContain(
                    "target chat JID",
                );
            });

            it("keeps the full occupant JID (with the account as `by`) for a MUC private message", () => {
                const { instance, send, done } = setup();
                instance.__mucRooms.add("room@conf.example.org");
                instance.update(
                    {
                        actor,
                        target: {
                            id: "room@conf.example.org/alice",
                            type: "person",
                        },
                        object: {
                            type: "displayed",
                            stanzaId: "sid-pm",
                            publishOptions: true,
                        },
                    } as never,
                    done,
                );
                const iq = send.getCall(0).args[0] as FakeElement;
                const item = child(child(child(iq, "pubsub"), "publish"), "item");
                expect(item.attrs?.id).toEqual("room@conf.example.org/alice");
                const sid = child(child(item, "displayed"), "stanza-id");
                // A private message in a group chat is an ordinary chat stanza,
                // so its stanza-id is account-assigned, not room-assigned.
                expect(sid.attrs?.by).toEqual(actor.id);
            });

            it("refuses an object.room that is not the target's room", () => {
                for (const id of ["friend@example.org/phone", "other@conf.example.org/alice"]) {
                    const { instance, send, done } = setup();
                    instance.update(
                        {
                            actor,
                            target: { id, type: "person" },
                            object: {
                                type: "displayed",
                                stanzaId: "sid-mismatch",
                                room: "room@conf.example.org",
                                publishOptions: true,
                            },
                        } as never,
                        done,
                    );
                    expect(send.called).toBe(false);
                    expect(String(done.getCall(0).args[0])).toContain("does not match");
                }
            });

            it("keeps the full JID when the client names the room via object.room", () => {
                const { instance, send, done } = setup();
                // No room joined in this session: the explicit `room` is the
                // only signal, and it must keep the full occupant JID.
                instance.update(
                    {
                        actor,
                        target: {
                            id: "room@conf.example.org/alice",
                            type: "person",
                        },
                        object: {
                            type: "displayed",
                            stanzaId: "sid-pm-room",
                            room: "room@conf.example.org",
                            publishOptions: true,
                        },
                    } as never,
                    done,
                );
                const iq = send.getCall(0).args[0] as FakeElement;
                const item = child(child(child(iq, "pubsub"), "publish"), "item");
                expect(item.attrs?.id).toEqual("room@conf.example.org/alice");
            });

            it("keeps a MUC private message's full JID after a reconnect", () => {
                const { instance, send, done } = setup();
                instance.__mucRooms.add("room@conf.example.org");
                // A reconnect tears the connection down (cleanup) but keeps the
                // account-scoped rooms, so a caught-up marker published before
                // the client rejoins still keeps the full occupant JID instead
                // of overwriting the room's own entry.
                instance.cleanup(() => {});
                instance.__bareJid = actor.id;
                instance.__client = {
                    send,
                    stop: sinon.fake(),
                    removeAllListeners: sinon.fake(),
                    iqCallee: { get: sinon.fake() },
                } as unknown as XmppClientInstance;
                instance.update(
                    {
                        actor,
                        target: {
                            id: "room@conf.example.org/alice",
                            type: "person",
                        },
                        object: {
                            type: "displayed",
                            stanzaId: "sid-pm-reconnect",
                            publishOptions: true,
                        },
                    } as never,
                    done,
                );
                const iq = send.getCall(0).args[0] as FakeElement;
                const item = child(child(child(iq, "pubsub"), "publish"), "item");
                expect(item.attrs?.id).toEqual("room@conf.example.org/alice");
            });

            it("uses the bare JID for a resource-qualified ordinary contact", () => {
                const { instance, send, done } = setup();
                // A contact with a resource is not a group-chat private message.
                instance.update(
                    {
                        actor,
                        target: {
                            id: "friend@example.org/phone",
                            type: "person",
                        },
                        object: {
                            type: "displayed",
                            stanzaId: "sid-contact",
                            publishOptions: true,
                        },
                    } as never,
                    done,
                );
                const iq = send.getCall(0).args[0] as FakeElement;
                const item = child(child(child(iq, "pubsub"), "publish"), "item");
                expect(item.attrs?.id).toEqual("friend@example.org");
            });

            it("fails the job and clears the entry when the send rejects", async () => {
                const { instance, done } = setup(
                    sinon.fake.rejects(new Error("boom")),
                );
                instance.update(
                    {
                        actor,
                        target: { id: "mrfoobar@jabber.net", type: "person" },
                        object: {
                            type: "displayed",
                            stanzaId: "sid-fail",
                            publishOptions: true,
                        },
                    } as never,
                    done,
                );
                await new Promise((resolve) => setTimeout(resolve, 0));
                sinon.assert.calledOnce(done);
                expect(String(done.getCall(0).args[0])).toContain("boom");
                expect(instance.__displayedPublishes.size).toEqual(0);
            });

            it("times out a publish the server never answers", () => {
                const clock = sinon.useFakeTimers();
                try {
                    const { instance, done } = setup();
                    instance.update(
                        {
                            actor,
                            target: { id: "mrfoobar@jabber.net", type: "person" },
                            object: {
                                type: "displayed",
                                stanzaId: "sid-timeout",
                                publishOptions: true,
                            },
                        } as never,
                        done,
                    );
                    expect(instance.__displayedPublishes.size).toEqual(1);
                    clock.tick(31000);
                    expect(instance.__displayedPublishes.size).toEqual(0);
                    sinon.assert.calledOnce(done);
                    expect(String(done.getCall(0).args[0])).toContain(
                        "timed out",
                    );
                } finally {
                    clock.restore();
                }
            });

            it("settles in-flight publishes on cleanup", () => {
                const { instance, done } = setup();
                instance.update(
                    {
                        actor,
                        target: { id: "mrfoobar@jabber.net", type: "person" },
                        object: {
                            type: "displayed",
                            stanzaId: "sid-clean",
                            publishOptions: true,
                        },
                    } as never,
                    done,
                );
                expect(instance.__displayedPublishes.size).toEqual(1);
                instance.cleanup(sinon.fake());
                sinon.assert.calledOnce(done);
                expect(String(done.getCall(0).args[0])).toContain(
                    "disconnected",
                );
                expect(instance.__displayedPublishes.size).toEqual(0);
            });

            it("does not settle a publish twice when a send error follows cleanup", async () => {
                let rejectSend: ((err: unknown) => void) | undefined;
                const send = sinon.fake(
                    () =>
                        new Promise((_resolve, reject) => {
                            rejectSend = reject;
                        }),
                );
                const { instance, done } = setup(send as never);
                instance.update(
                    {
                        actor,
                        target: { id: "mrfoobar@jabber.net", type: "person" },
                        object: {
                            type: "displayed",
                            stanzaId: "sid-double",
                            publishOptions: true,
                        },
                    } as never,
                    done,
                );
                instance.cleanup(sinon.fake());
                sinon.assert.calledOnce(done);
                rejectSend?.(new Error("late"));
                await new Promise((resolve) => setTimeout(resolve, 0));
                sinon.assert.calledOnce(done);
            });

            it("__discoInfoPayload mirrors the request node and advertises the caps", () => {
                const { instance } = setup();
                // No node in the request => none in the response (XEP-0030 §3.1).
                const bare =
                    instance.__discoInfoPayload() as unknown as FakeElement;
                expect(bare.name).toEqual("query");
                expect(bare.attrs?.node).toBeUndefined();
                // A node in the request is mirrored.
                const withNode = instance.__discoInfoPayload(
                    `${CAPS_NODE}#${CAPS_VER}`,
                ) as unknown as FakeElement;
                expect(withNode.attrs?.node).toEqual(
                    `${CAPS_NODE}#${CAPS_VER}`,
                );
                const identity = child(withNode, "identity");
                expect(identity.attrs?.category).toEqual("client");
                expect(identity.attrs?.type).toEqual("pc");
                const vars = withNode.children
                    .filter(
                        (c): c is FakeElement =>
                            typeof c !== "string" && c.name === "feature",
                    )
                    .map((c) => c.attrs?.var);
                expect(vars).toContain("urn:xmpp:mds:displayed:0+notify");
                expect(vars).toContain("http://jabber.org/protocol/caps");
                expect(vars).toContain("http://jabber.org/protocol/disco#info");
            });

            it("registers the disco#info callee and rejects unknown nodes", () => {
                const { instance, iqCallee } = setup();
                instance.__registerDiscoInfo();
                const getCall = (
                    iqCallee.get as ReturnType<typeof sinon.fake>
                ).getCall(0);
                expect(getCall.args[0]).toEqual(
                    "http://jabber.org/protocol/disco#info",
                );
                expect(getCall.args[1]).toEqual("query");
                const handler = getCall.args[2] as (ctx: {
                    element?: { attrs: Record<string, string> };
                }) => FakeElement;
                // No node => the caps payload (no node mirrored).
                const bare = handler({});
                expect(bare.name).toEqual("query");
                expect(bare.attrs?.node).toBeUndefined();
                // Our caps node => the caps payload.
                const caps = handler({
                    element: { attrs: { node: CAPS_NODE } },
                });
                expect(caps.name).toEqual("query");
                expect(caps.attrs?.node).toEqual(CAPS_NODE);
                // An unknown node => item-not-found (XEP-0030 §3.1).
                const error = handler({
                    element: { attrs: { node: "urn:unknown:node" } },
                });
                expect(error.name).toEqual("error");
                expect(child(error, "item-not-found").attrs?.xmlns).toEqual(
                    "urn:ietf:params:xml:ns:xmpp-stanzas",
                );
            });
        });

        describe("#request-friend", () => {
            it("calls xmpp.js correctly", (done) => {
                xp["request-friend"](job["request-friend"] as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);
                    expect(xmlFake.getCall(0).args).toEqual([
                        "presence",
                        {
                            type: "subscribe",
                            to: job["request-friend"].target["id"],
                        },
                    ]);
                    done();
                });
            });
        });

        describe("#remove-friend", () => {
            it("calls xmpp.js correctly", (done) => {
                xp["remove-friend"](job["remove-friend"] as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);
                    expect(xmlFake.getCall(0).args).toEqual([
                        "presence",
                        {
                            type: "unsubscribe",
                            to: job["remove-friend"].target["id"],
                        },
                    ]);
                    done();
                });
            });
        });

        describe("#make-friend", () => {
            it("calls xmpp.js correctly", (done) => {
                xp["make-friend"](job["make-friend"] as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);
                    expect(xmlFake.getCall(0).args).toEqual([
                        "presence",
                        {
                            type: "subscribed",
                            to: job["make-friend"].target["id"],
                        },
                    ]);
                    done();
                });
            });
        });

        describe("#query", () => {
            it("requests the account roster without a target", (done) => {
                xp.query({ actor: job.query.actor, object: { type: "roster" } } as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);
                    expect(xmlFake.firstCall.args).toEqual(["query", { xmlns: "jabber:iq:roster" }]);
                    expect(xmlFake.secondCall.args[0]).toBe("iq");
                    expect(xmlFake.secondCall.args[1]).toEqual({ type: "get", id: expect.stringMatching(/^roster_/) });
                    done();
                });
            });

            it("expires unanswered room queries", () => {
                const clock = sinon.useFakeTimers();
                try {
                    xp.query(job.query as never, sinon.fake());
                    xp.query(job.queryRoomInfo as never, sinon.fake());
                    expect(xp.__roomQueries.size).toBe(2);
                    clock.tick(31000);
                    expect(xp.__roomQueries.size).toBe(0);
                } finally {
                    clock.restore();
                }
            });

            it("calls xmpp.js correctly for attendance query", (done) => {
                xp.query(job.query as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);
                    expect(xmlFake.getCall(0).args).toEqual([
                        "query",
                        { xmlns: "http://jabber.org/protocol/disco#items" },
                    ]);
                    expect(xmlFake.getCall(1).args[0]).toEqual("iq");
                    expect(xmlFake.getCall(1).args[1].type).toEqual("get");
                    expect(xmlFake.getCall(1).args[1].from).toEqual("testingham@jabber.net");
                    expect(xmlFake.getCall(1).args[1].to).toEqual("partyroom@jabber.net");
                    expect(xmlFake.getCall(1).args[1].id).toMatch(/^attendance_/);
                    expect(xmlFake.getCall(1).args[2]).toBeUndefined();
                    expect(xp.__roomQueries.get(xmlFake.getCall(1).args[1].id)).toMatchObject({
                        kind: "attendance",
                        room: "partyroom@jabber.net",
                    });
                    done();
                });
            });

            it("calls xmpp.js correctly for room-info query", (done) => {
                xp.query(job.queryRoomInfo as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);
                    expect(xmlFake.getCall(0).args).toEqual([
                        "query",
                        { xmlns: "http://jabber.org/protocol/disco#info" },
                    ]);
                    expect(xmlFake.getCall(1).args[0]).toEqual("iq");
                    expect(xmlFake.getCall(1).args[1].type).toEqual("get");
                    expect(xmlFake.getCall(1).args[1].from).toEqual("testingham@jabber.net");
                    expect(xmlFake.getCall(1).args[1].to).toEqual("partyroom@jabber.net");
                    expect(xmlFake.getCall(1).args[1].id).toMatch(/^room_info_/);
                    expect(xp.__roomQueries.get(xmlFake.getCall(1).args[1].id)).toMatchObject({
                        kind: "room-info",
                        room: "partyroom@jabber.net",
                    });
                    done();
                });
            });

            it("calls xmpp.js correctly for a server-info query", (done) => {
                xp.query(job.queryServerInfo as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);
                    expect(xmlFake.getCall(0).args).toEqual([
                        "query",
                        { xmlns: "http://jabber.org/protocol/disco#info" },
                    ]);
                    expect(xmlFake.getCall(1).args[0]).toEqual("iq");
                    expect(xmlFake.getCall(1).args[1].type).toEqual("get");
                    expect(xmlFake.getCall(1).args[1].to).toEqual("testingham@jabber.net");
                    expect(xmlFake.getCall(1).args[1].id).toMatch(/^server_info_/);
                    done();
                });
            });

            it("calls xmpp.js correctly for a displayed catch-up query", (done) => {
                xp.query(job.queryDisplayed as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);
                    expect(xmlFake.getCall(0).args).toEqual([
                        "items",
                        { node: "urn:xmpp:mds:displayed:0" },
                    ]);
                    expect(xmlFake.getCall(1).args[0]).toEqual("pubsub");
                    expect(xmlFake.getCall(1).args[1]).toEqual({
                        xmlns: "http://jabber.org/protocol/pubsub",
                    });
                    expect(xmlFake.getCall(2).args[0]).toEqual("iq");
                    expect(xmlFake.getCall(2).args[1].id).toMatch(/^displayed_query_/);
                    done();
                });
            });

            // Both account-self queries share the send/cleanup/timeout paths, so
            // exercise each type rather than only one of them.
            const accountQueries: Array<[string, unknown]> = [
                ["server-info", job.queryServerInfo],
                ["displayed", job.queryDisplayed],
            ];

            for (const [objectType, queryJob] of accountQueries) {
                it(`clears the in-flight ${objectType} query when the send fails`, async () => {
                    xp.__client!.send = sinon.fake.rejects(
                        new Error("boom"),
                    ) as never;
                    const err = await new Promise((resolve) =>
                        xp.query(queryJob as never, resolve),
                    );
                    expect(String(err)).toContain("boom");
                    expect(xp.__accountQueries.size).toEqual(0);
                });

                it(`times out a ${objectType} query the server never answers`, () => {
                    const clock = sinon.useFakeTimers();
                    try {
                        xp.query(queryJob as never, () => {});
                        expect(xp.__accountQueries.size).toEqual(1);
                        clock.tick(31000);
                        expect(xp.__accountQueries.size).toEqual(0);
                        const sent = xp.sendToClient as ReturnType<
                            typeof sinon.fake
                        >;
                        const call = sent
                            .getCalls()
                            .find(
                                (c) =>
                                    c.args[0]?.object?.type === objectType,
                            );
                        expect(call).toBeDefined();
                        expect(String(call?.args[0].error)).toContain(
                            "timed out",
                        );
                    } finally {
                        clock.restore();
                    }
                });
            }

            it("cleanup drops the in-flight account queries", async () => {
                await new Promise<void>((resolve) =>
                    xp.query(job.queryServerInfo as never, () => resolve()),
                );
                expect(xp.__accountQueries.size).toEqual(1);
                xp.cleanup(sinon.fake());
                expect(xp.__accountQueries.size).toEqual(0);
            });
        });

        describe("#query (MAM)", () => {
            function setup(send = sinon.fake.resolves()) {
                const instance = fakeXmlPlatform();
                // The server-bound full JID, as captured from the `online` event:
                // the MAM timeout completion must address itself with it.
                instance.__boundJid = `${actor.id}/home`;
                instance.__client = {
                    send,
                } as unknown as XmppClientInstance;
                return { instance, send };
            }

            function runQuery(instance: XMPP, j: unknown): Promise<void> {
                return new Promise<void>((resolve, reject) => {
                    instance.query(j as never, (err) =>
                        err ? reject(err) : resolve(),
                    );
                });
            }

            it("a room query is addressed to the room with max and before", async () => {
                const { instance, send } = setup();
                await runQuery(instance, job.queryMam);

                const iq = send.getCall(0).args[0] as FakeElement;
                expect(iq.name).toEqual("iq");
                expect(iq.attrs?.type).toEqual("set");
                expect(iq.attrs?.to).toEqual("partyroom@jabber.net");
                expect(iq.attrs?.from).toEqual(actor.id);
                expect(iq.attrs?.id).toMatch(/^mam_/);

                const query = child(iq, "query");
                expect(query.attrs?.xmlns).toEqual("urn:xmpp:mam:2");
                expect(query.attrs?.queryid).toEqual(iq.attrs?.id);

                const set = child(query, "set");
                expect(set.attrs?.xmlns).toEqual(
                    "http://jabber.org/protocol/rsm",
                );
                expect(child(set, "max").children).toEqual(["20"]);
                expect(child(set, "before").children).toEqual(["arch-xyz"]);
            });

            it("records the client correlation queryId", async () => {
                const { instance, send } = setup();
                await runQuery(instance, {
                    actor,
                    target: target.mrfoobar,
                    object: { type: "mam", queryId: "tok-9" },
                });

                const iq = send.getCall(0).args[0] as FakeElement;
                const entry = instance.__mamQueries.get(iq.attrs?.id ?? "");
                expect(entry?.queryId).toEqual("tok-9");
            });

            it("stores the archive lowercased and keeps the IQ address as given", async () => {
                const { instance, send } = setup();
                await runQuery(instance, {
                    actor,
                    target: { id: "PartyRoom@Jabber.NET", type: "room" },
                    object: { type: "mam" },
                });

                const iq = send.getCall(0).args[0] as FakeElement;
                expect(iq.attrs?.to).toEqual("PartyRoom@Jabber.NET");
                const entry = instance.__mamQueries.get(iq.attrs?.id ?? "");
                expect(entry?.archive).toEqual("partyroom@jabber.net");
            });

            it("an unanswered query times out, is removed, and emits an error completion", async () => {
                const clock = sinon.useFakeTimers();
                try {
                    const { instance } = setup();
                    const sent = instance.sendToClient as ReturnType<
                        typeof sinon.fake
                    >;
                    await runQuery(instance, job.queryMam);
                    expect(instance.__mamQueries.size).toEqual(1);

                    clock.tick(31000);

                    expect(instance.__mamQueries.size).toEqual(0);
                    const call = sent
                        .getCalls()
                        .find((c) => c.args[0]?.object?.type === "mam");
                    expect(call).toBeDefined();
                    expect(String(call?.args[0].error)).toContain("timed out");
                    // The timeout completion is addressed exactly like the
                    // `<fin>`/error completions: the bound full JID, and the
                    // actor is the queried conversation.
                    expect(call?.args[0].target).toEqual({
                        id: `${actor.id}/home`,
                        type: "person",
                    });
                    expect(call?.args[0].actor).toEqual({
                        id: "partyroom@jabber.net",
                        type: "room",
                    });
                } finally {
                    clock.restore();
                }
            });

            it("a result re-arms the idle timeout so a slow page is not cut off", async () => {
                const clock = sinon.useFakeTimers();
                try {
                    const { instance, send } = setup();
                    const sent = instance.sendToClient as ReturnType<
                        typeof sinon.fake
                    >;
                    await runQuery(instance, job.queryMam);
                    const iq = send.getCall(0).args[0] as FakeElement;
                    const entry = instance.__mamQueries.get(iq.attrs?.id ?? "");
                    expect(entry?.resetTimer).toBeDefined();

                    clock.tick(29000);
                    // A matching result arrives just before the deadline.
                    entry?.resetTimer?.();
                    clock.tick(29000);
                    expect(instance.__mamQueries.size).toEqual(1);
                    expect(
                        sent
                            .getCalls()
                            .find((c) => c.args[0]?.object?.type === "mam"),
                    ).toBeUndefined();

                    // Now idle past the (re-armed) timeout.
                    clock.tick(2000);
                    expect(instance.__mamQueries.size).toEqual(0);
                } finally {
                    clock.restore();
                }
            });

            it("the latest-page query emits an empty before element", async () => {
                const { instance, send } = setup();
                await runQuery(instance, job.queryMamLatest);
                const iq = send.getCall(0).args[0] as FakeElement;
                const set = child(child(iq, "query"), "set");
                expect(child(set, "before").children).toEqual([]);
            });

            it("a 1:1 query targets the own archive and filters by with", async () => {
                const { instance, send } = setup();
                await runQuery(instance, job.queryMamPerson);

                const iq = send.getCall(0).args[0] as FakeElement;
                expect(iq.attrs?.to).toEqual(actor.id);
                expect(iq.attrs?.to).not.toEqual("mrfoobar@jabber.net");

                const form = child(child(iq, "query"), "x");
                expect(form.attrs?.xmlns).toEqual("jabber:x:data");
                const fields = form.children.filter(
                    (c): c is FakeElement =>
                        typeof c !== "string" && c.name === "field",
                );
                const formType = fields.find(
                    (f) => f.attrs?.var === "FORM_TYPE",
                );
                expect(formType).toBeDefined();
                expect(
                    child(formType as FakeElement, "value").children,
                ).toEqual(["urn:xmpp:mam:2"]);
                const withField = fields.find((f) => f.attrs?.var === "with");
                expect(withField).toBeDefined();
                expect(
                    child(withField as FakeElement, "value").children,
                ).toEqual(["mrfoobar@jabber.net"]);
            });

            it("a conflicting `with` selects the peer conversation", async () => {
                const { instance, send } = setup();
                await runQuery(instance, {
                    actor,
                    target: target.mrfoobar,
                    object: { type: "mam", with: "bob@jabber.net/phone" },
                });

                const iq = send.getCall(0).args[0] as FakeElement;
                expect(iq.attrs?.to).toEqual(actor.id);

                const form = child(child(iq, "query"), "x");
                const fields = form.children.filter(
                    (c): c is FakeElement =>
                        typeof c !== "string" && c.name === "field",
                );
                const withField = fields.find((f) => f.attrs?.var === "with");
                expect(
                    child(withField as FakeElement, "value").children,
                ).toEqual(["bob@jabber.net"]);

                // The conversation the results belong to is the peer, not the
                // (conflicting) target.
                const entry = instance.__mamQueries.get(iq.attrs?.id ?? "");
                expect(entry?.target).toEqual({
                    id: "bob@jabber.net",
                    type: "person",
                });
                expect(entry?.archive).toEqual(actor.id);
            });

            it("a room target with a resource is addressed to the bare room", async () => {
                const { instance, send } = setup();
                await runQuery(instance, {
                    actor,
                    target: { id: "partyroom@jabber.net/ms tut", type: "room" },
                    object: { type: "mam" },
                });

                const iq = send.getCall(0).args[0] as FakeElement;
                expect(iq.attrs?.to).toEqual("partyroom@jabber.net");

                const entry = instance.__mamQueries.get(iq.attrs?.id ?? "");
                expect(entry?.target).toEqual({
                    id: "partyroom@jabber.net",
                    type: "room",
                });
                expect(entry?.archive).toEqual("partyroom@jabber.net");
            });

            it("a room occupant `with` is passed through unchanged", async () => {
                const { instance, send } = setup();
                await runQuery(instance, {
                    actor,
                    target: target.partyroom,
                    object: {
                        type: "mam",
                        with: "partyroom@jabber.net/ms tut",
                    },
                });

                const iq = send.getCall(0).args[0] as FakeElement;
                const form = child(child(iq, "query"), "x");
                const fields = form.children.filter(
                    (c): c is FakeElement =>
                        typeof c !== "string" && c.name === "field",
                );
                const withField = fields.find((f) => f.attrs?.var === "with");
                expect(
                    child(withField as FakeElement, "value").children,
                ).toEqual(["partyroom@jabber.net/ms tut"]);
            });

            it("rejects a MAM query with no room JID", async () => {
                const { instance, send } = setup();

                let error: unknown;
                await new Promise<void>((resolve) => {
                    instance.query(
                        {
                            actor,
                            target: { id: "", type: "room" },
                            object: { type: "mam" },
                        } as never,
                        (err) => {
                            error = err;
                            resolve();
                        },
                    );
                });

                expect(String(error)).toContain("room JID");
                expect(send.called).toBe(false);
                expect(instance.__mamQueries.size).toEqual(0);
            });

            it("a query with no target or with records no conversation", async () => {
                const { instance, send } = setup();
                await runQuery(instance, { actor, object: { type: "mam" } });

                const iq = send.getCall(0).args[0] as FakeElement;
                expect(iq.attrs?.to).toEqual(actor.id);

                const entry = instance.__mamQueries.get(iq.attrs?.id ?? "");
                expect(entry?.target).toBeUndefined();
                expect(entry?.archive).toEqual(actor.id);
            });

            it("a rejected send reports the error and clears the query", async () => {
                const send = sinon.fake.rejects(new Error("socket down"));
                const { instance } = setup(send);

                let error: unknown;
                await new Promise<void>((resolve) => {
                    instance.query(job.queryMam as never, (err) => {
                        error = err;
                        resolve();
                    });
                });

                expect(String(error)).toContain("socket down");
                expect(instance.__mamQueries.size).toEqual(0);
            });
        });

        describe("#disconnect", () => {
            it("calls cleanup", (done) => {
                let cleanupCalled = false;
                xp.cleanup = (done) => {
                    cleanupCalled = true;
                    done();
                };
                xp.disconnect(job as never, () => {
                    expect(cleanupCalled).toEqual(true);
                    done();
                });
            });
        });

        describe("#cleanup", () => {
            it("calls client.stop", (done) => {
                expect(xp.isInitialized()).toEqual(true);
                xp.__knownRooms.add("partyroom@jabber.net");
                const clientBeforeCleanup = xp.__client;
                xp.cleanup(() => {
                    expect(xp.isInitialized()).toEqual(false);
                    expect(xp.__knownRooms.has("partyroom@jabber.net")).toBeFalse();
                    expect(xp.__client).toBeUndefined();
                    expect(xp.__bareJid).toBeUndefined();
                    expect(xp.__boundJid).toBeUndefined();
                    sinon.assert.calledOnce(clientBeforeCleanup!.stop as ReturnType<typeof sinon.fake>);
                    sinon.assert.calledOnce(clientBeforeCleanup!.removeAllListeners as ReturnType<typeof sinon.fake>);
                    done();
                });
            });

            it("keeps the rooms ever joined so a MUC private message survives a reconnect", (done) => {
                // `__mucRooms` is account-scoped, not connection-scoped: a
                // caught-up marker for a private message must keep its full
                // occupant JID after a reconnect, before the client rejoins.
                xp.__mucRooms.add("partyroom@jabber.net");
                xp.cleanup(() => {
                    expect(xp.__mucRooms.has("partyroom@jabber.net")).toBeTrue();
                    done();
                });
            });
        });

        describe("#join (MUC stanza)", () => {
            it("creates correct MUC presence stanza with namespace", (done) => {
                const joinJob = {
                    actor: {
                        id: "testingham@jabber.net",
                        name: "Testing Ham",
                        type: "person",
                    },
                    target: {
                        id: "testroom@conference.jabber.net",
                        type: "room",
                    },
                };

                xp.join(joinJob as never, () => {
                    sinon.assert.calledOnce(xp.__client!.send as ReturnType<typeof sinon.fake>);

                    sinon.assert.calledWith(xmlFake, "x", { xmlns: "http://jabber.org/protocol/muc" });

                    sinon.assert.calledWith(xmlFake, "presence", {
                        from: "testingham@jabber.net",
                        to: "testroom@conference.jabber.net/Testing Ham",
                    });

                    done();
                });
                confirm(joinJob.target.id + "/Testing Ham");
            });
        });
    });
});
