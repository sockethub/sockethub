import { beforeEach, describe, expect, it } from "bun:test";
import sinon from "sinon";

import * as schemas from "@sockethub/schemas";
import type { XmppClientInstance, XmppElement } from "@xmpp/client";
import parse from "@xmpp/xml/lib/parse.js";

import { IncomingHandlers } from "./incoming-handlers.js";
import { stanzas } from "./incoming-handlers.test.data.js";
import XMPP from "./index.js";
import { PlatformSchema } from "./schema.js";
import type { XmppHandlerSession } from "./types.js";

function makeSession(overrides: Partial<XmppHandlerSession> = {}): XmppHandlerSession {
    return {
        sendToClient: sinon.fake(),
        log: { debug: sinon.fake(), error: sinon.fake(), warn: sinon.fake(), info: sinon.fake() },
        __knownRooms: new Set(),
        __pendingJoins: new Map(),
        __mucRooms: new Set(),
        __mamQueries: new Map(),
        __displayedPublishes: new Map(),
        __carbonsRequests: new Map(),
        __accountQueries: new Map(),
        __roomQueries: new Map(),
        __bareJid: "user@example.org",
        actor: undefined,
        connection: undefined,
        ...overrides,
    };
}

describe("Incoming handlers", () => {
    describe("XML stanzas result in the expected AS objects", () => {
        let ih: IncomingHandlers;
        let sendToClient: ReturnType<typeof sinon.fake>;

        beforeEach(() => {
            if (!schemas.getPlatformSchema("xmpp/responses")) {
                schemas.addPlatformSchema(
                    PlatformSchema.responses,
                    "xmpp/responses",
                );
            }
            schemas.addPlatformContext("xmpp", PlatformSchema.contextUrl);
            sendToClient = sinon.fake();
            ih = new IncomingHandlers(makeSession({ sendToClient }));
        });

        it("logs an unsupported bodyless message without sending an activity", () => {
            const session = makeSession({ sendToClient });
            const debug = sinon.spy();
            session.log.debug = debug;
            new IncomingHandlers(session).stanza(
                parse('<message><active xmlns="http://jabber.org/protocol/chatstates"/></message>'),
            );

            sinon.assert.notCalled(sendToClient);
            sinon.assert.calledWith(debug, sinon.match(/ignoring.*active/));
        });

        stanzas.forEach(([name, stanza, asobject, setup]) => {
            it(name, () => {
                const xmlObj = parse(
                    name === "attendance"
                        ? stanza.replace(
                            'id="muc_id"',
                            'id="attendance_00000000-0000-4000-8000-000000000000"',
                        )
                        : stanza,
                );
                // MAM results are correlated against an in-flight query.
                for (const query of setup?.mam ?? []) {
                    ih.session?.__mamQueries.set(query.id, {
                        target: query.target,
                        archive: query.archive,
                        queryId: query.queryId,
                    });
                }
                // Register rooms so actor typing matches (as on a real join).
                for (const room of setup?.knownRooms ?? []) {
                    ih.session?.__knownRooms.add(room);
                    ih.session?.__mucRooms.add(room.toLowerCase());
                }
                // Account-self queries (displayed catch-up / server-info) are
                // only accepted when correlated with an in-flight query.
                for (const id of setup?.accountQueries ?? []) {
                    ih.session?.__accountQueries.set(id, {
                        object: { type: "displayed" },
                        timer: setTimeout(() => {}, 0),
                    });
                }
                for (const query of setup?.roomQueries ?? []) {
                    ih.session?.__roomQueries.set(query.id, {
                        timer: setTimeout(() => {}, 0),
                        kind: query.kind,
                        room: query.room.toLowerCase(),
                    });
                }
                ih.stanza(xmlObj);
                sinon.assert.calledWith(sendToClient, asobject);
            });

            it(`${name} - passes @sockethub/schemas validator`, () => {
                // asobjects are outbound (server -> client) messages, validated
                // against the platform's `responses` schema.
                expect(
                    schemas.validateActivityStreamResponse(
                        asobject as Parameters<
                            typeof schemas.validateActivityStreamResponse
                        >[0],
                    ),
                ).toEqual("");
            });
        });

        for (const type of ["subscribed", "unsubscribe", "unsubscribed"]) {
            it(`${type} presence is not reported as availability`, () => {
                ih.stanza(
                    parse(
                        `<presence from="contact@example.org" to="user@example.org" type="${type}"/>`,
                    ),
                );
                sinon.assert.notCalled(sendToClient);
            });
        }
    });

    describe("Room info edge cases", () => {
        let ih: IncomingHandlers;
        let sendToClient: ReturnType<typeof sinon.fake>;

        beforeEach(() => {
            if (!schemas.getPlatformSchema("xmpp/responses")) {
                schemas.addPlatformSchema(
                    PlatformSchema.responses,
                    "xmpp/responses",
                );
            }
            schemas.addPlatformContext("xmpp", PlatformSchema.contextUrl);
            sendToClient = sinon.fake();
            ih = new IncomingHandlers(makeSession({ sendToClient }));
        });

        it("handles IQ error response for room-info query", () => {
            ih.session?.__roomQueries.set("room_info_err1", {
                timer: setTimeout(() => {}, 0),
                kind: "room-info",
                room: "noroom@conference.example.org",
            });
            const stanza = parse(
                `<iq from='noroom@conference.example.org' to='user@example.org' type='error' id='room_info_err1'>
                  <error type='cancel'><item-not-found xmlns='urn:ietf:params:xml:ns:xmpp-stanzas'/></error>
                </iq>`,
            );
            ih.stanza(stanza);
            sinon.assert.calledOnce(sendToClient);
            const arg = sendToClient.getCall(0).args[0];
            expect(arg.type).toEqual("query");
            expect(arg.object.type).toEqual("room-info");
            expect(arg.error).toBeDefined();
            expect(arg.actor.id).toEqual("noroom@conference.example.org");
        });

        it("routes IQ result with attendance ID prefix to attendance", () => {
            ih.session?.__roomQueries.set("attendance_999", {
                timer: setTimeout(() => {}, 0),
                kind: "attendance",
                room: "room@conference.example.org",
            });
            const stanza = parse(
                `<iq from='room@conference.example.org' to='user@example.org' type='result' id='attendance_999'>
                  <query xmlns='http://jabber.org/protocol/disco#info'>
                    <identity category='conference' type='text' name='Test'/>
                    <feature var='http://jabber.org/protocol/muc'/>
                  </query>
                </iq>`,
            );
            ih.stanza(stanza);
            sinon.assert.calledOnce(sendToClient);
            const arg = sendToClient.getCall(0).args[0];
            expect(arg.type).toEqual("query");
            expect(arg.object.type).toEqual("attendance");
        });

        it("does not route old or unrelated IQ IDs to attendance", () => {
            const oldIdStanza = parse(
                `<iq from='room@conference.example.org' to='user@example.org' type='result' id='muc_id'>
                  <query xmlns='http://jabber.org/protocol/disco#items'>
                    <item jid='room@conference.example.org/nick' name='nick'/>
                  </query>
                </iq>`,
            );
            const unrelatedIdStanza = parse(
                `<iq from='room@conference.example.org' to='user@example.org' type='result' id='room_members_1'>
                  <query xmlns='http://jabber.org/protocol/disco#items'>
                    <item jid='room@conference.example.org/nick' name='nick'/>
                  </query>
                </iq>`,
            );

            ih.stanza(oldIdStanza);
            ih.stanza(unrelatedIdStanza);

            sinon.assert.notCalled(sendToClient);
        });

        it("returns all roster contacts in one query response", () => {
            ih.stanza(parse(`<iq type="result" id="roster_1">
                <query xmlns="jabber:iq:roster">
                    <item jid="a@example.org" name="A" subscription="both"><group>Friends</group><group>Work</group></item>
                    <item jid="b@example.org" subscription="to"/>
                    <item jid="c@example.org" subscription="none" ask="subscribe"/>
                </query></iq>`));
            sinon.assert.calledOnce(sendToClient);
            const response = sendToClient.firstCall.args[0];
            expect(response.type).toBe("query");
            expect(response.actor.id).toBe("user@example.org");
            expect(response.object).toEqual({ type: "roster", items: [
                { id: "a@example.org", name: "A", subscription: "both", groups: ["Friends", "Work"] },
                { id: "b@example.org", subscription: "to", groups: [] },
                { id: "c@example.org", subscription: "none", ask: "subscribe", groups: [] },
            ] });
            expect(schemas.validateActivityStreamResponse(response)).toBe("");
        });

        it("distinguishes an empty roster from a failed query", () => {
            ih.stanza(parse(`<iq from="user@example.org" type="result" id="roster_2"><query xmlns="jabber:iq:roster"/></iq>`));
            ih.stanza(parse(`<iq type="error" id="roster_3"><error type="cancel"><forbidden/></error></iq>`));
            sinon.assert.calledTwice(sendToClient);
            expect(sendToClient.firstCall.args[0].object).toEqual({ type: "roster", items: [] });
            const failure = sendToClient.secondCall.args[0];
            expect(failure.type).toBe("query");
            expect(failure.object).toEqual({ type: "roster" });
            expect(failure.error).toContain("forbidden");
            expect(schemas.validateActivityStreamResponse(failure)).toBe("");
        });

        it("emits presence updates for roster pushes from the server or own bare JID", () => {
            ih.stanza(
                parse(
                    `<iq to='user@example.org/res' type='set' id='r1'>
                      <query xmlns='jabber:iq:roster'>
                        <item jid='friend@example.org' name='Friend' subscription='both'/>
                      </query>
                    </iq>`,
                ),
            );
            ih.stanza(
                parse(
                    `<iq from='user@example.org' type='set' id='r2'>
                      <query xmlns='jabber:iq:roster'>
                        <item jid='other@example.org' subscription='both'/>
                      </query>
                    </iq>`,
                ),
            );
            sinon.assert.calledTwice(sendToClient);
            expect(sendToClient.getCall(0).args[0].actor.id).toEqual("friend@example.org");
            expect(sendToClient.getCall(0).args[0].object.presence).toEqual("online");
            expect(sendToClient.getCall(1).args[0].actor.id).toEqual("other@example.org");
        });

        it("emits roster activities that pass the responses schema and target the account (#1358, #1359)", () => {
            ih.stanza(
                parse(
                    `<iq type='set' id='r3'>
                      <query xmlns='jabber:iq:roster'>
                        <item jid='friend@example.org' name='Friend' subscription='both'/>
                        <item jid='pending@example.org' subscription='from' ask='subscribe'/>
                        <item jid='new@example.org' subscription='none'/>
                      </query>
                    </iq>`,
                ),
            );
            sinon.assert.calledThrice(sendToClient);
            expect(sendToClient.getCall(0).args[0].object.presence).toEqual("online");
            expect(sendToClient.getCall(1).args[0].object.presence).toEqual("notauthorized");
            expect(sendToClient.getCall(2).args[0].type).toEqual("request-friend");
            for (const call of sendToClient.getCalls()) {
                expect(call.args[0].target).toEqual({ id: "user@example.org", type: "person" });
                expect(schemas.validateActivityStreamResponse(call.args[0])).toEqual("");
            }
        });

        it("ignores roster-shaped IQs from any other sender", () => {
            ih.stanza(
                parse(
                    `<iq from='user@example.org/res' to='user@example.org/res' type='set' id='x0'>
                      <query xmlns='jabber:iq:roster'>
                        <item jid='spoof@corp.example' subscription='both'/>
                      </query>
                    </iq>`,
                ),
            );
            for (const type of ["set", "result", "get", "error"]) {
                ih.stanza(
                    parse(
                        `<iq from='mallory@example.org/pc' to='user@example.org/res' type='${type}' id='roster_x1'>
                          <query xmlns='jabber:iq:roster'>
                            <item jid='ceo@corp.example' name='CEO' subscription='both'/>
                            <item jid='spoof@corp.example' subscription='none'/>
                          </query>
                        </iq>`,
                    ),
                );
            }
            sinon.assert.notCalled(sendToClient);
        });

        it("sends error response for disco#info result with wrong xmlns", () => {
            ih.session?.__roomQueries.set("room_info_999", {
                timer: setTimeout(() => {}, 0),
                kind: "room-info",
                room: "room@conference.example.org",
            });
            const stanza = parse(
                `<iq from='room@conference.example.org' to='user@example.org' type='result' id='room_info_999'>
                  <query xmlns='http://jabber.org/protocol/disco#items'>
                    <item jid='room@conference.example.org/nick'/>
                  </query>
                </iq>`,
            );
            ih.stanza(stanza);
            sinon.assert.calledOnce(sendToClient);
            const arg = sendToClient.getCall(0).args[0];
            expect(arg.type).toEqual("query");
            expect(arg.object.type).toEqual("room-info");
            expect(arg.error).toBeDefined();
        });

        it("groups fields without 'muc#' prefix or underscore into 'custom'", () => {
            ih.session?.__roomQueries.set("room_info_custom", {
                timer: setTimeout(() => {}, 0),
                kind: "room-info",
                room: "room@conference.example.org",
            });
            const stanza = parse(
                `<iq from='room@conference.example.org' to='user@example.org' type='result' id='room_info_custom'>
                  <query xmlns='http://jabber.org/protocol/disco#info'>
                    <x type='result' xmlns='jabber:x:data'>
                      <field var='some_custom_key' type='text-single' label='Custom Key'>
                        <value>custom_val</value>
                      </field>
                      <field var='flatkey' type='text-single' label='Flat Key'>
                        <value>flat_val</value>
                      </field>
                    </x>
                  </query>
                </iq>`,
            );
            ih.stanza(stanza);
            sinon.assert.calledOnce(sendToClient);
            const arg = sendToClient.getCall(0).args[0];
            expect(arg.type).toEqual("query");
            expect(arg.object.custom).toBeDefined();
            expect(arg.object.custom.some_custom_key).toEqual({
                type: "text-single",
                label: "Custom Key",
                value: "custom_val",
            });
            expect(arg.object.custom.flatkey).toEqual({
                type: "text-single",
                label: "Flat Key",
                value: "flat_val",
            });
        });

        it("ignores a forged attendance reply from a peer", () => {
            ih.session?.__roomQueries.set("attendance_live", {
                timer: setTimeout(() => {}, 0),
                kind: "attendance",
                room: "room@conference.example.org",
            });
            ih.stanza(
                parse(
                    `<iq from='mallory@example.org/bot' to='user@example.org' type='result' id='attendance_live'>
                      <query xmlns='http://jabber.org/protocol/disco#items'>
                        <item name='admin'/>
                      </query>
                    </iq>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
            expect(ih.session?.__roomQueries.has("attendance_live")).toBe(true);
        });

        it("ignores an unsolicited attendance reply", () => {
            ih.stanza(
                parse(
                    `<iq from='room@conference.example.org' to='user@example.org' type='result' id='attendance_unsolicited'>
                      <query xmlns='http://jabber.org/protocol/disco#items'>
                        <item name='admin'/>
                      </query>
                    </iq>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
        });

        it("ignores a forged room-info reply from a peer", () => {
            ih.session?.__roomQueries.set("room_info_live", {
                timer: setTimeout(() => {}, 0),
                kind: "room-info",
                room: "room@conference.example.org",
            });
            ih.stanza(
                parse(
                    `<iq from='mallory@example.org/bot' to='user@example.org' type='result' id='room_info_live'>
                      <query xmlns='http://jabber.org/protocol/disco#info'>
                        <identity category='conference' type='text' name='Fake'/>
                      </query>
                    </iq>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
            expect(ih.session?.__roomQueries.has("room_info_live")).toBe(true);
        });

        it("ignores occupant errors and accepts the room's result only once", () => {
            ih.session?.__roomQueries.set("room_info_once", {
                timer: setTimeout(() => {}, 0),
                kind: "room-info",
                room: "room@conference.example.org",
            });
            ih.stanza(parse("<iq from='room@conference.example.org/nick' type='error' id='room_info_once'><error type='cancel'/></iq>"));
            sinon.assert.notCalled(sendToClient);
            const reply = parse(`<iq from='room@conference.example.org' type='result' id='room_info_once'>
                <query xmlns='http://jabber.org/protocol/disco#info'/>
            </iq>`);
            ih.stanza(reply);
            ih.stanza(reply);
            sinon.assert.calledOnce(sendToClient);
        });

        it("accepts a room-info reply whose room JID differs only in case", () => {
            ih.session?.__roomQueries.set("room_info_case", {
                timer: setTimeout(() => {}, 0),
                kind: "room-info",
                room: "room@conference.example.org",
            });
            ih.stanza(
                parse(
                    `<iq from='ROOM@CONFERENCE.EXAMPLE.ORG' to='user@example.org' type='result' id='room_info_case'>
                      <query xmlns='http://jabber.org/protocol/disco#info'>
                        <identity category='conference' type='text' name='Room'/>
                      </query>
                    </iq>`,
                ),
            );
            sinon.assert.calledOnce(sendToClient);
        });
    });

    describe("Attendance query IDs", () => {
        it("uses distinct attendance IDs and routes matching responses", async () => {
            const send = sinon.fake.resolves();
            const xmlFake = sinon.fake(
                (
                    name: string,
                    attrs?: Record<string, string | undefined>,
                    ...children: XmppElement[]
                ) => ({ name, attrs, children }) as unknown as XmppElement,
            );

            class TestXMPP extends XMPP {
                protected createXml(): void {
                    this.__xml = xmlFake as unknown as typeof this.__xml;
                }
            }

            const xp = new TestXMPP({
                id: "user@example.org",
                log: { debug: sinon.fake(), error: sinon.fake(), warn: sinon.fake(), info: sinon.fake() },
                sendToClient: sinon.fake(),
                updateActor: sinon.fake.resolves(),
            });
            xp.__client = {
                send,
            } as unknown as XmppClientInstance;

            const job = {
                actor: {
                    id: "user@example.org",
                    type: "person",
                },
                target: {
                    id: "room@conference.example.org",
                    type: "room",
                },
                object: {
                    type: "attendance",
                },
            };

            await new Promise<void>((resolve, reject) => {
                xp.query(job as never, (err) => {
                    if (err) {
                        reject(err);
                        return;
                    }
                    resolve();
                });
            });
            await new Promise<void>((resolve, reject) => {
                xp.query(job as never, (err) => {
                    if (err) {
                        reject(err);
                        return;
                    }
                    resolve();
                });
            });

            const firstId = send.getCall(0).args[0].attrs.id;
            const secondId = send.getCall(1).args[0].attrs.id;

            expect(firstId).toMatch(/^attendance_/);
            expect(secondId).toMatch(/^attendance_/);
            expect(firstId).not.toEqual(secondId);

            const sendToClient = sinon.fake();
            const session = makeSession({ sendToClient });
            session.__roomQueries.set(firstId, {
                timer: setTimeout(() => {}, 0),
                kind: "attendance",
                room: "room@conference.example.org",
            });
            session.__roomQueries.set(secondId, {
                timer: setTimeout(() => {}, 0),
                kind: "attendance",
                room: "room@conference.example.org",
            });
            const ih = new IncomingHandlers(session);
            ih.stanza(
                parse(
                    `<iq from='room@conference.example.org' to='user@example.org' type='result' id='${firstId}'>
                      <query xmlns='http://jabber.org/protocol/disco#items'>
                        <item jid='room@conference.example.org/one' name='one'/>
                      </query>
                    </iq>`,
                ),
            );
            ih.stanza(
                parse(
                    `<iq from='room@conference.example.org' to='user@example.org' type='result' id='${secondId}'>
                      <query xmlns='http://jabber.org/protocol/disco#items'>
                        <item jid='room@conference.example.org/two' name='two'/>
                      </query>
                    </iq>`,
                ),
            );

            sinon.assert.calledTwice(sendToClient);
            expect(sendToClient.getCall(0).args[0].object.members).toEqual(["one"]);
            expect(sendToClient.getCall(1).args[0].object.members).toEqual(["two"]);
        });
    });

    describe("Room presence actor type via __knownRooms", () => {
        let ih: IncomingHandlers;
        let session: XmppHandlerSession;
        const ROOM_JID = "test@conference.example.org";
        const PERSON_JID = "user@example.org";

        beforeEach(() => {
            session = makeSession();
            ih = new IncomingHandlers(session);
        });

        it("presence from an unknown JID is typed as person", () => {
            const stanza = parse(
                `<presence from="${PERSON_JID}" to="me@example.org"/>`,
            );
            ih.stanza(stanza);
            sinon.assert.calledOnce(session.sendToClient as ReturnType<typeof sinon.fake>);
            expect((session.sendToClient as ReturnType<typeof sinon.fake>).getCall(0).args[0].actor.type).toEqual(
                "person",
            );
        });

        it("presence from a registered room JID is typed as room", () => {
            session.__knownRooms.add(ROOM_JID);
            const stanza = parse(
                `<presence from="${ROOM_JID}/Nick" to="me@example.org"/>`,
            );
            ih.stanza(stanza);
            sinon.assert.calledOnce(session.sendToClient as ReturnType<typeof sinon.fake>);
            expect((session.sendToClient as ReturnType<typeof sinon.fake>).getCall(0).args[0].actor.type).toEqual(
                "room",
            );
        });

        it("presence from a joined room is typed as room when only the case differs", () => {
            session.__knownRooms.add(ROOM_JID);
            const stanza = parse(
                `<presence from="Test@Conference.Example.org/Nick" to="me@example.org"/>`,
            );
            ih.stanza(stanza);
            expect((session.sendToClient as ReturnType<typeof sinon.fake>).getCall(0).args[0].actor.type).toEqual(
                "room",
            );
        });

        it("strips resource from JID before looking up in __knownRooms", () => {
            session.__knownRooms.add(ROOM_JID);
            const stanza = parse(
                `<presence from="${ROOM_JID}/SomeMember" to="me@example.org"/>`,
            );
            ih.stanza(stanza);
            expect((session.sendToClient as ReturnType<typeof sinon.fake>).getCall(0).args[0].actor.type).toEqual(
                "room",
            );
        });

        it("presence from a JID removed from __knownRooms reverts to person", () => {
            session.__knownRooms.add(ROOM_JID);
            session.__knownRooms.delete(ROOM_JID);
            const stanza = parse(
                `<presence from="${ROOM_JID}" to="me@example.org"/>`,
            );
            ih.stanza(stanza);
            expect((session.sendToClient as ReturnType<typeof sinon.fake>).getCall(0).args[0].actor.type).toEqual(
                "person",
            );
        });

        it("multiple rooms in __knownRooms are each typed correctly", () => {
            const ROOM_A = "room-a@conference.example.org";
            const ROOM_B = "room-b@conference.example.org";
            session.__knownRooms.add(ROOM_A);
            session.__knownRooms.add(ROOM_B);

            const stanzaA = parse(
                `<presence from="${ROOM_A}/Nick" to="me@example.org"/>`,
            );
            const stanzaB = parse(
                `<presence from="${ROOM_B}/Nick" to="me@example.org"/>`,
            );
            const stanzaP = parse(
                `<presence from="${PERSON_JID}" to="me@example.org"/>`,
            );

            ih.stanza(stanzaA);
            ih.stanza(stanzaB);
            ih.stanza(stanzaP);

            const calls = (session.sendToClient as ReturnType<typeof sinon.fake>).getCalls();
            expect(calls[0].args[0].actor.type).toEqual("room");
            expect(calls[1].args[0].actor.type).toEqual("room");
            expect(calls[2].args[0].actor.type).toEqual("person");
        });

        it("group presence from a joined room (no 'to' attr) sets actor.name from resource", () => {
            session.__knownRooms.add("speedboat@conference.xmpp.example.org");
            const stanza = parse(
                `<presence from='speedboat@conference.xmpp.example.org/user123'><show>chat</show> <status>brrroom!</status></presence>`,
            );
            ih.stanza(stanza);
            const msg = (session.sendToClient as ReturnType<typeof sinon.fake>).getCall(0).args[0];
            expect(msg.actor.type).toEqual("room");
            expect(msg.actor.name).toEqual("user123");
            expect(msg.object.presence).toEqual("chat");
            expect(msg.object.content).toEqual("brrroom!");
            expect(msg.target).toBeUndefined();
        });

        it("presence object has the correct structure", () => {
            session.__knownRooms.add(ROOM_JID);
            const stanza = parse(
                `<presence from="${ROOM_JID}/Nick" to="me@example.org"><show>away</show><status>Be right back</status></presence>`,
            );
            ih.stanza(stanza);
            const msg = (session.sendToClient as ReturnType<typeof sinon.fake>).getCall(0).args[0];
            expect(msg.type).toEqual("update");
            expect(msg.actor.type).toEqual("room");
            expect(msg.actor.id).toEqual(`${ROOM_JID}/Nick`);
            expect(msg.object.type).toEqual("presence");
            expect(msg.object.presence).toEqual("away");
            expect(msg.object.content).toEqual("Be right back");
            expect(msg.target.id).toEqual("me@example.org");
            expect(msg.target.type).toEqual("person");
        });
    });

    describe("Error handling edge cases", () => {
        it("close() should handle undefined session gracefully", () => {
            const ih = new IncomingHandlers();
            ih.session = undefined;
            expect(() => ih.close()).not.toThrow();
        });

        it("close() should handle session without actor gracefully", () => {
            const log = { debug: sinon.fake(), error: sinon.fake(), warn: sinon.fake(), info: sinon.fake() };
            const ih = new IncomingHandlers(
                makeSession({ log, actor: undefined }),
            );
            expect(() => ih.close()).not.toThrow();
            sinon.assert.calledWith(
                log.debug,
                "received close event with no handler specified",
            );
        });

        it("close() should handle session without connection gracefully", () => {
            const ih = new IncomingHandlers(
                makeSession({ actor: { id: "test@example.com", type: "person" } }),
            );
            expect(() => ih.close()).not.toThrow();
        });

        it("close() should handle session with invalid connection gracefully", () => {
            const ih = new IncomingHandlers(
                makeSession({
                    actor: { id: "test@example.com", type: "person" },
                    connection: { disconnect: undefined },
                }),
            );
            expect(() => ih.close()).not.toThrow();
        });
    });

    describe("MAM history queries", () => {
        let ih: IncomingHandlers;
        let sendToClient: ReturnType<typeof sinon.fake>;

        beforeEach(() => {
            sendToClient = sinon.fake();
            ih = new IncomingHandlers(makeSession({ sendToClient }));
        });

        it("ignores a streamed result for an unknown query", () => {
            ih.stanza(
                parse(
                    `<message to="user@example.org"><result xmlns="urn:xmpp:mam:2" queryid="mam_unknown" id="a"><forwarded xmlns="urn:xmpp:forward:0"><message from="friend@example.org/phone" type="chat" id="m"><body>hi</body></message></forwarded></result></message>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
        });

        it("ignores a streamed result without a queryid", () => {
            // Conformant servers MUST echo the queryid the client sent; a result
            // without one is unsolicited (XEP-0313 §8.2), even with a single
            // query in flight.
            ih.session?.__mamQueries.set("mam_only", {
                target: { id: "friend@example.org", type: "person" },
                archive: "user@example.org",
            });
            ih.stanza(
                parse(
                    `<message to="user@example.org" from="user@example.org"><result xmlns="urn:xmpp:mam:0" id="a"><forwarded xmlns="urn:xmpp:forward:0"><message from="friend@example.org/phone" type="chat" id="m"><body>hi</body></message></forwarded></result></message>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
        });

        it("rejects a streamed result not sent by the queried archive", () => {
            ih.session?.__mamQueries.set("mam_guard", {
                target: { id: "room@conference.example.org", type: "room" },
                archive: "room@conference.example.org",
            });
            const forged = (from: string) =>
                parse(
                    `<message to="user@example.org" from="${from}"><result xmlns="urn:xmpp:mam:2" queryid="mam_guard" id="a"><forwarded xmlns="urn:xmpp:forward:0"><delay xmlns="urn:xmpp:delay" stamp="2020-01-01T00:00:00Z"/><message xmlns="jabber:client" from="room@conference.example.org/alice" type="groupchat" id="m"><body>forged</body></message></forwarded></result></message>`,
                );

            // A room occupant's from is `<room>/<nick>`, not the archive entity.
            ih.stanza(forged("room@conference.example.org/mallory"));
            // An unrelated peer.
            ih.stanza(forged("mallory@example.org"));

            sinon.assert.notCalled(sendToClient);
        });

        it("rejects a streamed result when the query archive is unknown", () => {
            ih.session?.__mamQueries.set("mam_noarchive", {
                target: { id: "room@conference.example.org", type: "room" },
            });
            ih.stanza(
                parse(
                    `<message to="user@example.org" from="room@conference.example.org"><result xmlns="urn:xmpp:mam:2" queryid="mam_noarchive" id="a"><forwarded xmlns="urn:xmpp:forward:0"><message from="room@conference.example.org/alice" type="groupchat" id="m"><body>hi</body></message></forwarded></result></message>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
        });

        it("drops the query from the registry once fin arrives", () => {
            ih.session?.__mamQueries.set("mam_done", {
                target: { id: "room@conference.example.org", type: "room" },
                archive: "room@conference.example.org",
            });
            ih.stanza(
                parse(
                    `<iq from="room@conference.example.org" to="user@example.org" type="result" id="mam_done"><fin xmlns="urn:xmpp:mam:2" complete="true"/></iq>`,
                ),
            );
            expect(ih.session?.__mamQueries.has("mam_done")).toBe(false);
        });

        it("ignores a MAM completion from a sender that is not the archive", () => {
            ih.session?.__mamQueries.set("mam_spoof", {
                target: { id: "room@conference.example.org", type: "room" },
                archive: "room@conference.example.org",
            });
            ih.stanza(
                parse(
                    `<iq from="mallory@example.org" to="user@example.org" type="result" id="mam_spoof"><fin xmlns="urn:xmpp:mam:2" complete="true"/></iq>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
            expect(ih.session?.__mamQueries.has("mam_spoof")).toBe(true);
        });

        it("accepts a 1:1 fin whose from attribute is omitted", () => {
            ih.session?.__mamQueries.set("mam_ownfin", {
                target: { id: "friend@example.org", type: "person" },
                archive: "user@example.org",
            });
            ih.stanza(
                parse(
                    `<iq to="user@example.org" type="result" id="mam_ownfin"><fin xmlns="urn:xmpp:mam:2" complete="true"/></iq>`,
                ),
            );
            sinon.assert.calledOnce(sendToClient);
            const arg = sendToClient.getCall(0).args[0];
            expect(arg.type).toEqual("query");
            expect(arg.object.type).toEqual("mam");
            expect(ih.session?.__mamQueries.has("mam_ownfin")).toBe(false);
        });

        it("rejects a room result whose from attribute is omitted", () => {
            ih.session?.__mamQueries.set("mam_room_nofrom", {
                target: { id: "room@conference.example.org", type: "room" },
                archive: "room@conference.example.org",
            });
            ih.stanza(
                parse(
                    `<message to="user@example.org"><result xmlns="urn:xmpp:mam:2" queryid="mam_room_nofrom" id="a"><forwarded xmlns="urn:xmpp:forward:0"><message from="room@conference.example.org/alice" type="groupchat" id="m"><body>hi</body></message></forwarded></result></message>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
        });

        it("rejects a room fin whose from attribute is omitted", () => {
            ih.session?.__mamQueries.set("mam_room_nofrom_fin", {
                target: { id: "room@conference.example.org", type: "room" },
                archive: "room@conference.example.org",
            });
            ih.stanza(
                parse(
                    `<iq to="user@example.org" type="result" id="mam_room_nofrom_fin"><fin xmlns="urn:xmpp:mam:2" complete="true"/></iq>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
            expect(ih.session?.__mamQueries.has("mam_room_nofrom_fin")).toBe(
                true,
            );
        });

        it("attributes a result to the sender when the query recorded no target", () => {
            ih.session?.__mamQueries.set("mam_notarget_peer", {
                archive: "user@example.org",
            });
            ih.stanza(
                parse(
                    `<message to="user@example.org" from="user@example.org"><result xmlns="urn:xmpp:mam:2" queryid="mam_notarget_peer" id="a"><forwarded xmlns="urn:xmpp:forward:0"><message from="friend@example.org/phone" to="user@example.org" type="chat" id="m"><body>hi</body></message></forwarded></result></message>`,
                ),
            );
            sinon.assert.calledOnce(sendToClient);
            expect(sendToClient.getCall(0).args[0].target).toEqual({
                id: "friend@example.org",
                type: "person",
            });
        });

        it("attributes our own archived message to the peer (inner to)", () => {
            ih.session?.__mamQueries.set("mam_notarget_own", {
                archive: "user@example.org",
            });
            ih.stanza(
                parse(
                    `<message to="user@example.org" from="user@example.org"><result xmlns="urn:xmpp:mam:2" queryid="mam_notarget_own" id="a"><forwarded xmlns="urn:xmpp:forward:0"><message from="user@example.org/phone" to="friend@example.org" type="chat" id="m"><body>hey</body></message></forwarded></result></message>`,
                ),
            );
            sinon.assert.calledOnce(sendToClient);
            expect(sendToClient.getCall(0).args[0].target).toEqual({
                id: "friend@example.org",
                type: "person",
            });
        });

        it("still routes a plain (non-MAM) message normally", () => {
            ih.stanza(
                parse(
                    `<message from="radical@example.org/thinkpad" to="user@example.org" type="chat" id="m1"><body>ohai</body></message>`,
                ),
            );
            sinon.assert.calledOnce(sendToClient);
            expect(sendToClient.getCall(0).args[0].type).toEqual("send");
            expect(sendToClient.getCall(0).args[0].object.content).toEqual(
                "ohai",
            );
        });

        const roomEntry = () => ({
            target: { id: "room@conference.example.org", type: "room" },
            archive: "room@conference.example.org",
        });
        const register = (id: string, entry: Record<string, unknown>) =>
            ih.session?.__mamQueries.set(id, entry as never);

        it("re-arms the idle timeout on each matching result", () => {
            const resetTimer = sinon.fake();
            register("mam_idle", { ...roomEntry(), resetTimer });
            ih.stanza(
                parse(
                    `<message to="user@example.org" from="room@conference.example.org"><result xmlns="urn:xmpp:mam:2" queryid="mam_idle" id="arch-1"><forwarded xmlns="urn:xmpp:forward:0"><message from="room@conference.example.org/alice" type="groupchat" id="m1"><body>hi</body></message></forwarded></result></message>`,
                ),
            );
            sinon.assert.calledOnce(resetTimer);
        });

        it("does not re-arm the timeout for a result from another archive", () => {
            const resetTimer = sinon.fake();
            register("mam_idle_bad", { ...roomEntry(), resetTimer });
            ih.stanza(
                parse(
                    `<message to="user@example.org" from="mallory@example.org"><result xmlns="urn:xmpp:mam:2" queryid="mam_idle_bad" id="arch-1"><forwarded xmlns="urn:xmpp:forward:0"><message from="room@conference.example.org/alice" type="groupchat" id="m1"><body>hi</body></message></forwarded></result></message>`,
                ),
            );
            sinon.assert.notCalled(resetTimer);
        });

        it("accepts a result whose archive differs only in case", () => {
            register("mam_case", roomEntry());
            ih.stanza(
                parse(
                    `<message to="user@example.org" from="ROOM@CONFERENCE.EXAMPLE.ORG"><result xmlns="urn:xmpp:mam:2" queryid="mam_case" id="arch-case"><forwarded xmlns="urn:xmpp:forward:0"><message from="room@conference.example.org/alice" type="groupchat" id="mc"><body>hi</body></message></forwarded></result></message>`,
                ),
            );
            sinon.assert.calledOnce(sendToClient);
        });

        it("prefers the result id over an inner stanza-id", () => {
            register("mam_sid", roomEntry());
            ih.stanza(
                parse(
                    `<message to="user@example.org" from="room@conference.example.org"><result xmlns="urn:xmpp:mam:2" queryid="mam_sid" id="arch-x"><forwarded xmlns="urn:xmpp:forward:0"><message from="room@conference.example.org/alice" type="groupchat" id="m"><body>hi</body><stanza-id xmlns="urn:xmpp:sid:0" id="other" by="someone@else.example"/></message></forwarded></result></message>`,
                ),
            );
            const object = sendToClient.getCall(0).args[0].object;
            expect(object["xmpp:stanza-id"]).toEqual("arch-x");
            expect(object["xmpp:mam"]).toEqual({});
        });

        it("falls back to a stanza-id from the queried archive", () => {
            register("mam_by", roomEntry());
            ih.stanza(
                parse(
                    `<message to="user@example.org" from="room@conference.example.org"><result xmlns="urn:xmpp:mam:2" queryid="mam_by"><forwarded xmlns="urn:xmpp:forward:0"><message from="room@conference.example.org/alice" type="groupchat" id="m"><body>hi</body><stanza-id xmlns="urn:xmpp:sid:0" id="mine" by="room@conference.example.org"/><stanza-id xmlns="urn:xmpp:sid:0" id="other" by="elsewhere.example"/></message></forwarded></result></message>`,
                ),
            );
            expect(
                sendToClient.getCall(0).args[0].object["xmpp:stanza-id"],
            ).toEqual("mine");
        });

        it("ignores a non-numeric count and treats complete=1 as true", () => {
            register("mam_badcount", roomEntry());
            ih.stanza(
                parse(
                    `<iq from="room@conference.example.org" to="user@example.org" type="result" id="mam_badcount"><fin xmlns="urn:xmpp:mam:2" complete="1"><set xmlns="http://jabber.org/protocol/rsm"><count>n/a</count><first>a</first></set></fin></iq>`,
                ),
            );
            const object = sendToClient.getCall(0).args[0].object;
            expect(object.complete).toBeTrue();
            expect(object.count).toBeUndefined();
            expect(object.first).toEqual("a");
        });

        it("labels a whole-archive groupchat result as a room", () => {
            register("mam_whole", { archive: "user@example.org" });
            ih.stanza(
                parse(
                    `<message to="user@example.org" from="user@example.org"><result xmlns="urn:xmpp:mam:2" queryid="mam_whole" id="a"><forwarded xmlns="urn:xmpp:forward:0"><message from="room@conference.example.org/alice" type="groupchat" id="m"><body>hi</body></message></forwarded></result></message>`,
                ),
            );
            const activity = sendToClient.getCall(0).args[0];
            expect(activity.target).toEqual({
                id: "room@conference.example.org",
                type: "room",
            });
            expect(activity.actor.name).toEqual("alice");
        });

        it("attributes a whole-archive self-sent 1:1 result to the peer", () => {
            register("mam_self", { archive: "user@example.org" });
            ih.stanza(
                parse(
                    `<message to="user@example.org" from="user@example.org"><result xmlns="urn:xmpp:mam:2" queryid="mam_self" id="a"><forwarded xmlns="urn:xmpp:forward:0"><message from="user@example.org/phone" to="friend@example.org" type="chat" id="m"><body>hi</body></message></forwarded></result></message>`,
                ),
            );
            expect(sendToClient.getCall(0).args[0].target).toEqual({
                id: "friend@example.org",
                type: "person",
            });
        });

        it("completion falls back to the archive when no target was recorded", () => {
            register("mam_notarget", { archive: "user@example.org" });
            ih.stanza(
                parse(
                    `<iq to="user@example.org" type="result" id="mam_notarget"><fin xmlns="urn:xmpp:mam:2" complete="true"/></iq>`,
                ),
            );
            expect(sendToClient.getCall(0).args[0].actor).toEqual({
                id: "user@example.org",
                type: "person",
            });
        });

        it("delivers a live message carrying a stray MAM result child", () => {
            ih.stanza(
                parse(
                    `<message from="radical@example.org/thinkpad" to="user@example.org" type="chat" id="m1"><body>ohai</body><result xmlns="urn:xmpp:mam:2" queryid="mam_not_open"/></message>`,
                ),
            );
            sinon.assert.calledOnce(sendToClient);
            const activity = sendToClient.getCall(0).args[0];
            expect(activity.type).toEqual("send");
            expect(activity.object.content).toEqual("ohai");
            expect(activity.object["xmpp:mam"]).toBeUndefined();
        });

        const roomQueryEntry = (queryId?: string) => ({
            target: { id: "room@conference.example.org", type: "room" },
            archive: "room@conference.example.org",
            queryId,
        });

        it("echoes an empty correlation token on the completion", () => {
            ih.session?.__mamQueries.set("mam_empty_fin", roomQueryEntry(""));
            ih.stanza(
                parse(
                    `<iq from="room@conference.example.org" to="user@example.org" type="result" id="mam_empty_fin"><fin xmlns="urn:xmpp:mam:2" complete="true"/></iq>`,
                ),
            );
            expect(sendToClient.getCall(0).args[0].object.queryId).toEqual("");
        });

        it("echoes an empty correlation token on the error", () => {
            ih.session?.__mamQueries.set("mam_empty_err", roomQueryEntry(""));
            ih.stanza(
                parse(
                    `<iq from="room@conference.example.org" to="user@example.org" type="error" id="mam_empty_err"><error type="cancel"><service-unavailable xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error></iq>`,
                ),
            );
            expect(sendToClient.getCall(0).args[0].object.queryId).toEqual("");
        });

        it("echoes an empty correlation token on an archived result", () => {
            ih.session?.__mamQueries.set("mam_empty_res", roomQueryEntry(""));
            ih.stanza(
                parse(
                    `<message to="user@example.org" from="room@conference.example.org"><result xmlns="urn:xmpp:mam:2" queryid="mam_empty_res" id="a1"><forwarded xmlns="urn:xmpp:forward:0"><message from="room@conference.example.org/alice" type="groupchat" id="m1"><body>hi</body></message></forwarded></result></message>`,
                ),
            );
            expect(sendToClient.getCall(0).args[0].object["xmpp:mam"]).toEqual({
                queryId: "",
            });
        });

        it("omits a negative count from the completion", () => {
            ih.session?.__mamQueries.set("mam_negcount", roomQueryEntry());
            ih.stanza(
                parse(
                    `<iq from="room@conference.example.org" to="user@example.org" type="result" id="mam_negcount"><fin xmlns="urn:xmpp:mam:2" complete="true"><set xmlns="http://jabber.org/protocol/rsm"><count>-1</count><first>a</first></set></fin></iq>`,
                ),
            );
            const object = sendToClient.getCall(0).args[0].object;
            expect(object.count).toBeUndefined();
            expect(object.first).toEqual("a");
        });
    });

    describe("Live stanza-id selection (XEP-0359)", () => {
        let ih: IncomingHandlers;
        let sendToClient: ReturnType<typeof sinon.fake>;

        beforeEach(() => {
            sendToClient = sinon.fake();
            ih = new IncomingHandlers(makeSession({ sendToClient }));
        });

        it("selects the account's own stanza-id for a 1:1 message", () => {
            ih.stanza(
                parse(
                    `<message from="radical@example.org/thinkpad" to="user@example.org" type="chat" id="m1"><stanza-id xmlns="urn:xmpp:sid:0" id="foreign" by="elsewhere.example"/><stanza-id xmlns="urn:xmpp:sid:0" id="own" by="user@example.org"/><body>hi</body></message>`,
                ),
            );
            expect(
                sendToClient.getCall(0).args[0].object["xmpp:stanza-id"],
            ).toEqual("own");
        });

        it("selects the room's stanza-id for a groupchat message", () => {
            ih.stanza(
                parse(
                    `<message from="room@conference.example.org/alice" to="user@example.org/desktop" type="groupchat" id="m1"><stanza-id xmlns="urn:xmpp:sid:0" id="foreign" by="elsewhere.example"/><stanza-id xmlns="urn:xmpp:sid:0" id="room" by="room@conference.example.org"/><body>hi</body></message>`,
                ),
            );
            expect(
                sendToClient.getCall(0).args[0].object["xmpp:stanza-id"],
            ).toEqual("room");
        });

        it("omits a stanza-id whose by matches neither the room nor the account", () => {
            ih.stanza(
                parse(
                    `<message from="radical@example.org/thinkpad" to="user@example.org" type="chat" id="m1"><stanza-id xmlns="urn:xmpp:sid:0" id="foreign" by="elsewhere.example"/><body>hi</body></message>`,
                ),
            );
            expect(
                sendToClient.getCall(0).args[0].object["xmpp:stanza-id"],
            ).toBeUndefined();
        });
    });

    describe("XEP-0490 displayed state", () => {
        let ih: IncomingHandlers;
        let sendToClient: ReturnType<typeof sinon.fake>;
        let session: XmppHandlerSession;

        beforeEach(() => {
            sendToClient = sinon.fake();
            session = makeSession({ sendToClient });
            ih = new IncomingHandlers(session);
        });

        it("ignores a notification spoofed from a non-own JID", () => {
            ih.stanza(
                parse(
                    `<message from="mallory@example.org" type="headline"><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:mds:displayed:0"><item id="romeo@montegue.lit"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" id="mds-x" by="user@example.org"/></displayed></item></items></event></message>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
        });

        it("ignores a PEP event for a different node", () => {
            ih.stanza(
                parse(
                    `<message from="user@example.org" type="headline"><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:something-else:0"><item id="x"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" id="y" by="user@example.org"/></displayed></item></items></event></message>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
        });

        it("skips items without a stanza-id", () => {
            ih.stanza(
                parse(
                    `<message from="user@example.org" type="headline"><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:mds:displayed:0"><item id="romeo@montegue.lit"><displayed xmlns="urn:xmpp:mds:displayed:0"/></item></items></event></message>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
        });

        it("emits a completion with an error for a failed catch-up", () => {
            session.__accountQueries.set("displayed_query_err", {
                object: { type: "displayed" },
                timer: setTimeout(() => {}, 0),
            });
            ih.stanza(
                parse(
                    `<iq from="user@example.org" to="user@example.org/res" type="error" id="displayed_query_err"><error type="cancel"><forbidden xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error></iq>`,
                ),
            );
            sinon.assert.calledOnce(sendToClient);
            const arg = sendToClient.getCall(0).args[0];
            expect(arg.type).toEqual("query");
            expect(arg.object.type).toEqual("displayed");
            expect(arg.error).toBeDefined();
        });

        it("reports an empty state when the displayed node does not exist yet", () => {
            session.__accountQueries.set("displayed_query_nonode", {
                object: { type: "displayed" },
                timer: setTimeout(() => {}, 0),
            });
            ih.stanza(
                parse(
                    `<iq from="user@example.org" to="user@example.org/res" type="error" id="displayed_query_nonode"><error type="cancel"><item-not-found xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error></iq>`,
                ),
            );
            sinon.assert.calledOnce(sendToClient);
            const arg = sendToClient.getCall(0).args[0];
            expect(arg.type).toEqual("query");
            expect(arg.error).toBeUndefined();
            expect(arg.object).toEqual({ type: "displayed", entries: [] });
        });

        it("ignores a catch-up result for an unknown query id", () => {
            ih.stanza(
                parse(
                    `<iq to="user@example.org" type="result" id="displayed_query_unsolicited"><pubsub xmlns="http://jabber.org/protocol/pubsub"><items node="urn:xmpp:mds:displayed:0"><item id="romeo@montegue.lit"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" id="forged" by="user@example.org"/></displayed></item></items></pubsub></iq>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
        });

        it("ignores a catch-up result spoofed from a non-own sender", () => {
            session.__accountQueries.set("displayed_query_spoof", {
                object: { type: "displayed" },
                timer: setTimeout(() => {}, 0),
            });
            ih.stanza(
                parse(
                    `<iq from="mallory@example.org" to="user@example.org" type="result" id="displayed_query_spoof"><pubsub xmlns="http://jabber.org/protocol/pubsub"><items node="urn:xmpp:mds:displayed:0"><item id="romeo@montegue.lit"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" id="forged" by="user@example.org"/></displayed></item></items></pubsub></iq>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
            expect(session.__accountQueries.has("displayed_query_spoof")).toBe(
                true,
            );
        });

        it("emits a completion with an error for a failed server-info query", () => {
            session.__accountQueries.set("server_info_err", {
                object: { type: "server-info" },
                timer: setTimeout(() => {}, 0),
            });
            ih.stanza(
                parse(
                    `<iq from="user@example.org" to="user@example.org/res" type="error" id="server_info_err"><error type="cancel"><service-unavailable xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error></iq>`,
                ),
            );
            sinon.assert.calledOnce(sendToClient);
            const arg = sendToClient.getCall(0).args[0];
            expect(arg.type).toEqual("query");
            expect(arg.object.type).toEqual("server-info");
            expect(arg.error).toBeDefined();
        });

        it("ignores a server-info result spoofed from a non-own sender", () => {
            session.__accountQueries.set("server_info_spoof", {
                object: { type: "server-info" },
                timer: setTimeout(() => {}, 0),
            });
            ih.stanza(
                parse(
                    `<iq from="mallory@example.org" to="user@example.org" type="result" id="server_info_spoof"><query xmlns="http://jabber.org/protocol/disco#info"><feature var="http://jabber.org/protocol/pubsub#publish-options"/></query></iq>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
        });

        it("ignores a replayed catch-up result after it was consumed", () => {
            session.__accountQueries.set("displayed_query_replay", {
                object: { type: "displayed" },
                timer: setTimeout(() => {}, 0),
            });
            const stanza =
                `<iq to="user@example.org" type="result" id="displayed_query_replay"><pubsub xmlns="http://jabber.org/protocol/pubsub"><items node="urn:xmpp:mds:displayed:0"><item id="romeo@montegue.lit"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" id="mds-1" by="user@example.org"/></displayed></item></items></pubsub></iq>`;
            ih.stanza(parse(stanza));
            sinon.assert.calledOnce(sendToClient);
            ih.stanza(parse(stanza));
            sinon.assert.calledOnce(sendToClient);
        });

        it("resolves a pending publish on the IQ result", () => {
            const settle = sinon.fake();
            session.__displayedPublishes.set("displayed_publish_1", {
                settle,
                timer: setTimeout(() => {}, 0),
            });
            ih.stanza(
                parse(
                    `<iq to="user@example.org/res" type="result" id="displayed_publish_1"/>`,
                ),
            );
            sinon.assert.calledOnce(settle);
            expect(settle.getCall(0).args).toEqual([]);
            expect(session.__displayedPublishes.has("displayed_publish_1")).toBe(
                false,
            );
        });

        it("resolves a pending publish with the error on an IQ error", () => {
            const settle = sinon.fake();
            session.__displayedPublishes.set("displayed_publish_2", {
                settle,
                timer: setTimeout(() => {}, 0),
            });
            ih.stanza(
                parse(
                    `<iq to="user@example.org/res" type="error" id="displayed_publish_2"><error type="cancel"><not-allowed xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error></iq>`,
                ),
            );
            sinon.assert.calledOnce(settle);
            expect(String(settle.getCall(0).args[0])).toContain("not-allowed");
            expect(session.__displayedPublishes.has("displayed_publish_2")).toBe(
                false,
            );
        });

        it("ignores a publish result for an unknown id", () => {
            ih.stanza(
                parse(
                    `<iq to="user@example.org/res" type="result" id="displayed_publish_unknown"/>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
        });

        it("ignores a publish result from a non-own sender", () => {
            const settle = sinon.fake();
            session.__displayedPublishes.set("displayed_publish_spoof", {
                settle,
                timer: setTimeout(() => {}, 0),
            });
            ih.stanza(
                parse(
                    `<iq from="mallory@example.org" to="user@example.org/res" type="result" id="displayed_publish_spoof"/>`,
                ),
            );
            sinon.assert.notCalled(settle);
            // A spoofed sender must not consume the real pending publish.
            expect(
                session.__displayedPublishes.has("displayed_publish_spoof"),
            ).toBe(true);
        });

        it("accepts a notification whose own bare JID differs only in case", () => {
            ih.stanza(
                parse(
                    `<message from="USER@EXAMPLE.ORG" type="headline"><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:mds:displayed:0"><item id="romeo@montegue.lit"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" by="user@example.org" id="mds-case"/></displayed></item></items></event></message>`,
                ),
            );
            sinon.assert.calledOnce(sendToClient);
        });

        it("ignores a displayed notification from a resource-qualified own JID", () => {
            ih.stanza(
                parse(
                    `<message from="user@example.org/phone" type="headline"><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:mds:displayed:0"><item id="romeo@montegue.lit"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" by="user@example.org" id="mds-full"/></displayed></item></items></event></message>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
        });

        it("delivers a peer's chat message carrying a displayed-event child", () => {
            ih.stanza(
                parse(
                    `<message from="mallory@example.org/phone" to="user@example.org" type="chat" id="m1"><body>ohai</body><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:mds:displayed:0"/></event></message>`,
                ),
            );
            sinon.assert.calledOnce(sendToClient);
            const activity = sendToClient.getCall(0).args[0];
            expect(activity.type).toEqual("send");
            expect(activity.object.content).toEqual("ohai");
        });

        it("keeps a full-JID MUC private-message item and types it person", () => {
            ih.session?.__mucRooms.add("room@conference.example.org");
            ih.stanza(
                parse(
                    `<message from="user@example.org" type="headline"><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:mds:displayed:0"><item id="room@conference.example.org/alice"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" by="room@conference.example.org" id="mds-pm"/></displayed></item></items></event></message>`,
                ),
            );
            expect(sendToClient.getCall(0).args[0].target).toEqual({
                id: "room@conference.example.org/alice",
                type: "person",
            });
        });

        it("types a room from its stanza-id issuer before this device joins", () => {
            ih.stanza(
                parse(
                    `<message from="user@example.org" type="headline"><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:mds:displayed:0"><item id="room@conference.example.org"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" by="room@conference.example.org" id="mds-room"/></displayed></item></items></event></message>`,
                ),
            );
            expect(sendToClient.getCall(0).args[0].target).toEqual({
                id: "room@conference.example.org",
                type: "room",
            });
        });

        it("preserves a MUC private message's full JID before this device joins", () => {
            // `by` is the account (a MUC PM is an ordinary chat stanza), so only
            // the item id carries the occupant: it must be kept verbatim.
            ih.stanza(
                parse(
                    `<message from="user@example.org" type="headline"><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:mds:displayed:0"><item id="room@conference.example.org/alice"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" by="user@example.org" id="mds-pm-early"/></displayed></item></items></event></message>`,
                ),
            );
            expect(sendToClient.getCall(0).args[0].target).toEqual({
                id: "room@conference.example.org/alice",
                type: "person",
            });
        });

        it("does not collapse two occupants of the same room into one chat", () => {
            for (const occupant of ["alice", "bob"]) {
                ih.stanza(
                    parse(
                        `<message from="user@example.org" type="headline"><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:mds:displayed:0"><item id="room@conference.example.org/${occupant}"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" by="user@example.org" id="mds-${occupant}"/></displayed></item></items></event></message>`,
                    ),
                );
            }
            expect(
                sendToClient.getCalls().map((c) => c.args[0].target.id),
            ).toEqual([
                "room@conference.example.org/alice",
                "room@conference.example.org/bob",
            ]);
        });

        it("preserves the incoming item ID for a resource-qualified ordinary chat", () => {
            ih.stanza(
                parse(
                    `<message from="user@example.org" type="headline"><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:mds:displayed:0"><item id="friend@example.org/phone"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" by="user@example.org" id="mds-contact"/></displayed></item></items></event></message>`,
                ),
            );
            expect(sendToClient.getCall(0).args[0].target).toEqual({
                id: "friend@example.org/phone",
                type: "person",
            });
        });

        it("skips an item with more than one displayed payload", () => {
            ih.stanza(
                parse(
                    `<message from="user@example.org" type="headline"><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:mds:displayed:0"><item id="romeo@montegue.lit"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" by="user@example.org" id="one"/></displayed><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" by="user@example.org" id="two"/></displayed></item></items></event></message>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
        });

        it("skips an item with more than one stanza-id", () => {
            ih.stanza(
                parse(
                    `<message from="user@example.org" type="headline"><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:mds:displayed:0"><item id="romeo@montegue.lit"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:xmpp:sid:0" by="user@example.org" id="one"/><stanza-id xmlns="urn:xmpp:sid:0" by="user@example.org" id="two"/></displayed></item></items></event></message>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
        });

        it("skips a stanza-id that is not in the XEP-0359 namespace", () => {
            ih.stanza(
                parse(
                    `<message from="user@example.org" type="headline"><event xmlns="http://jabber.org/protocol/pubsub#event"><items node="urn:xmpp:mds:displayed:0"><item id="romeo@montegue.lit"><displayed xmlns="urn:xmpp:mds:displayed:0"><stanza-id xmlns="urn:example:not-sid" by="user@example.org" id="wrong-ns"/></displayed></item></items></event></message>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
        });
    });

    describe("XEP-0280 Message Carbons", () => {
        let ih: IncomingHandlers;
        let sendToClient: ReturnType<typeof sinon.fake>;
        let session: XmppHandlerSession;

        beforeEach(() => {
            sendToClient = sinon.fake();
            session = makeSession({ sendToClient });
            ih = new IncomingHandlers(session);
        });

        it("accepts a <received> carbon with an absent outer from", () => {
            ih.stanza(
                parse(
                    `<message to="user@example.org/desktop" type="chat"><received xmlns="urn:xmpp:carbons:2"><forwarded xmlns="urn:xmpp:forward:0"><message xmlns="jabber:client" from="friend@example.org/phone" to="user@example.org" type="chat" id="m-nofrom"><body>hi</body><stanza-id xmlns="urn:xmpp:sid:0" by="user@example.org" id="sid-nofrom"/></message></forwarded></received></message>`,
                ),
            );
            sinon.assert.calledOnce(sendToClient);
            const activity = sendToClient.getCall(0).args[0];
            expect(activity.type).toEqual("send");
            expect(activity.actor).toEqual({
                type: "person",
                id: "friend@example.org/phone",
            });
            expect(activity.target).toEqual({
                type: "person",
                id: "user@example.org",
            });
            expect(activity.object).toEqual({
                type: "message",
                id: "m-nofrom",
                content: "hi",
                "xmpp:stanza-id": "sid-nofrom",
                "xmpp:carbon": "received",
            });
        });

        it("drops a forged carbon from a foreign JID without delivering it as chat", () => {
            ih.stanza(
                parse(
                    `<message from="attacker@evil.org/res" to="user@example.org/desktop" type="chat"><body>outer lure</body><sent xmlns="urn:xmpp:carbons:2"><forwarded xmlns="urn:xmpp:forward:0"><message xmlns="jabber:client" from="user@example.org/phone" to="victim@example.org" type="chat" id="forged-1"><body>forged message</body></message></forwarded></sent></message>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
            sinon.assert.called(
                session.log.debug as ReturnType<typeof sinon.fake>,
            );
        });

        it("drops a forged carbon from a resource-qualified own JID", () => {
            ih.stanza(
                parse(
                    `<message from="user@example.org/other" to="user@example.org/desktop" type="chat"><received xmlns="urn:xmpp:carbons:2"><forwarded xmlns="urn:xmpp:forward:0"><message xmlns="jabber:client" from="friend@example.org" to="user@example.org" type="chat"><body>spoofed</body></message></forwarded></received></message>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
            sinon.assert.called(
                session.log.debug as ReturnType<typeof sinon.fake>,
            );
        });

        it("routes a bodyless carbon inner message to the bodyless dispatch point", () => {
            ih.stanza(
                parse(
                    `<message from="user@example.org" to="user@example.org/desktop" type="chat"><received xmlns="urn:xmpp:carbons:2"><forwarded xmlns="urn:xmpp:forward:0"><message xmlns="jabber:client" from="friend@example.org/phone" to="user@example.org" type="chat"><composing xmlns="http://jabber.org/protocol/chatstates"/></message></forwarded></received></message>`,
                ),
            );
            sinon.assert.notCalled(sendToClient);
            const debugCalls = (
                session.log.debug as ReturnType<typeof sinon.fake>
            ).getCalls();
            expect(
                debugCalls.some((c) =>
                    String(c.args[0]).includes("ignoring bodyless message (payloads: composing)"),
                ),
            ).toBe(true);
        });

        it("routes an inner error carbon to notifyError instead of a send activity", () => {
            ih.stanza(
                parse(
                    `<message from="user@example.org" to="user@example.org/desktop" type="chat"><received xmlns="urn:xmpp:carbons:2"><forwarded xmlns="urn:xmpp:forward:0"><message xmlns="jabber:client" from="friend@example.org" to="user@example.org/phone" type="error"><body>echoed body</body><error type="cancel"><service-unavailable xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error></message></forwarded></received></message>`,
                ),
            );
            sinon.assert.calledOnce(sendToClient);
            const activity = sendToClient.getCall(0).args[0];
            expect(activity.type).not.toEqual("send");
            expect(String(activity.error)).toContain("service-unavailable");
        });

        it("settles a tracked carbons request on result and error IQs", () => {
            const okSettle = sinon.fake();
            session.__carbonsRequests.set("carbons_1", {
                settle: okSettle,
                timer: setTimeout(() => {}, 60000),
            });
            ih.stanza(
                parse(
                    `<iq to="user@example.org/desktop" type="result" id="carbons_1"/>`,
                ),
            );
            sinon.assert.calledOnceWithExactly(okSettle);
            expect(session.__carbonsRequests.has("carbons_1")).toBe(false);

            const errSettle = sinon.fake();
            session.__carbonsRequests.set("carbons_2", {
                settle: errSettle,
                timer: setTimeout(() => {}, 60000),
            });
            ih.stanza(
                parse(
                    `<iq to="user@example.org/desktop" type="error" id="carbons_2"><error type="cancel"><service-unavailable xmlns="urn:ietf:params:xml:ns:xmpp-stanzas"/></error></iq>`,
                ),
            );
            sinon.assert.calledOnce(errSettle);
            expect(String(errSettle.getCall(0).args[0])).toContain(
                "service-unavailable",
            );
            expect(session.__carbonsRequests.has("carbons_2")).toBe(false);
        });
    });
});
