import { expect } from "@esm-bundle/chai";
import createTestUtils from "../utils.js";
import {
    connectIRC,
    ctx,
    emitWithAck,
    getConfig,
    joinIRCChannel,
    platformIdFromContext,
    sendIRCMessage,
    setIRCCredentials,
    validateGlobals,
    waitFor,
} from "./shared-setup.js";

const config = getConfig();
const utils = createTestUtils(config);

// IRC does not have an exact analog for XMPP's "resource clash". We probe
// two IRC-native invariants that cover the same conceptual ground:
//
//   1. Same nick, different actor IDs → the second connection hits
//      ERR_NICKNAMEINUSE on the IRC server. irc2as translates that numeric
//      into a `serviceError` ActivityStream (packages/irc2as/src/index.js
//      around ERR_NICK_IN_USE).
//
//   2. Same actor ID (same credentialsHash) from two concurrent connects →
//      Sockethub shares one platform instance per credentialsHash, and the
//      platform has a single-connection-per-instance lock via
//      `clientConnecting` (packages/platform-irc/src/index.ts). The second
//      caller should either wait for the first to finish and reuse the
//      client, or fail cleanly — never hang.

describe(`IRC Nick Clash Integration Tests at ${config.sockethub.url}`, () => {
    validateGlobals();

    describe("Same nick, different actor IDs", () => {
        let firstClient;
        let secondClient;
        const nick = `${config.irc.testUser.nick}Clash`;
        const firstActorId = `${nick}@${config.irc.host}`;
        const secondActorId = `${nick}@${config.irc.host}/second`;
        const errors = [];

        before(() => {
            firstClient = new SockethubClient(
                io(config.sockethub.url, { path: "/sockethub" }),
            );
            secondClient = new SockethubClient(
                io(config.sockethub.url, { path: "/sockethub" }),
            );

            const capture = (msg) => {
                if (msg?.type === "error") {
                    errors.push(msg);
                }
            };
            firstClient.socket.on("message", capture);
            secondClient.socket.on("message", capture);
        });

        after(() => {
            if (firstClient?.socket?.connected) {
                firstClient.socket.disconnect();
            }
            if (secondClient?.socket?.connected) {
                secondClient.socket.disconnect();
            }
        });

        it("second connection with the same nick surfaces a serviceError", async () => {
            await setIRCCredentials(firstClient, firstActorId, nick);
            await connectIRC(firstClient, firstActorId, nick);

            await setIRCCredentials(secondClient, secondActorId, nick);

            let secondConnectError;
            try {
                await connectIRC(secondClient, secondActorId, nick);
            } catch (err) {
                secondConnectError = err;
            }

            // The second connect either fails outright (irc-socket-sasl
            // refused the registration) or surfaces a serviceError on the
            // socket's message stream. Accept either signal — the only
            // unacceptable outcome is silent success.
            const sawServiceError = errors.some((msg) =>
                /nick|use/i.test(msg?.error || ""),
            );
            expect(
                secondConnectError || sawServiceError,
                `expected nick clash to error; got error=${secondConnectError?.message} errors=${JSON.stringify(errors)}`,
            ).to.be.ok;
        });
    });

    describe("Same actor ID, concurrent connects", () => {
        let clientA;
        let clientB;
        // Use the registered NickServ account (only `jimmy` is seeded by
        // ergo/bootstrap.sh). Session-sharing is a credentialed operation:
        // credential-check rejects passwordless attempts to attach a second
        // socket to an existing persistent platform instance
        // (CredentialsNotShareableError), so exercising the `clientConnecting`
        // lock requires shareable credentials.
        const nick = config.irc.testUser.nick;
        const actorId = utils.createIrcActorId(nick);
        const password = config.irc.testUser.password;

        before(() => {
            clientA = new SockethubClient(
                io(config.sockethub.url, { path: "/sockethub" }),
            );
            clientB = new SockethubClient(
                io(config.sockethub.url, { path: "/sockethub" }),
            );
        });

        after(() => {
            if (clientA?.socket?.connected) {
                clientA.socket.disconnect();
            }
            if (clientB?.socket?.connected) {
                clientB.socket.disconnect();
            }
        });

        it("two concurrent connects sharing an actor ID both succeed via shared client", async () => {
            // Same credentials object on both sockets → same credentialsHash
            // → same platform child process. The second getClient call
            // should wait on the first via the `clientConnecting` lock and
            // then reuse the shared client.
            await Promise.all([
                setIRCCredentials(clientA, actorId, nick, { password }),
                setIRCCredentials(clientB, actorId, nick, { password }),
            ]);
            const results = await Promise.allSettled([
                connectIRC(clientA, actorId, nick),
                connectIRC(clientB, actorId, nick),
            ]);

            const fulfilled = results.filter((r) => r.status === "fulfilled");
            // Both callers should succeed: the `clientConnecting` lock
            // serialises the two getClient calls so the second reuses the
            // connection established by the first.
            expect(fulfilled.length).to.equal(2);
            for (const r of fulfilled) {
                expect(r.value.type).to.equal("connect");
                expect(platformIdFromContext(r.value["@context"])).to.equal(
                    "irc",
                );
            }
        });

        // The tests below run in order on the connection the two clients
        // now share.
        function disconnectIRC(client, object) {
            return emitWithAck(
                client.socket,
                "message",
                {
                    type: "disconnect",
                    actor: { id: actorId, type: "person", name: nick },
                    "@context": ctx("irc"),
                    ...(object && { object }),
                },
                { label: "irc disconnect" },
            );
        }

        async function joinError(client) {
            try {
                await joinIRCChannel(client, actorId, nick);
            } catch (err) {
                return err.message;
            }
            return undefined;
        }

        it("one session's disconnect leaves the connection open for the other", async () => {
            const toA = [];
            const toB = [];
            const logA = (msg) => toA.push(msg);
            const logB = (msg) => toB.push(msg);
            clientB.socket.on("message", logB);

            const ack = await disconnectIRC(clientA);
            expect(ack?.error).to.equal(undefined);
            expect(ack.type).to.equal("disconnect");
            clientA.socket.on("message", logA);

            // B still has the connection, and A no longer hears from it.
            await joinIRCChannel(clientB, actorId, nick);
            const content = `still here ${Date.now()}`;
            const sent = await sendIRCMessage(
                clientB,
                actorId,
                nick,
                config.irc.channel,
                content,
            );
            expect(sent.object?.content).to.equal(content);
            expect(
                toB.filter((msg) => msg.type === "disconnect"),
            ).to.deep.equal([]);

            // The server sends a result to the other sessions right after
            // it answers the sender. A's echo is answered after that on the
            // same socket, so a message meant for A would be here by now.
            const echo = await emitWithAck(
                clientA.socket,
                "message",
                {
                    type: "echo",
                    actor: { id: "nickclash@dummy", type: "person" },
                    "@context": ctx("dummy"),
                    object: { type: "message", content: "checkpoint" },
                },
                { label: "dummy echo" },
            );
            expect(echo?.error).to.equal(undefined);
            expect(toA).to.deep.equal([]);

            clientA.socket.off("message", logA);
            clientB.socket.off("message", logB);
        });

        it("a session that disconnects and connects back-to-back stays attached", async () => {
            await connectIRC(clientA, actorId, nick);
            const [left, back] = await Promise.all([
                disconnectIRC(clientA),
                connectIRC(clientA, actorId, nick),
            ]);
            expect(left?.error).to.equal(undefined);
            expect(back.type).to.equal("connect");

            const toA = [];
            const logA = (msg) => toA.push(msg);
            clientA.socket.on("message", logA);
            const content = `are you there ${Date.now()}`;
            await sendIRCMessage(
                clientB,
                actorId,
                nick,
                config.irc.channel,
                content,
            );
            await waitFor(
                () => toA.some((msg) => msg.object?.content === content),
                config.timeouts.message,
            );
            clientA.socket.off("message", logA);
        });

        it("a disconnect for all sessions closes the connection and tells the others", async () => {
            // A attaches to the shared connection again.
            await connectIRC(clientA, actorId, nick);
            const toA = [];
            const logA = (msg) => toA.push(msg);
            clientA.socket.on("message", logA);

            const ack = await disconnectIRC(clientB, {
                type: "disconnect",
                allSessions: true,
            });
            expect(ack?.error).to.equal(undefined);

            await waitFor(
                () => toA.some((msg) => msg.type === "disconnect"),
                config.timeouts.message,
            );
            clientA.socket.off("message", logA);
            const notice = toA.find((msg) => msg.type === "disconnect");
            expect(notice.error).to.equal(undefined);
            expect(notice.actor?.id).to.equal(actorId);
            expect(notice.object).to.deep.equal({
                type: "disconnect",
                allSessions: true,
            });
            expect(await joinError(clientA)).to.match(/uninitialized/);
        });

        it("a session connects again after the connection was closed", async () => {
            const msg = await connectIRC(clientA, actorId, nick);
            expect(msg.type).to.equal("connect");
            await joinIRCChannel(clientA, actorId, nick);

            // The only session left closes the connection by disconnecting.
            const ack = await disconnectIRC(clientA);
            expect(ack?.error).to.equal(undefined);
            expect(await joinError(clientA)).to.match(/uninitialized/);
        });
    });
});
