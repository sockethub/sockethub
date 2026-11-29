import EventEmitter from "node:events";
import { expect } from "chai";
import * as sinon from "sinon";

import {
    addPlatformContext,
    buildCanonicalContext,
    type Logger,
} from "@sockethub/schemas";

import { JobQueue } from "./index";

const mockLogger: Logger = {
    error: () => {},
    warn: () => {},
    info: () => {},
    debug: () => {},
};

const TEST_PLATFORM_ID = "test-platform";
const TEST_PLATFORM_CONTEXT_URL =
    "https://sockethub.org/ns/context/platform/test-platform/v1.jsonld";
const TEST_CONTEXT = buildCanonicalContext(TEST_PLATFORM_CONTEXT_URL);

addPlatformContext(TEST_PLATFORM_ID, TEST_PLATFORM_CONTEXT_URL);

describe("JobQueue", () => {
    let MockBull, jobQueue, cryptoMocks, sandbox;

    beforeEach(() => {
        sandbox = sinon.createSandbox();
        cryptoMocks = {
            objectHash: sandbox.stub(),
            decrypt: sandbox.stub(),
            encrypt: sandbox.stub(),
            hash: sandbox.stub(),
        };
        MockBull = sandbox.stub().returns({
            add: sandbox.stub(),
            getJob: sandbox.stub(),
            removeAllListeners: sandbox.stub(),
            pause: sandbox.stub(),
            resume: sandbox.stub(),
            isPaused: sandbox.stub(),
            obliterate: sandbox.stub(),
            isRunning: sandbox.stub(),
            close: sandbox.stub(),
            emit: sandbox.stub(),
            disconnect: sandbox.stub(),
            on: sandbox.stub().callsArgWith(1, "a job id", "a result string"),
        });

        class TestJobQueue extends JobQueue {
            init() {
                // BullMQ v5+ prohibits colons in queue names, so replace with dashes
                const queueName = this.queueId.replace(/:/g, "-");
                this.redisConnection = MockBull();
                this.queue = MockBull(queueName, {
                    connection: this.redisConnection,
                });
                this.events = MockBull(queueName, {
                    connection: this.redisConnection,
                });
            }
            initCrypto() {
                this.crypto = cryptoMocks;
            }
            getQueueId() {
                return this.queueId;
            }
        }
        jobQueue = new TestJobQueue(
            "a parent id",
            "a session id",
            "secret is 32 char long like this",
            {
                url: "redis config",
            },
            mockLogger,
        );
        jobQueue.emit = sandbox.stub();
    });

    afterEach(() => {
        sinon.restore();
        sandbox.reset();
    });

    it("returns a valid JobQueue object", () => {
        sinon.assert.calledThrice(MockBull);
        sinon.assert.calledWith(
            MockBull,
            "sockethub-a parent id-data-layer-queue-a session id",
            {
                connection: MockBull(),
            },
        );
        expect(typeof jobQueue).to.equal("object");
        expect(jobQueue.getQueueId()).to.equal(
            `sockethub:a parent id:data-layer:queue:a session id`,
        );
        expect(typeof jobQueue.add).to.equal("function");
        expect(typeof jobQueue.getJob).to.equal("function");
        expect(typeof jobQueue.shutdown).to.equal("function");
    });

    // describe("initResultEvents", () => {
    //     it("registers handlers when called", () => {
    //         bullMocks.on.reset();
    //         // jobQueue.initResultEvents();
    //         expect(bullMocks.on.callCount).to.eql(4);
    //         sinon.assert.calledWith(bullMocks.on, "global:completed");
    //         sinon.assert.calledWith(bullMocks.on, "global:error");
    //         sinon.assert.calledWith(bullMocks.on, "global:failed");
    //         sinon.assert.calledWith(bullMocks.on, "failed");
    //     });
    // });

    describe("createJob", () => {
        it("returns expected job format", () => {
            cryptoMocks.encrypt.returns("an encrypted message");
            const job = jobQueue.createJob("a socket id", {
                "@context": TEST_CONTEXT,
                id: "an identifier",
            });
            expect(job).to.eql({
                title: `${TEST_PLATFORM_ID}-${jobQueue.generation}-0`,
                msg: "an encrypted message",
                sessionId: "a socket id",
            });
        });

        it("gives each queue object its own titles, so a replacement's never repeat", () => {
            cryptoMocks.encrypt.returns("an encrypted message");
            const other = new jobQueue.constructor(
                "a parent id",
                "an instance id",
                "secret is 32 char long like this",
                { url: "redis config" },
            );
            const msg = { "@context": TEST_CONTEXT };
            expect(other.createJob("s", msg).title).not.to.equal(
                jobQueue.createJob("s", msg).title,
            );
        });

        it("uses counter even when an id is provided (ids may repeat)", () => {
            cryptoMocks.encrypt.returns("an encrypted message");
            let job = jobQueue.createJob("a socket id", {
                "@context": TEST_CONTEXT,
                id: "a reused identifier",
            });
            expect(job).to.eql({
                title: `${TEST_PLATFORM_ID}-${jobQueue.generation}-0`,
                msg: "an encrypted message",
                sessionId: "a socket id",
            });
            job = jobQueue.createJob("a socket id", {
                "@context": TEST_CONTEXT,
                id: "a reused identifier",
            });
            expect(job).to.eql({
                title: `${TEST_PLATFORM_ID}-${jobQueue.generation}-1`,
                msg: "an encrypted message",
                sessionId: "a socket id",
            });
        });

        it("falls back to `unknown` when no platform context is registered", () => {
            cryptoMocks.encrypt.returns("an encrypted message");
            const job = jobQueue.createJob("a socket id", {
                id: "an identifier",
            });
            expect(job).to.eql({
                title: `unknown-${jobQueue.generation}-0`,
                msg: "an encrypted message",
                sessionId: "a socket id",
            });
        });
    });

    describe("getJob", () => {
        const encryptedJob = {
            data: {
                title: "a title",
                msg: "an encrypted msg",
                sessionId: "a socket id",
            },
        };

        it("handles fetching a valid job", async () => {
            jobQueue.queue.getJob.returns(encryptedJob);
            cryptoMocks.decrypt.returns("an unencrypted message");
            const job = await jobQueue.getJob("a valid job");
            sinon.assert.calledOnceWithExactly(
                jobQueue.queue.getJob,
                "a valid job",
            );
            encryptedJob.data.msg = "an unencrypted message";
            expect(job).to.eql(encryptedJob);
        });

        it("handles fetching an invalid job", async () => {
            jobQueue.queue.getJob.returns(undefined);
            const job = await jobQueue.getJob("an invalid job");
            expect(job).to.eql(undefined);
            sinon.assert.calledOnceWithExactly(
                jobQueue.queue.getJob,
                "an invalid job",
            );
            sinon.assert.notCalled(cryptoMocks.decrypt);
        });

        it("removes sessionSecret", async () => {
            jobQueue.queue.getJob.returns(encryptedJob);
            cryptoMocks.decrypt.returns({
                foo: "bar",
                sessionSecret: "yarg",
            });
            const job = await jobQueue.getJob("a valid job");
            sinon.assert.calledOnceWithExactly(
                jobQueue.queue.getJob,
                "a valid job",
            );
            // eslint-disable-next-line @typescript-eslint/ban-ts-comment
            // @ts-ignore
            encryptedJob.data.msg = {
                foo: "bar",
            };
            expect(job).to.eql(encryptedJob);
        });
    });

    describe("add", () => {
        it("stores encrypted job", async () => {
            cryptoMocks.encrypt.returns("encrypted foo");
            jobQueue.queue.isPaused.returns(false);
            const title = `${TEST_PLATFORM_ID}-${jobQueue.generation}-0`;
            const resultJob = {
                title,
                sessionId: "a socket id",
                msg: "encrypted foo",
            };
            const res = await jobQueue.add("a socket id", {
                "@context": TEST_CONTEXT,
                id: "an identifier",
            });
            sinon.assert.calledOnce(jobQueue.queue.isPaused);
            sinon.assert.notCalled(jobQueue.queue.emit);
            sinon.assert.calledOnceWithExactly(
                jobQueue.queue.add,
                title,
                resultJob,
                {
                    removeOnComplete: { age: 300 },
                    removeOnFail: { age: 300 },
                },
            );
            expect(res).to.eql(resultJob);
        });
        it("fails job if queue paused", async () => {
            cryptoMocks.encrypt.returns("encrypted foo");
            jobQueue.queue.isPaused.returns(true);
            try {
                await jobQueue.add("a socket id", {
                    "@context": TEST_CONTEXT,
                    id: "an identifier",
                });
            } catch (err) {
                expect(err.toString()).to.eql("Error: queue closed");
            }
            sinon.assert.calledOnce(jobQueue.queue.isPaused);
            sinon.assert.notCalled(jobQueue.queue.add);
        });
    });

    it("pause", async () => {
        await jobQueue.pause();
        sinon.assert.calledOnce(jobQueue.queue.pause);
    });

    it("resume", async () => {
        await jobQueue.resume();
        sinon.assert.calledOnce(jobQueue.queue.resume);
    });

    describe("shutdown", () => {
        // it("is sure to pause when not already paused", async () => {
        //     sinon.assert.notCalled(jobQueue.queue.pause);
        //     jobQueue.initWorker();
        //     sinon.assert.notCalled(jobQueue.queue.pause);
        //     jobQueue.queue.isPaused.returns(false);
        //     sinon.assert.notCalled(jobQueue.queue.pause);
        //     await jobQueue.shutdown();
        //     sinon.assert.calledOnce(jobQueue.queue.pause);
        //     sinon.assert.calledOnce(jobQueue.queue.removeAllListeners);
        //     sinon.assert.calledOnce(jobQueue.queue.obliterate);
        // });
        it("skips pausing when already paused", async () => {
            jobQueue.queue.isPaused.returns(true);
            sinon.assert.notCalled(jobQueue.queue.pause);
            await jobQueue.shutdown();
            sinon.assert.notCalled(jobQueue.queue.pause);
            sinon.assert.calledOnce(jobQueue.queue.removeAllListeners);
            sinon.assert.calledOnce(jobQueue.queue.obliterate);
        });
    });

    describe("disconnect", () => {
        it("closes connections without pausing or obliterating the queue", async () => {
            await jobQueue.disconnect();
            sinon.assert.called(jobQueue.queue.removeAllListeners);
            sinon.assert.called(jobQueue.queue.close);
            sinon.assert.called(jobQueue.events.close);
            sinon.assert.calledWith(jobQueue.events.removeAllListeners, "completed");
            sinon.assert.calledWith(jobQueue.events.removeAllListeners, "failed");
            sinon.assert.notCalled(jobQueue.queue.pause);
            sinon.assert.notCalled(jobQueue.queue.obliterate);
        });

        it("emits an in-flight completion before it drops listeners", async () => {
            let release: (job: unknown) => void = () => {};
            const pending = new Promise((resolve) => {
                release = resolve;
            });
            const job = {
                data: {
                    title: "irc-1",
                    msg: { type: "send" },
                    sessionId: "socket-1",
                },
                remove: sandbox.stub().resolves(),
            };
            jobQueue.queue.getJob.returns(pending);
            jobQueue.queue.client = Promise.resolve({
                xdel: sandbox.stub().resolves(),
            });
            jobQueue.queue.keys = { events: "bull:events" };
            cryptoMocks.decrypt.returns({ type: "send" });
            let completed: (
                payload: { jobId: string; returnvalue: unknown },
                eventId: string,
            ) => void = () => {};
            jobQueue.events.on = sandbox
                .stub()
                .callsFake(
                    (
                        event: string,
                        handler: (
                            payload: { jobId: string; returnvalue: unknown },
                            eventId: string,
                        ) => void,
                    ) => {
                        if (event === "completed") completed = handler;
                    },
                );
            // The test double replaces init(), so bind the real handlers now.
            jobQueue.bindResultEvents();
            const delivered = sandbox.stub();
            jobQueue.emit = EventEmitter.prototype.emit;
            jobQueue.on("completed", delivered);
            jobQueue.queue.removeAllListeners = sandbox.stub().callsFake((event?: string) => {
                // The queue and the event stream are one mock. Dropping the
                // stream listeners happens before the result is emitted;
                // dropping this queue's own listeners must happen after.
                if (event) return;
                sinon.assert.calledOnce(delivered);
            });
            completed({ jobId: "job-1", returnvalue: "ok" }, "10-0");
            const closing = jobQueue.disconnect();
            await Promise.resolve();
            sinon.assert.notCalled(delivered);
            release(job);
            await closing;
            sinon.assert.calledOnce(delivered);
            sinon.assert.calledWithExactly(jobQueue.queue.removeAllListeners);
        });

        it("propagates errors from the underlying connection close", async () => {
            jobQueue.queue.close.rejects(new Error("close failed"));
            let err: Error | undefined;
            try {
                await jobQueue.disconnect();
            } catch (e) {
                err = e as Error;
            }
            expect(err?.message).to.equal("close failed");
        });
    });

    describe("decryptJobData", () => {
        it("decrypts and returns expected object", () => {
            cryptoMocks.decrypt.returnsArg(0);
            const jobData = {
                data: {
                    title: "foo",
                    msg: "encryptedjobdata",
                    sessionId: "foobar",
                },
            };
            const secret = "secretstring";
            expect(jobQueue.decryptJobData(jobData, secret)).to.be.eql(
                jobData.data,
            );
        });
    });

    describe("decryptActivityStream", () => {
        it("decrypts and returns expected object", () => {
            cryptoMocks.decrypt.returnsArg(0);
            const jobData = "encryptedjobdata";
            const secret = "secretstring";
            expect(jobQueue.decryptActivityStream(jobData, secret)).to.be.eql(
                jobData,
            );
        });
    });
});
