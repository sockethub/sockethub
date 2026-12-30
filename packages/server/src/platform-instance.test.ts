import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import * as sinon from "sinon";
import {
    addPlatformContext,
    addPlatformSchema,
    buildCanonicalContext,
    type CredentialsObject,
    INTERNAL_PLATFORM_CONTEXT_URL,
} from "@sockethub/schemas";

// A platform context with an outbound `responses` schema (only allows
// type "collection"), used to exercise enforced outbound validation.
const RESPONSES_CTX =
    "https://sockethub.org/ns/context/platform/respplat/v1.jsonld";
addPlatformSchema(
    { required: ["type"], properties: { type: { enum: ["collection"] } } },
    "respplat/responses",
);
addPlatformContext("respplat", RESPONSES_CTX);
import { __dirname } from "./util.js";
const FORK_PATH = __dirname + "/platform.js";

import {
    beginCredentialScope,
    resetConnectionScopes,
    resolveConnectionScope,
} from "./connection-scope.js";
import config from "./config.js";
import {
    registerHttpSession,
    unregisterHttpSession,
} from "./http/session-registry.js";
import PlatformInstance, {
    childPlatformConfig,
    platformInstances,
} from "./platform-instance.js";

describe("PlatformInstance", () => {
    let pi, sandbox, forkFake, socketMock, getSocketFake;

    beforeEach(() => {
        sandbox = sinon.createSandbox();
        socketMock = {
            emit: sandbox.spy(),
        };
        // getSocket is a synchronous lookup that returns the socket or
        // undefined when no socket is connected for the session.
        getSocketFake = sinon.fake.returns(socketMock);
        forkFake = sandbox.fake();
    });

    function getTestPlatformInstanceClass() {
        class TestPlatformInstance extends PlatformInstance {
            createQueue() {
                this.JobQueue = sandbox.stub().returns({
                    shutdown: sandbox.stub(),
                    disconnect: sandbox.stub(),
                    on: sandbox.stub(),
                    getJob: sandbox.stub(),
                    initResultEvents: sandbox.stub(),
                });
            }

            initProcess(parentId, name, id, env) {
                this.process = forkFake(FORK_PATH, [parentId, name, id], env);
            }

            createGetSocket() {
                this.getSocket = getSocketFake;
            }
        }
        return TestPlatformInstance;
    }

    afterEach(() => {
        sinon.restore();
    });

    describe("private instance per-actor", () => {
        it("is set as non-global when an actor is provided", async () => {
            const TestPlatformInstance = getTestPlatformInstanceClass();
            const pi = new TestPlatformInstance({
                identifier: "id",
                platform: "name",
                parentId: "parentId",
                actor: "actor string",
            });
            expect(pi.global).toEqual(false);
            expect(pi.actorId).toEqual("actor string");
            pi.updateIdentifier("renamed-id", "renamed-actor");
            expect(pi.actorId).toEqual("renamed-actor");
            sandbox.assert.calledWith(forkFake, FORK_PATH, [
                "parentId",
                "name",
                "id",
            ]);
            await pi.shutdown();
        });
    });

    it("forwards additional trusted CAs to platform workers", async () => {
        const original = process.env.NODE_EXTRA_CA_CERTS;
        process.env.NODE_EXTRA_CA_CERTS = "/test/fixture-ca.crt";
        try {
            const TestPlatformInstance = getTestPlatformInstanceClass();
            const instance = new TestPlatformInstance({
                identifier: "id",
                platform: "name",
                parentId: "parentId",
            });
            expect(forkFake.lastCall.args[2].NODE_EXTRA_CA_CERTS).toBe(
                "/test/fixture-ca.crt",
            );
            await instance.shutdown();
        } finally {
            if (original === undefined) {
                delete process.env.NODE_EXTRA_CA_CERTS;
            } else {
                process.env.NODE_EXTRA_CA_CERTS = original;
            }
        }
    });

    it("forwards the release version to platform workers", async () => {
        const original = process.env.SOCKETHUB_RELEASE_VERSION;
        process.env.SOCKETHUB_RELEASE_VERSION = "9.8.7";
        try {
            const TestPlatformInstance = getTestPlatformInstanceClass();
            const instance = new TestPlatformInstance({
                identifier: "id",
                platform: "name",
                parentId: "parentId",
            });
            expect(forkFake.lastCall.args[2].SOCKETHUB_RELEASE_VERSION).toBe(
                "9.8.7",
            );
            await instance.shutdown();
        } finally {
            if (original === undefined) {
                delete process.env.SOCKETHUB_RELEASE_VERSION;
            } else {
                process.env.SOCKETHUB_RELEASE_VERSION = original;
            }
        }
    });

    describe("sentry settings forwarded to the worker", () => {
        const SENTRY = {
            dsn: "https://key@o1.ingest.sentry.io/1",
            environment: "staging",
            release: "sockethub@9.9.9",
            enableLogs: true,
            logLevels: ["debug", "info", "warn", "error"],
            enableMetrics: true,
            tracesSampleRate: 1,
            profileSessionSampleRate: 0,
            sendDefaultPii: false,
        };

        function forkedEnv() {
            return forkFake.lastCall.args[2];
        }

        function newInstance(resolveSentryEnv?) {
            const TestPlatformInstance = getTestPlatformInstanceClass();
            if (resolveSentryEnv) {
                TestPlatformInstance.prototype.resolveSentryEnv =
                    resolveSentryEnv;
            }
            return new TestPlatformInstance({
                identifier: "id",
                platform: "name",
                parentId: "parentId",
            });
        }

        // The worker is forked with an allowlisted environment and no
        // --config, so settings it is not handed are unavailable to it.
        it("forwards the resolved block when a dsn is configured", async () => {
            const pi = newInstance(() => JSON.stringify(SENTRY));
            expect(JSON.parse(forkedEnv().SOCKETHUB_SENTRY_CONFIG)).toEqual(
                SENTRY,
            );
            await pi.shutdown();
        });

        // Default resolution against the loaded config, which has no DSN under
        // test: the worker environment stays as small as it was.
        it("omits it when no dsn is configured", async () => {
            const pi = newInstance();
            expect(config.get("sentry").dsn).toBe("");
            expect(forkedEnv().SOCKETHUB_SENTRY_CONFIG).toBeUndefined();
            await pi.shutdown();
        });
    });

    describe("PlatformInstance objects", () => {
        beforeEach(() => {
            const TestPlatformInstance = getTestPlatformInstanceClass();
            pi = new TestPlatformInstance({
                identifier: "platform identifier",
                platform: "a platform name",
                parentId: "the parentId",
            });
            platformInstances.set(pi.id, pi);

            pi.process = {
                on: sandbox.spy(),
                removeListener: sandbox.spy(),
                removeAllListeners: sandbox.spy(),
                unref: sandbox.spy(),
                kill: sandbox.spy(),
            };
        });

        afterEach(async () => {
            await pi.shutdown();
        });

        it("has expected properties", () => {
            const TestPlatformInstance = getTestPlatformInstanceClass();
            expect(typeof TestPlatformInstance).toEqual("function");
        });

        it("should have a platformInstances Map", () => {
            expect(platformInstances instanceof Map).toEqual(true);
        });

        it("has certain accessible properties", () => {
            expect(pi.id).toEqual("platform identifier");
            expect(pi.name).toEqual("a platform name");
            expect(pi.parentId).toEqual("the parentId");
            expect(pi.flaggedForTermination).toEqual(false);
            expect(pi.global).toEqual(true);
            expect(
                forkFake.calledWith(FORK_PATH, [
                    "the parentId",
                    "a platform name",
                    "platform identifier",
                ]),
            ).toEqual(true);
        });

        describe("registerSession", () => {
            it("tracks the session without adding process listeners", () => {
                pi.registerSession("my session id");
                expect(pi.sessions.has("my session id")).toEqual(true);
                // sessions no longer register per-session process listeners
                sandbox.assert.notCalled(pi.process.on);
            });

            it("is able to generate failure reports", async () => {
                pi.registerSession("my session id");
                expect(pi.sessions.has("my session id")).toEqual(true);
                pi.sendToClient = sandbox.stub();
                pi.shutdown = sandbox.stub();
                await pi.broadcastFatalError("an error message");
                sandbox.assert.calledWith(
                    pi.sendToClient,
                    "my session id",
                    sinon.match({ error: "an error message" }),
                );
                expect(pi.sessions.size).toEqual(0);
            });
        });

        it("initializes the job queue", () => {
            expect(pi.queue).toBeUndefined();
            pi.initQueue("a secret");
            expect(pi.queue).toBeDefined();
        });

        it("binds the queue to an immutable id separate from the routing identifier", () => {
            const TestPlatformInstance = getTestPlatformInstanceClass();
            let queueInstanceId: string | undefined;
            class QueueCapturingInstance extends TestPlatformInstance {
                createQueue() {
                    this.JobQueue = sandbox.stub().callsFake(function (
                        _parentId: string,
                        instanceId: string,
                    ) {
                        queueInstanceId = instanceId;
                        return {
                            shutdown: sandbox.stub(),
                            disconnect: sandbox.stub(),
                            on: sandbox.stub(),
                        };
                    }) as typeof TestPlatformInstance.prototype.JobQueue;
                }
            }
            const instance = new QueueCapturingInstance({
                identifier: "routing identifier",
                platform: "irc",
                parentId: "parent",
            });
            expect(instance.queueId).not.toEqual("routing identifier");
            instance.initQueue("a secret");
            expect(queueInstanceId).toEqual(instance.queueId);
            void instance.shutdown();
        });

        it("forwards the immutable queue id to the platform child", async () => {
            const TestPlatformInstance = getTestPlatformInstanceClass();
            const instance = new TestPlatformInstance({
                identifier: "routing identifier",
                platform: "irc",
                parentId: "parent",
            });
            expect(forkFake.lastCall.args[2].SOCKETHUB_QUEUE_INSTANCE_ID).toEqual(
                instance.queueId,
            );
            await instance.shutdown();
        });

        it("cleans up its references when shutdown", async () => {
            pi.initQueue("a secret");
            expect(pi.queue).toBeDefined();
            expect(platformInstances.has("platform identifier")).toBeTrue();
            await pi.shutdown();
            expect(pi.queue).toBeUndefined();
            expect(platformInstances.has("platform identifier")).toBeFalse();
        });

        it("acknowledges interrupted jobs and late registrations when retiring a worker", async () => {
            pi.initQueue("a secret");
            const first = sandbox.spy();
            const second = sandbox.spy();
            pi.registerCompletedJobHandler("queued", first);
            pi.registerCompletedJobHandler("running", second);
            await pi.shutdown("submission may already have succeeded; do not automatically retry sends");
            sandbox.assert.calledOnce(first);
            sandbox.assert.calledOnce(second);
            expect(first.firstCall.args[0].error).toContain("may already have succeeded");
            expect(pi.completedJobHandlers.size).toBe(0);
            const late = sandbox.spy();
            pi.registerCompletedJobHandler("enqueue-finished-late", late);
            sandbox.assert.calledOnce(late);
            expect(late.firstCall.args[0].error).toContain("do not automatically retry");
            expect(pi.completedJobHandlers.size).toBe(0);
            pi.sendToClient = sandbox.spy();
            pi.broadcastToSharedPeers = sandbox.spy();
            await pi.handleJobResult("completed", { title: "running", sessionId: "old", msg: { type: "send" } }, undefined);
            sandbox.assert.notCalled(pi.sendToClient);
            sandbox.assert.notCalled(pi.broadcastToSharedPeers);
            sandbox.assert.calledOnce(second);
        });

        it("returns pending job callbacks without calling them", () => {
            const pending = sandbox.spy();
            pi.registerCompletedJobHandler("running", pending);
            expect(pi.takePendingJobHandlers()).toEqual([["running", pending]]);
            sinon.assert.notCalled(pending);
            expect(pi.completedJobHandlers.size).toBe(0);
            expect(pi.takePendingJobHandlers()).toEqual([]);
        });

        it("does not hand off jobs a retiring worker already answered", async () => {
            pi.initQueue("a secret");
            const pending = sandbox.spy();
            pi.registerCompletedJobHandler("running", pending);
            await pi.shutdown("worker retired");
            expect(pi.takePendingJobHandlers()).toEqual([]);
            sandbox.assert.calledOnce(pending);
        });

        it("settles remaining interrupted jobs even when a callback throws", async () => {
            const next = sandbox.spy();
            pi.registerCompletedJobHandler("throws", () => { throw new Error("callback failed"); });
            pi.registerCompletedJobHandler("next", next);
            await pi.shutdown("worker retired");
            sandbox.assert.calledOnce(next);
            expect(pi.completedJobHandlers.size).toBe(0);
        });

        it("shutdown is single-flight: repeated calls share one teardown", async () => {
            pi.initQueue("a secret");
            const queue = pi.queue;
            const first = pi.shutdown();
            const second = pi.shutdown();
            // both callers must observe the same teardown run; a second,
            // independent run would resolve while the first is still
            // obliterating the shared Redis queue
            expect(second).toBe(first);
            await first;
            sandbox.assert.calledOnce(queue.shutdown);
            await pi.shutdown();
            sandbox.assert.calledOnce(queue.shutdown);
        });

        it("shutdown of a replaced instance keeps the queue and the slot for the caller", async () => {
            pi.initQueue("a secret");
            const queue = pi.queue;
            pi.markReplaced();
            expect(pi.flaggedForTermination).toEqual(true);
            await pi.shutdown();
            // The caller disconnects once the replacement is committed, or
            // obliterates if the start is refused. Doing either here drops
            // the jobs or frees the slot while that decision is still open.
            sandbox.assert.notCalled(queue.shutdown);
            sandbox.assert.notCalled(queue.disconnect);
            expect(pi.queue).toBe(queue);
            expect(platformInstances.get(pi.id)).toBe(pi);
            await pi.releaseReplacedQueue();
            sandbox.assert.called(queue.disconnect);
            expect(pi.queue).toBeUndefined();
        });

        it("abandoning a replacement answers pending jobs and removes the queue", async () => {
            pi.initQueue("a secret");
            const queue = pi.queue;
            const pending = sandbox.spy();
            pi.registerCompletedJobHandler("running-send", pending);
            pi.markReplaced();
            await pi.shutdown();
            await pi.abandonReplacement();
            sandbox.assert.calledOnce(pending);
            expect(pending.firstCall.args[0].error).toContain(
                "could not be restarted",
            );
            expect(pending.firstCall.args[0].error).toContain(
                "do not automatically retry",
            );
            sandbox.assert.calledOnce(queue.shutdown);
            sandbox.assert.notCalled(queue.disconnect);
            expect(platformInstances.has(pi.id)).toBeFalse();
            expect(pi.completedJobHandlers.size).toBe(0);
        });

        it("shutdown does not evict a replacement instance from the map", async () => {
            const TestPlatformInstance = getTestPlatformInstanceClass();
            const replacement = new TestPlatformInstance({
                identifier: "platform identifier",
                platform: "a platform name",
                parentId: "the parentId",
            });
            platformInstances.set(replacement.id, replacement);
            pi.initQueue("a secret");
            const queue = pi.queue;
            await pi.shutdown();
            // the queue name is shared with the replacement, so the stale
            // instance must not pause/obliterate it
            sandbox.assert.notCalled(queue.shutdown);
            sandbox.assert.called(queue.disconnect);
            expect(platformInstances.get("platform identifier")).toBe(
                replacement,
            );
            platformInstances.set(pi.id, pi); // restore for afterEach shutdown
            await replacement.shutdown();
        });

        it("updates its identifier when changed", () => {
            pi.updateIdentifier("foo bar");
            expect(pi.id).toEqual("foo bar");
            expect(platformInstances.has("platform identifier")).toBeFalse();
            expect(platformInstances.has("foo bar")).toBeTrue();
        });

        it("actor rename keeps the job queue the process was forked with", () => {
            pi.initQueue("a secret");
            const queue = pi.queue;
            const queueId = pi.queueId;
            pi.updateIdentifier("renamed identifier", "alice_away@irc.example.org");
            expect(pi.id).toEqual("renamed identifier");
            expect(pi.queue).toBe(queue);
            expect(pi.queueId).toEqual(queueId);
        });

        it("ignores an actor change with no identifier", () => {
            pi.updateIdentifier("");
            expect(pi.id).toEqual("platform identifier");
            expect(platformInstances.has("platform identifier")).toBeTrue();
        });

        it("nick change keeps the credential scope on the new actor", async () => {
            resetConnectionScopes();
            const TestPlatformInstance = getTestPlatformInstanceClass();
            const instance = new TestPlatformInstance({
                identifier: "old-id",
                platform: "irc",
                parentId: "parent",
                actor: "alice@irc.example.org",
            });
            const creds = {
                "@context": [],
                type: "credentials",
                actor: {
                    id: "alice@irc.example.org",
                    type: "person",
                },
                object: {
                    type: "credentials",
                    nick: "alice",
                    password: "hunter2",
                },
            } as CredentialsObject;
            try {
                instance.registerSession("s1");
                beginCredentialScope(
                    "s1",
                    "irc",
                    "alice@irc.example.org",
                ).resolve(creds);
                const before = await resolveConnectionScope(
                    "irc",
                    "alice@irc.example.org",
                    {
                        credentialSessionId: "s1",
                        socketSessionId: "s1",
                    },
                );
                instance.updateIdentifier(
                    "new-id",
                    "alice_away@irc.example.org",
                );
                const after = await resolveConnectionScope(
                    "irc",
                    "alice_away@irc.example.org",
                    {
                        credentialSessionId: "s1",
                        socketSessionId: "s1",
                    },
                );
                expect(after.scope).toEqual(before.scope);
                expect(after.scope).not.toEqual("s1");
            } finally {
                resetConnectionScopes();
                await instance.shutdown();
            }
        });

        it("sends messages to client using socket session id", async () => {
            await pi.sendToClient("my session id", {
                foo: "this is a message object",
                sessionSecret: "private data",
            });
            expect(getSocketFake.callCount).toEqual(1);
            sandbox.assert.calledOnce(getSocketFake);
            sandbox.assert.calledWith(getSocketFake, "my session id");
            sandbox.assert.calledOnce(socketMock.emit);
            sandbox.assert.calledWith(socketMock.emit, "message", {
                foo: "this is a message object",
                "@context": buildCanonicalContext(
                    INTERNAL_PLATFORM_CONTEXT_URL,
                ),
            });
        });

        it("injects platform-specific @context when contextUrl is set", async () => {
            const testContextUrl =
                "https://sockethub.org/ns/context/platform/dummy/v1.jsonld";
            pi.contextUrl = testContextUrl;
            await pi.sendToClient("my session id", {
                type: "echo",
                actor: { id: "test@dummy", type: "person" },
            });
            sandbox.assert.calledOnce(socketMock.emit);
            const emittedMsg = socketMock.emit.firstCall.args[1];
            expect(emittedMsg["@context"]).toEqual(
                buildCanonicalContext(testContextUrl),
            );
        });

        it("strips legacy context field from outbound payloads", async () => {
            await pi.sendToClient("my session id", {
                type: "echo",
                context: "dummy",
                actor: { id: "test@dummy", type: "person" },
            });
            const emittedMsg = socketMock.emit.firstCall.args[1];
            expect(emittedMsg.context).toBeUndefined();
            expect(emittedMsg["@context"]).toBeDefined();
        });

        it("broadcasts to peers", async () => {
            pi.sessions.add("other peer");
            pi.sessions.add("another peer");
            await pi.broadcastToSharedPeers("myself", { foo: "bar" });
            expect(getSocketFake.callCount).toEqual(2);
            sandbox.assert.calledWith(getSocketFake, "other peer");
        });

        it("skips delivery (no emit, no error) when the socket is not connected", () => {
            // Simulate a disconnected session in the janitor grace window.
            getSocketFake = sinon.fake.returns(undefined);
            pi.getSocket = getSocketFake;
            const errorSpy = sandbox.spy(pi.log, "error");

            pi.sendToClient("disconnected session", { foo: "bar" });

            sandbox.assert.calledOnce(getSocketFake);
            sandbox.assert.notCalled(socketMock.emit);
            sandbox.assert.notCalled(errorSpy);
        });

        it("broadcastToSharedPeers delivers only to connected peers", async () => {
            // "live peer" is connected; "stale peer" is not (returns undefined).
            const liveSocket = { emit: sandbox.spy() };
            getSocketFake = sinon.fake((id) =>
                id === "live peer" ? liveSocket : undefined,
            );
            pi.getSocket = getSocketFake;
            const errorSpy = sandbox.spy(pi.log, "error");

            pi.sessions.add("live peer");
            pi.sessions.add("stale peer");
            await pi.broadcastToSharedPeers("myself", {
                type: "message",
                actor: { id: "actor@dummy", type: "person" },
            });

            sandbox.assert.calledOnce(liveSocket.emit);
            sandbox.assert.notCalled(errorSpy);
        });

        it("drops (no emit) an outbound message that violates the responses schema", () => {
            pi.contextUrl = RESPONSES_CTX;
            const errorSpy = sandbox.spy(pi.log, "error");
            pi.sendToClient("my session id", {
                type: "page", // not allowed by respplat responses schema
                actor: { id: "a@b", type: "feed" },
            });
            sandbox.assert.calledOnce(errorSpy);
            sandbox.assert.notCalled(socketMock.emit); // enforced: dropped
        });

        it("delivers an outbound message that matches the responses schema", () => {
            pi.contextUrl = RESPONSES_CTX;
            const errorSpy = sandbox.spy(pi.log, "error");
            pi.sendToClient("my session id", {
                type: "collection",
                actor: { id: "a@b", type: "feed" },
            });
            sandbox.assert.notCalled(errorSpy);
            sandbox.assert.calledOnce(socketMock.emit);
        });

        it("exempts error envelopes from responses-schema validation", () => {
            pi.contextUrl = RESPONSES_CTX;
            const errorSpy = sandbox.spy(pi.log, "error");
            // `error` is not in respplat's responses enum, but error envelopes
            // are exempt and must still be delivered.
            pi.sendToClient("my session id", {
                type: "error",
                actor: { id: "a@b", type: "service" },
                error: "boom",
            });
            sandbox.assert.notCalled(errorSpy);
            sandbox.assert.calledOnce(socketMock.emit);
        });

        it("injects a valid actor on actorless errors (global platform)", () => {
            // pi is constructed without an `actor` (global), so the fallback is
            // the platform name — never an undefined id.
            pi.sendToClient("my session id", { type: "error", error: "boom" });
            sandbox.assert.calledOnce(socketMock.emit);
            expect(socketMock.emit.firstCall.args[1].actor).toEqual({
                id: "a platform name",
                type: "service",
            });
        });

        it("exempts failure notifications (request echo + error) from validation", () => {
            pi.contextUrl = RESPONSES_CTX;
            const errorSpy = sandbox.spy(pi.log, "error");
            // A failed job echoes the original request (an inbound type, not in
            // the responses enum) plus an `error` field; it must still deliver.
            pi.sendToClient("my session id", {
                type: "fetch", // inbound type, not a respplat response type
                actor: { id: "a@b", type: "feed" },
                error: "job failed",
            });
            sandbox.assert.notCalled(errorSpy);
            sandbox.assert.calledOnce(socketMock.emit);
        });

        it("broadcastFatalError emits a valid service actor for a global platform", async () => {
            pi.sessions.add("my session id");
            await pi.broadcastFatalError("boom");
            sandbox.assert.calledOnce(socketMock.emit);
            const emitted = socketMock.emit.firstCall.args[1];
            expect(emitted.type).toEqual("error");
            expect(emitted.actor).toEqual({
                id: "a platform name",
                type: "service",
            });
            expect(emitted.error).toEqual("boom");
        });

        describe("sessions sharing a connection", () => {
            it("counts another session only while its socket is open", () => {
                pi.registerSession("mine");
                expect(pi.hasOtherSessions("mine")).toEqual(false);

                pi.registerSession("peer");
                expect(pi.hasOtherSessions("mine")).toEqual(true);

                pi.getSocket = (sessionId: string) =>
                    sessionId === "peer" ? undefined : socketMock;
                expect(pi.hasOtherSessions("mine")).toEqual(false);
            });

            it("counts an in-flight HTTP request as another session", () => {
                pi.registerSession("mine");
                registerHttpSession(pi.id);
                try {
                    // A socket disconnect must not close a connection an HTTP
                    // request is still using.
                    expect(pi.hasOtherSessions("mine")).toEqual(true);
                    // The HTTP request itself still sees the socket session.
                    expect(pi.hasOtherSessions("http:only")).toEqual(true);
                } finally {
                    unregisterHttpSession(pi.id);
                }

                pi.sessions.clear();
                registerHttpSession(pi.id);
                try {
                    expect(pi.hasOtherSessions("http:only")).toEqual(false);
                    registerHttpSession(pi.id);
                    expect(pi.hasOtherSessions("http:only")).toEqual(true);
                } finally {
                    unregisterHttpSession(pi.id);
                    unregisterHttpSession(pi.id);
                }
            });

            it("has a pending job until its caller is answered", async () => {
                pi.sendToClient = sandbox.fake();
                pi.broadcastToSharedPeers = sandbox.fake();
                pi.config = { persist: false };
                expect(pi.hasPendingJobs()).toEqual(false);

                pi.registerCompletedJobHandler("a job", sandbox.fake());
                expect(pi.hasPendingJobs()).toEqual(true);

                await pi.handleJobResult(
                    "completed",
                    { title: "a job", msg: { type: "disconnect" } },
                    undefined,
                );
                expect(pi.hasPendingJobs()).toEqual(false);
            });

            it("stops counting a job that never produced a result", () => {
                const clock = sandbox.useFakeTimers({ now: Date.now() });
                pi.registerCompletedJobHandler("a job", sandbox.fake());
                clock.tick(6 * 60 * 1000 + 1);
                const pending = pi.hasPendingJobs();
                clock.restore();
                expect(pending).toEqual(false);
            });
        });

        describe("handleJobResult", () => {
            beforeEach(() => {
                pi.sendToClient = sandbox.fake();
                pi.broadcastToSharedPeers = sandbox.fake();
                pi.config = { persist: false };
            });

            it("broadcasts to peers when handling a completed job", async () => {
                pi.sessions.add("other peer");
                await pi.handleJobResult(
                    "completed",
                    { msg: { foo: "bar" } },
                    undefined,
                );
                expect(pi.sendToClient.callCount).toEqual(1);
                expect(pi.broadcastToSharedPeers.callCount).toEqual(1);
            });

            it("appends completed result message when present", async () => {
                await pi.handleJobResult(
                    "completed",
                    { sessionId: "a session id", msg: { foo: "bar" } },
                    "a good result message",
                );
                expect(pi.broadcastToSharedPeers.callCount).toEqual(1);
                sandbox.assert.calledWith(pi.sendToClient, "a session id", {
                    foo: "bar",
                    "@context": buildCanonicalContext(
                        INTERNAL_PLATFORM_CONTEXT_URL,
                    ),
                });
            });

            it("appends failed result message when present", async () => {
                await pi.handleJobResult(
                    "failed",
                    { sessionId: "a session id", msg: { foo: "bar" } },
                    "a bad result message",
                );
                expect(pi.broadcastToSharedPeers.callCount).toEqual(1);
                sandbox.assert.calledWith(pi.sendToClient, "a session id", {
                    foo: "bar",
                    error: "a bad result message",
                    "@context": buildCanonicalContext(
                        INTERNAL_PLATFORM_CONTEXT_URL,
                    ),
                });
            });
        });

        describe("process event handlers", () => {
            beforeEach(() => {
                pi.broadcastFatalError = sandbox.fake();
                pi.sendToClient = sandbox.fake();
                pi.updateIdentifier = sandbox.fake();
                pi.process.send = sandbox.spy();
            });

            it("unexpected close events are reported, regardless of process.connected", async () => {
                // `connected` is already false by the time `close` fires in real
                // usage (see the comment on handleProcessClose); the handler must
                // rely on flaggedForTermination alone, not on `connected`.
                pi.process.connected = false;
                pi.flaggedForTermination = false;
                pi.shutdown = sandbox.stub();

                await pi.handleProcessClose("error msg");
                sandbox.assert.calledWith(
                    pi.broadcastFatalError,
                    "Error: session thread closed unexpectedly: error msg",
                );
                sandbox.assert.called(pi.shutdown);
            });

            it("an unexpected close answers jobs still waiting for a result", async () => {
                // The real broadcast: it is what answers pending jobs.
                delete pi.broadcastFatalError;
                pi.flaggedForTermination = false;
                const running = sandbox.spy();
                pi.registerCompletedJobHandler("running", running);

                await pi.handleProcessClose("SIGKILL");

                sandbox.assert.calledOnce(running);
                expect(running.firstCall.args[0].type).toBe("error");
                expect(running.firstCall.args[0].error).toContain(
                    "session thread closed unexpectedly: SIGKILL; pending operation interrupted",
                );
                expect(pi.completedJobHandlers.size).toBe(0);
            });

            it("a fatal error from the platform answers jobs still waiting", async () => {
                delete pi.broadcastFatalError;
                const running = sandbox.spy();
                pi.registerCompletedJobHandler("running", running);

                await pi.handleProcessMessage(["error", "out of memory"]);

                sandbox.assert.calledOnce(running);
                expect(running.firstCall.args[0].error).toContain(
                    "out of memory; pending operation interrupted",
                );
            });

            describe("after a fatal error", () => {
                let clock;

                beforeEach(() => {
                    delete pi.broadcastFatalError;
                    clock = sandbox.useFakeTimers({ now: Date.now() });
                    pi.process = Object.assign(new EventEmitter(), {
                        exitCode: null,
                        signalCode: null,
                        kill: sandbox.spy(),
                        unref: sandbox.spy(),
                    });
                    pi.initQueue("a secret");
                });

                afterEach(() => clock.restore());

                it("tells clients at once and lets the process send its report", async () => {
                    pi.sessions.add("a session");
                    const { process, queue } = pi;
                    const handled = pi.handleProcessMessage(["error", "boom"]);

                    sandbox.assert.calledOnce(pi.sendToClient);
                    await clock.tickAsync(2000);
                    sandbox.assert.notCalled(process.kill);
                    // Its slot stays taken, so nothing replaces it yet.
                    expect(platformInstances.get(pi.id)).toBe(pi);

                    process.emit("exit", 1);
                    await handled;
                    sandbox.assert.calledOnce(queue.shutdown);
                    expect(platformInstances.has(pi.id)).toBe(false);
                });

                it("kills a process that does not exit", async () => {
                    const handled = pi.handleProcessMessage(["error", "boom"]);
                    await clock.tickAsync(2500);
                    await handled;
                    sandbox.assert.calledOnce(pi.process.kill);
                });
            });

            it("a heartbeat timeout answers jobs still waiting", async () => {
                const clock = sandbox.useFakeTimers({ now: Date.now() });
                pi.process.on = sandbox.stub();
                pi.process.removeListener = sandbox.stub();
                pi.process.connected = true;
                const running = sandbox.spy();
                pi.registerCompletedJobHandler("running", running);

                pi.startHeartbeatMonitor();
                clock.tick(60_000);
                clock.restore();

                sandbox.assert.calledOnce(running);
                expect(running.firstCall.args[0].error).toContain(
                    "heartbeat timeout after",
                );
                expect(running.firstCall.args[0].error).toContain(
                    "pending operation interrupted",
                );
            });

            it("close events skip error reporting when flagged for termination", async () => {
                pi.process.connected = false;
                pi.flaggedForTermination = true;
                pi.shutdown = sandbox.stub();

                await pi.handleProcessClose("error msg");

                // Should NOT attempt to report error
                sandbox.assert.notCalled(pi.broadcastFatalError);
                // Should still shut down to clean up instance state
                sandbox.assert.called(pi.shutdown);
            });

            it("message events from platform thread are routed based on command: error", async () => {
                await pi.handleProcessMessage(["error", "error message"]);
                sandbox.assert.calledWith(
                    pi.broadcastFatalError,
                    "error message",
                );
            });

            it("message events from platform thread are routed based on command: updateActor", async () => {
                await pi.handleProcessMessage([
                    "updateActor",
                    "alice_away@irc.example.org",
                    "renamed identifier",
                ]);
                sandbox.assert.calledWith(
                    pi.updateIdentifier,
                    "renamed identifier",
                    "alice_away@irc.example.org",
                );
                sandbox.assert.calledWith(pi.process.send, ["updateActorAck"]);
            });

            it("updateActor failure is reported to the platform child", async () => {
                (
                    pi as unknown as { actor?: string }
                ).actor = "alice@irc.example.org";
                (
                    pi as unknown as {
                        migratePeerActorCredentials: (
                            credentials: CredentialsObject,
                            previousActorId: string,
                        ) => Promise<void>;
                    }
                ).migratePeerActorCredentials = () =>
                    Promise.reject(new Error("migration failed"));
                await expect(
                    pi.handleProcessMessage([
                        "updateActor",
                        "alice_away@irc.example.org",
                        "renamed identifier",
                        {
                            type: "credentials",
                            "@context": [],
                            actor: {
                                id: "alice_away@irc.example.org",
                                type: "person",
                            },
                            object: {
                                type: "credentials",
                                nick: "alice_away",
                                password: "hunter2",
                            },
                        },
                        "s1",
                    ]),
                ).rejects.toThrow("migration failed");
                sandbox.assert.notCalled(pi.updateIdentifier);
                sandbox.assert.calledWith(
                    pi.process.send,
                    ["updateActorFailed", "migration failed"],
                );
            });

            it("updateActor with dryRun checks peer credentials and does not re-key", async () => {
                (
                    pi as unknown as { actor?: string }
                ).actor = "alice@irc.example.org";
                const credentials: CredentialsObject = {
                    type: "credentials",
                    "@context": [],
                    actor: {
                        id: "bob@irc.example.org",
                        type: "person",
                        name: "bob",
                    },
                    object: {
                        type: "credentials",
                        nick: "bob",
                        password: "alice-secret",
                    },
                };
                let sawDryRun = false;
                (
                    pi as unknown as {
                        migratePeerActorCredentials: (
                            renamed: CredentialsObject,
                            previousActorId: string,
                            originatingSessionId?: string,
                            options?: { dryRun?: boolean },
                        ) => Promise<void>;
                    }
                ).migratePeerActorCredentials = (
                    renamed,
                    previousActorId,
                    originatingSessionId,
                    options,
                ) => {
                    expect(renamed).toEqual(credentials);
                    expect(previousActorId).toEqual("alice@irc.example.org");
                    expect(originatingSessionId).toEqual("s1");
                    sawDryRun = options?.dryRun === true;
                    return Promise.resolve();
                };

                await pi.handleProcessMessage([
                    "updateActor",
                    "bob@irc.example.org",
                    "renamed identifier",
                    credentials,
                    "s1",
                    true,
                ]);

                expect(sawDryRun).toEqual(true);
                sandbox.assert.calledWith(pi.process.send, ["updateActorAck"]);
                sandbox.assert.notCalled(pi.updateIdentifier);
            });

            it("updateActor with dryRun reports a peer collision without re-keying", async () => {
                (
                    pi as unknown as { actor?: string }
                ).actor = "alice@irc.example.org";
                (
                    pi as unknown as {
                        migratePeerActorCredentials: () => Promise<void>;
                    }
                ).migratePeerActorCredentials = () =>
                    Promise.reject(
                        new Error(
                            "cannot rename alice@irc.example.org to bob@irc.example.org: credentials already stored for bob@irc.example.org",
                        ),
                    );

                await expect(
                    pi.handleProcessMessage([
                        "updateActor",
                        "bob@irc.example.org",
                        "renamed identifier",
                        {
                            type: "credentials",
                            "@context": [],
                            actor: {
                                id: "bob@irc.example.org",
                                type: "person",
                            },
                            object: {
                                type: "credentials",
                                nick: "bob",
                                password: "alice-secret",
                            },
                        },
                        "s1",
                        true,
                    ]),
                ).rejects.toThrow("credentials already stored");

                sandbox.assert.calledWith(pi.process.send, [
                    "updateActorFailed",
                    "cannot rename alice@irc.example.org to bob@irc.example.org: credentials already stored for bob@irc.example.org",
                ]);
                sandbox.assert.notCalled(pi.updateIdentifier);
            });

            it("message events from platform thread are routed based on command: sessionUnauthorized", async () => {
                pi.registerSession("good session", "203.0.113.1");
                pi.registerSession("bad session", "203.0.113.2");

                // Exercise the JSON serialization used by child_process IPC:
                // an empty tuple slot arrives as null, not undefined.
                const ipcMessage = JSON.parse(
                    JSON.stringify([
                        "sessionUnauthorized",
                        null,
                        "bad session",
                    ]),
                );
                await pi.handleProcessMessage(ipcMessage);

                expect(pi.sessions.has("bad session")).toEqual(false);
                expect(pi.sessionIps.has("bad session")).toEqual(false);
                expect(pi.sessions.has("good session")).toEqual(true);
                // control message, not client traffic
                sandbox.assert.notCalled(pi.sendToClient);
            });

            it("a deregistered session no longer receives platform messages", async () => {
                pi.registerSession("stays");
                pi.registerSession("goes");
                await pi.handleProcessMessage([
                    "sessionUnauthorized",
                    null,
                    "goes",
                ]);

                const message = {
                    "@context": buildCanonicalContext(
                        INTERNAL_PLATFORM_CONTEXT_URL,
                    ),
                    type: "message",
                    actor: { id: "platform", type: "service" },
                    object: { type: "message", content: "hello" },
                };
                await pi.handleProcessMessage(["message", message]);

                sandbox.assert.calledWith(pi.sendToClient, "stays", message);
                sandbox.assert.neverCalledWith(
                    pi.sendToClient,
                    "goes",
                    message,
                );
            });

            it("malformed sessionUnauthorized messages leave sessions unchanged", async () => {
                const errorSpy = sandbox.spy(pi.log, "error");
                pi.registerSession("stays", "203.0.113.1");

                await pi.handleProcessMessage([
                    "sessionUnauthorized",
                    { unexpected: true },
                    "stays",
                ]);
                await pi.handleProcessMessage([
                    "sessionUnauthorized",
                    undefined,
                    42,
                ]);

                expect(pi.sessions.has("stays")).toEqual(true);
                expect(pi.sessionIps.get("stays")).toEqual("203.0.113.1");
                sandbox.assert.calledTwice(errorSpy);
                sandbox.assert.calledWith(
                    errorSpy,
                    sinon.match("platform=a platform name"),
                );
                sandbox.assert.calledWith(
                    errorSpy,
                    sinon.match("action=sessionUnauthorized"),
                );
                sandbox.assert.calledWith(
                    errorSpy,
                    sinon.match('sessionId="stays"'),
                );
            });

            it("deregistering an unknown session is a no-op", async () => {
                pi.registerSession("stays");
                await pi.handleProcessMessage([
                    "sessionUnauthorized",
                    undefined,
                    "never registered",
                ]);
                expect(pi.sessions.has("stays")).toEqual(true);
            });

            it("message events from platform thread are delivered to every registered session", async () => {
                pi.sessions.add("session one");
                pi.sessions.add("session two");
                await pi.handleProcessMessage(["blah", { foo: "bar" }]);
                sandbox.assert.calledWith(pi.sendToClient, "session one", {
                    foo: "bar",
                });
                sandbox.assert.calledWith(pi.sendToClient, "session two", {
                    foo: "bar",
                });
            });
        });
    });

    describe("credential failure handling", () => {
        let queueMock: any;
        let processMock: any;

        beforeEach(() => {
            queueMock = {
                pause: sandbox.stub().resolves(),
                resume: sandbox.stub().resolves(),
                shutdown: sandbox.stub().resolves(),
                disconnect: sandbox.stub().resolves(),
                on: sandbox.stub(),
                getJob: sandbox.stub(),
                initResultEvents: sandbox.stub(),
            };

            processMock = {
                removeAllListeners: sandbox.stub(),
                unref: sandbox.stub(),
                kill: sandbox.stub(),
            };
        });

        describe("POSITIVE: Platform initialized - credential failure should NOT terminate", () => {
            it("should keep platform alive when credential job fails on initialized platform", async () => {
                const TestPlatformInstance = getTestPlatformInstanceClass();
                pi = new TestPlatformInstance({
                    identifier: "test-platform-id",
                    platform: "xmpp",
                    parentId: "test-parent",
                    actor: "testuser@localhost",
                });

                // Override queue with our mock
                pi.queue = queueMock;
                pi.process = processMock;

                // Setup: Platform is already initialized
                pi.config = {
                    persist: true,
                    requireCredentials: ["connect"],
                };
                pi["initialized"] = true; // Set private property for test
                pi.flaggedForTermination = false;

                const job = {
                    sessionId: "session123",
                    msg: {
                        type: "connect",
                        actor: { id: "testuser@localhost", type: "person" },
                    },
                    title: "xmpp-1",
                    sessionSecret: "secret",
                };

                const errorResult = "credentials mismatch for testuser@localhost";

                pi.sendToClient = sandbox.stub();

                // Simulate job failure
                await pi.handleJobResult("failed", job, errorResult);

                // ASSERTIONS
                // 1. Platform should NOT be flagged for termination
                expect(pi.flaggedForTermination).toBe(false);

                // 2. Queue should NOT be paused
                sinon.assert.notCalled(queueMock.pause);

                // 3. Platform should remain initialized
                expect(pi.isInitialized()).toBe(true);

                // 4. Error should still be sent to client
                sinon.assert.called(pi.sendToClient);
            });

            it("should allow subsequent jobs after non-fatal credential error", async () => {
                const TestPlatformInstance = getTestPlatformInstanceClass();
                pi = new TestPlatformInstance({
                    identifier: "test-platform-id",
                    platform: "xmpp",
                    parentId: "test-parent",
                    actor: "testuser@localhost",
                });

                pi.queue = queueMock;
                pi.process = processMock;

                pi.config = {
                    persist: true,
                    requireCredentials: ["connect"],
                };
                pi["initialized"] = true; // Set private property for test
                pi.flaggedForTermination = false;
                pi.sendToClient = sandbox.stub();

                const failedJob = {
                    sessionId: "session123",
                    msg: {
                        type: "connect",
                        actor: { id: "testuser@localhost", type: "person" },
                    },
                    title: "xmpp-1",
                    sessionSecret: "secret",
                };

                // First job fails with credential error
                await pi.handleJobResult("failed", failedJob, "credential error");

                // Platform should still be operational
                expect(pi.flaggedForTermination).toBe(false);
                expect(pi.isInitialized()).toBe(true);

                // Second job succeeds
                const successJob = {
                    sessionId: "session456",
                    msg: {
                        type: "send",
                        actor: { id: "testuser@localhost", type: "person" },
                    },
                    title: "xmpp-2",
                    sessionSecret: "secret",
                };

                await pi.handleJobResult("completed", successJob, undefined);

                // Platform should still be alive
                expect(pi.flaggedForTermination).toBe(false);
                expect(pi.isInitialized()).toBe(true);
            });
        });

        describe("NEGATIVE: Platform NOT initialized - credential failure SHOULD terminate", () => {
            it("should terminate platform when credential job fails on uninitialized platform", async () => {
                const TestPlatformInstance = getTestPlatformInstanceClass();
                pi = new TestPlatformInstance({
                    identifier: "test-platform-id",
                    platform: "xmpp",
                    parentId: "test-parent",
                    actor: "testuser@localhost",
                });

                pi.queue = queueMock;
                pi.process = processMock;

                // Setup: Platform is NOT initialized
                pi.config = {
                    persist: true,
                    initialized: false,
                    requireCredentials: ["connect"],
                };
                pi.flaggedForTermination = false;
                pi.sendToClient = sandbox.stub();

                const job = {
                    sessionId: "session123",
                    msg: {
                        type: "connect",
                        actor: { id: "testuser@localhost", type: "person" },
                    },
                    title: "xmpp-1",
                    sessionSecret: "secret",
                };

                const errorResult = "invalid credentials for testuser@localhost";

                // Simulate job failure on uninitialized platform
                await pi.handleJobResult("failed", job, errorResult);

                // ASSERTIONS
                // 1. Platform SHOULD be flagged for termination
                expect(pi.flaggedForTermination).toBe(true);

                // 2. Queue SHOULD be paused
                sinon.assert.calledOnce(queueMock.pause);

                // 3. Platform should remain uninitialized
                expect(pi.isInitialized()).toBe(false);

                // 4. Error should still be sent to client
                sinon.assert.called(pi.sendToClient);
            });

            it("should pause queue when credential initialization fails", async () => {
                const TestPlatformInstance = getTestPlatformInstanceClass();
                pi = new TestPlatformInstance({
                    identifier: "test-platform-id",
                    platform: "xmpp",
                    parentId: "test-parent",
                    actor: "testuser@localhost",
                });

                pi.queue = queueMock;
                pi.process = processMock;

                pi.config = {
                    persist: true,
                    initialized: false,
                    requireCredentials: ["connect"],
                };
                pi.sendToClient = sandbox.stub();

                const job = {
                    sessionId: "session123",
                    msg: {
                        type: "connect",
                        actor: { id: "testuser@localhost", type: "person" },
                    },
                    title: "xmpp-1",
                    sessionSecret: "secret",
                };

                await pi.handleJobResult("failed", job, "connection failed");

                // Queue must be paused
                sinon.assert.calledOnce(queueMock.pause);
            });

            it("a replaced worker's late credential failure leaves the shared queue running", async () => {
                const TestPlatformInstance = getTestPlatformInstanceClass();
                pi = new TestPlatformInstance({
                    identifier: "test-platform-id",
                    platform: "xmpp",
                    parentId: "test-parent",
                    actor: "testuser@localhost",
                });
                pi.queue = queueMock;
                pi.process = processMock;
                pi.config = {
                    persist: true,
                    initialized: false,
                    requireCredentials: ["connect"],
                };
                const callback = sandbox.stub();
                pi.registerCompletedJobHandler("xmpp-1", callback);
                pi.markReplaced();

                await pi.handleJobResult(
                    "failed",
                    {
                        sessionId: "session123",
                        msg: {
                            type: "connect",
                            actor: { id: "testuser@localhost", type: "person" },
                        },
                        title: "xmpp-1",
                    },
                    "connection failed",
                );

                // The replacement shares this queue; pausing it would make
                // every later add() fail with "queue closed".
                sinon.assert.notCalled(queueMock.pause);
                sinon.assert.calledOnce(callback);
            });
        });
    });
});

describe("childPlatformConfig", () => {
    const packageConfig = {
        "@sockethub/platform-feeds": { connectTimeoutMs: 7000 },
        "@sockethub/platform-webpush": {
            vapid: { publicKey: "public" },
            scheduledDelivery: { secret: "s".repeat(32) },
        },
        "@sockethub/platform-irc": {},
    };

    it("forwards a platform's own entry", () => {
        expect(childPlatformConfig("feeds", packageConfig)).toEqual({
            connectTimeoutMs: 7000,
        });
        expect(childPlatformConfig("irc", packageConfig)).toBeUndefined();
        expect(childPlatformConfig("xmpp", packageConfig)).toBeUndefined();
        expect(childPlatformConfig("feeds", undefined)).toBeUndefined();
    });

    it("keeps the scheduled delivery settings in the server", () => {
        expect(childPlatformConfig("webpush", packageConfig)).toEqual({
            vapid: { publicKey: "public" },
        });
        expect(
            childPlatformConfig("webpush", {
                "@sockethub/platform-webpush": {
                    scheduledDelivery: { secret: "s".repeat(32) },
                },
            }),
        ).toBeUndefined();
    });
});
