import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import {
    buildAliveKey,
    CredentialsStore,
    type JobDataDecrypted,
    JobQueue,
    JobWorker,
    KNOWN_SERVERS_KEY,
    redisCheck,
    sweepOrphanedQueues,
} from "@sockethub/data-layer";
import {
    type ActivityStream,
    addPlatformContext,
    type CredentialsObject,
} from "@sockethub/schemas";
import { crypto } from "@sockethub/util/crypto";
import type { Queue } from "bullmq";
import Redis from "ioredis";

const REDIS_HOST = process.env.REDIS_HOST || "localhost";
const REDIS_URL = `redis://${REDIS_HOST}:6379`;

const BAR_PLATFORM_CONTEXT_URL =
    "https://sockethub.org/ns/context/platform/bar/v1.jsonld";
// Register "bar" so resolvePlatformId() can map the @context entry back to the
// platform id used in job titles.
addPlatformContext("bar", BAR_PLATFORM_CONTEXT_URL);

const actor = `${(Math.random() + 1).toString(36).substring(2)}`;
const creds: CredentialsObject = {
    type: "credentials",
    "@context": [
        "https://www.w3.org/ns/activitystreams",
        "https://sockethub.org/ns/context/v1.jsonld",
        BAR_PLATFORM_CONTEXT_URL,
    ],
    actor: {
        type: "person",
        id: actor,
    },
    object: {
        type: "credentials",
        password: "secret",
    },
};
// SHA-256 of `creds.object` (see Crypto.objectHash).
const credsHash =
    "8ab6f374809a069edf089497d3d091c467699fac4f6330dd056f662887995891";
const testSecret = "aB3#xK9mP2qR7wZ4cT8nY6vH1jL5fD0s";

describe("CredentialsStore", () => {
    let store: CredentialsStore;
    it("initializes", () => {
        store = new CredentialsStore("foo", "bar", testSecret, {
            url: REDIS_URL,
        });
    });

    it("get non-existent value", async () => {
        await expect(store.get(actor, credsHash)).rejects.toThrow(
            `credentials not found for ${actor}`,
        );
    });

    it("save", async () => {
        await store.save(actor, creds);
    });

    it("get", async () => {
        expect(await store.get(actor, credsHash)).toEqual(creds);
    });

    it("handles credential updates", async () => {
        await store.save(actor, creds);

        const updatedCreds = {
            ...creds,
            object: { type: "updated", password: "updated-secret" },
        };
        await store.save(actor, updatedCreds);

        const newHash = crypto.objectHash(updatedCreds.object);
        const retrieved = await store.get(actor, newHash);
        expect(retrieved).toEqual(updatedCreds);
    });

    it("allows hash matching when password is missing without share validation", async () => {
        const noPasswordCreds: CredentialsObject = {
            ...creds,
            object: { type: "credentials" },
        };
        await store.save(actor, noPasswordCreds);

        const hash = crypto.objectHash(noPasswordCreds.object);
        await expect(store.get(actor, hash)).resolves.toEqual(noPasswordCreds);
    });

    it("isolates credentials by session", async () => {
        const store2 = new CredentialsStore(
            "foo",
            "different-session",
            testSecret,
            {
                url: REDIS_URL,
            },
        );

        await store.save(actor, creds);

        // Different session shouldn't see these creds
        await expect(store2.get(actor, credsHash)).rejects.toThrow();

        await store2.store.disconnect();
    });

    it("shutdown", async () => {
        await store.store.disconnect();
    });
});

describe("connect and disconnect", () => {
    interface JobInstance {
        init(): void;
        shutdown(): Promise<void>;
    }

    for (const o of [
        { name: "queue", class: JobQueue },
        { name: "worker", class: JobWorker },
    ]) {
        describe(o.name, () => {
            let i: JobInstance;
            beforeEach(async () => {
                i = new o.class("lifecycle-testid", "sessionid", testSecret, {
                    url: REDIS_URL,
                }) as unknown as JobInstance;
                if (o.name === "worker") {
                    i.init();
                    // BullMQ opens worker connections asynchronously. Let them
                    // settle before the test tears the worker down; otherwise
                    // Bun can report late socket-close errors in the next test.
                    await new Promise((resolve) => setTimeout(resolve, 100));
                }
            });

            it("is active", () => {
                expect(typeof i.shutdown).toEqual("function");
            });

            afterEach(async () => {
                await i.shutdown();
            });
        });
    }
});

describe("JobQueue", () => {
    const as: ActivityStream = {
        type: "foo",
        "@context": [
            "https://www.w3.org/ns/activitystreams",
            "https://sockethub.org/ns/context/v1.jsonld",
            BAR_PLATFORM_CONTEXT_URL,
        ],
        actor: {
            id: "bar",
            type: "person",
        },
    };
    let queue: JobQueue;
    let worker: JobWorker;

    beforeEach(() => {
        // Isolate BullMQ event streams so previous tests cannot replay completions.
        const instanceId = randomUUID();
        queue = new JobQueue("testid", instanceId, testSecret, {
            url: REDIS_URL,
        });
        worker = new JobWorker("testid", instanceId, testSecret, {
            url: REDIS_URL,
        });
    });

    it("add job and get job on queue", async () => {
        // Set up promise that resolves when job completes
        const completedPromise = new Promise<JobDataDecrypted>((resolve) => {
            queue.on("completed", (jobData: JobDataDecrypted) => {
                expect(jobData).toEqual({
                    title: expect.stringMatching(/^bar-[0-9a-f]{8}-0$/),
                    sessionId: "socket id",
                    msg: as,
                });
                resolve(jobData);
            });
        });

        // Register job handler before adding job
        worker.onJob(
            async (
                job: JobDataDecrypted,
            ): Promise<string | undefined | ActivityStream> => {
                expect(job).toEqual({
                    title: expect.stringMatching(/^bar-[0-9a-f]{8}-0$/),
                    sessionId: "socket id",
                    msg: as,
                });
                return undefined;
            },
        );

        // Give worker time to establish Redis connection and start polling
        await new Promise((resolve) => setTimeout(resolve, 100));

        // Add job and verify it was queued
        const job = await queue.add("socket id", as);
        expect(job.msg.length).toBeGreaterThan(0);
        expect(job.title).toMatch(/^bar-[0-9a-f]{8}-0$/);
        expect(job.sessionId).toEqual("socket id");

        // Wait for job to complete
        await completedPromise;
    });

    it("removes a delivered result from Redis", async () => {
        const completed = new Promise<void>((resolve) => {
            queue.on("completed", () => resolve());
        });
        worker.onJob(async () => "x".repeat(100_000));
        await new Promise((resolve) => setTimeout(resolve, 100));
        await queue.add("socket id", as);
        await completed;

        const bull = (queue as unknown as { queue: Queue }).queue;
        const client = await bull.client;
        const resultLeft = async () => {
            const counts = await bull.getJobCounts("completed");
            const events = await client.xrange(bull.keys.events, "-", "+");
            const completedEvents = events.filter(
                ([, fields]) => fields[1] === "completed",
            );
            return counts.completed + completedEvents.length;
        };
        const deadline = Date.now() + 2000;
        while ((await resultLeft()) > 0 && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(await resultLeft()).toBe(0);
    });

    it("never stores a result or failure reason in clear text", async () => {
        const marker = `private-${randomUUID()}`;
        const bull = (queue as unknown as { queue: Queue }).queue;
        const client = await bull.client;
        // Every copy BullMQ keeps: the job hash and the event stream. Read
        // while the job is finished but nothing has been cleaned up yet.
        const stored = async () => {
            const jobs = await bull.getJobs(["completed", "failed"]);
            return JSON.stringify([
                await Promise.all(
                    jobs.map((job) => client.hgetall(bull.toKey(job.id))),
                ),
                await client.xrange(bull.keys.events, "-", "+"),
            ]);
        };
        // Hold back the cleanup that normally deletes a delivered result.
        const internals = queue as unknown as {
            removeResult: () => Promise<void>;
        };
        internals.removeResult = async () => {};

        const outcomes: unknown[] = [];
        const settled = new Promise<void>((resolve) => {
            const record = (_job: JobDataDecrypted, outcome: unknown) => {
                outcomes.push(outcome);
                if (outcomes.length === 2) resolve();
            };
            queue.on("completed", record);
            queue.on("failed", record);
        });
        worker.onJob(async (job) => {
            if (job.msg.type === "fail") throw new Error(marker);
            return marker;
        });
        await new Promise((resolve) => setTimeout(resolve, 100));
        await queue.add("socket id", as);
        await queue.add("socket id", { ...as, type: "fail" });
        await settled;

        expect(outcomes).toEqual([marker, marker]);
        const contents = await stored();
        // The copies are there to be read, and neither shows the marker.
        expect(contents).toContain("returnvalue");
        expect(contents).toContain("failedReason");
        expect(contents).not.toContain(marker);
    });

    it("passes on a failure reason BullMQ wrote itself", async () => {
        const reason = "job stalled more than allowable limit";
        const failed = new Promise<string>((resolve) => {
            queue.on("failed", (_job, error: string) => resolve(error));
        });
        const bull = (queue as unknown as { queue: Queue }).queue;
        const client = await bull.client;
        await queue.add("socket id", as);
        const [job] = await bull.getJobs(["waiting"]);
        // How BullMQ marks a job for its next worker to fail.
        await client.hset(bull.toKey(job.id), "defa", reason);
        worker.onJob(async () => undefined);
        expect(await failed).toBe(reason);
    });

    it("handles job failures", async () => {
        // Set up promise that resolves when job fails
        const failedPromise = new Promise<void>((resolve) => {
            queue.on("failed", (jobData: JobDataDecrypted, error: string) => {
                expect(jobData.msg.type).toEqual("foo");
                expect(error).toContain("simulated error");
                resolve();
            });
        });

        // Register job handler that will fail
        worker.onJob(async (_job: JobDataDecrypted) => {
            throw new Error("simulated error");
        });

        // Give worker time to establish Redis connection and start polling
        await new Promise((resolve) => setTimeout(resolve, 100));

        // Add job and wait for it to fail
        await queue.add("socket id", as);
        await failedPromise;
    });

    it("rejects jobs when queue is paused", async () => {
        // Initialize worker first (even though we won't use it) to avoid shutdown errors
        worker.onJob(async () => undefined);

        await queue.pause();

        await expect(queue.add("socket id", as)).rejects.toThrow(
            "queue closed",
        );
    });

    it("can resume paused queue", async () => {
        await queue.pause();
        await queue.resume();

        worker.onJob(async () => undefined);

        // Should work after resume
        const job = await queue.add("socket id", as);
        expect(job.title).toBeDefined();
    });

    it("processes multiple jobs in sequence", async () => {
        const jobCount = 5;
        let completedCount = 0;

        // Set up promise that resolves when all jobs complete
        const allCompletedPromise = new Promise<void>((resolve) => {
            queue.on("completed", () => {
                completedCount++;
                if (completedCount === jobCount) {
                    resolve();
                }
            });
        });

        // Register job handler
        worker.onJob(async (_job: JobDataDecrypted) => {
            return undefined;
        });

        // Give worker time to be ready
        await new Promise((resolve) => setTimeout(resolve, 100));

        // Add all jobs
        for (let i = 0; i < jobCount; i++) {
            await queue.add("socket id", { ...as, id: `job-${i}` });
        }

        // Wait for all jobs to complete
        await allCompletedPromise;
    });

    it("handles worker returning ActivityStream", async () => {
        const returnAS: ActivityStream = {
            type: "result",
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/bar/v1.jsonld",
            ],
            actor: { id: "bar", type: "person" },
        };

        // Set up promise that resolves when job completes
        const completedPromise = new Promise<void>((resolve) => {
            queue.on("completed", (_jobData, result) => {
                expect(result).toEqual(returnAS);
                resolve();
            });
        });

        // Register job handler
        worker.onJob(async () => returnAS);

        // Give worker time to be ready
        await new Promise((resolve) => setTimeout(resolve, 100));

        // Add job and wait for completion
        await queue.add("socket id", as);
        await completedPromise;
    });

    it("handles worker returning undefined", async () => {
        // Set up promise that resolves when job completes
        const completedPromise = new Promise<void>((resolve) => {
            queue.on("completed", (_jobData, result) => {
                // BullMQ converts undefined to null in the result
                expect(result).toBeNull();
                resolve();
            });
        });

        // Register job handler
        worker.onJob(async () => undefined);

        // Give worker time to be ready
        await new Promise((resolve) => setTimeout(resolve, 100));

        // Add job and wait for completion
        await queue.add("socket id", as);
        await completedPromise;
    });

    it("encrypts and decrypts job data correctly", async () => {
        const complexAS: ActivityStream = {
            type: "send",
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                "https://sockethub.org/ns/context/platform/irc/v1.jsonld",
            ],
            actor: { id: "user@example.com", type: "person" },
            object: {
                type: "message",
                content: "Hello with special chars: émojis 🎉",
            },
        };

        // Set up promise that resolves when job is processed
        const processedPromise = new Promise<void>((resolve) => {
            worker.onJob(async (job: JobDataDecrypted) => {
                expect(job.msg).toEqual(complexAS);
                resolve();
                return undefined;
            });
        });

        // Give worker time to be ready
        await new Promise((resolve) => setTimeout(resolve, 100));

        // Add job and wait for processing
        await queue.add("socket id", complexAS);
        await processedPromise;
    });

    afterEach(async () => {
        queue.removeAllListeners();
        await queue.shutdown();
        await worker.shutdown();
    });
});

/**
 * Redis connection failure tests
 *
 * These tests document a known issue: secure-store-redis (used by CredentialsStore)
 * does not properly handle Redis connection errors. Instead of returning rejected
 * promises, errors escape as unhandled exceptions, which can crash the process.
 *
 * The workaround in sockethub is to catch errors in middleware (store-credentials.ts)
 * and handle them gracefully. However, the underlying library bug remains.
 *
 * These tests are skipped because they expose unhandled exceptions that crash the
 * test runner. They serve as documentation of the issue.
 */
describe.skip("Redis connection failure", () => {
    const INVALID_REDIS_URL = "redis://localhost:6399"; // Non-existent port

    it("redisCheck throws on connection timeout", async () => {
        // BUG: secure-store-redis throws unhandled exceptions instead of rejecting
        await expect(redisCheck({ url: INVALID_REDIS_URL })).rejects.toThrow();
    }, 15000);

    it("CredentialsStore fails gracefully on unavailable Redis", async () => {
        const store = new CredentialsStore("foo", "bar", testSecret, {
            url: INVALID_REDIS_URL,
        });
        // BUG: secure-store-redis throws unhandled exceptions instead of rejecting
        await expect(store.get("actor", undefined)).rejects.toThrow();
    }, 15000);

    it("JobQueue fails on unavailable Redis", async () => {
        const queue = new JobQueue("testid", "sessionid", testSecret, {
            url: INVALID_REDIS_URL,
        });

        const as: ActivityStream = {
            type: "foo",
            "@context": [
                "https://www.w3.org/ns/activitystreams",
                "https://sockethub.org/ns/context/v1.jsonld",
                BAR_PLATFORM_CONTEXT_URL,
            ],
            actor: { id: "bar", type: "person" },
        };

        // BUG: ioredis/BullMQ may also throw unhandled errors
        await expect(queue.add("socket id", as)).rejects.toThrow();

        try {
            await queue.shutdown();
        } catch {
            // Expected to fail
        }
    }, 15000);
});

describe("JobWorker with inOrder", () => {
    it("starts overlapping jobs in queue order", async () => {
        const total = 300;
        const id = randomUUID();
        const orderedQueue = new JobQueue("order", id, testSecret, {
            url: REDIS_URL,
        });
        const orderedWorker = new JobWorker(
            "order",
            id,
            testSecret,
            { url: REDIS_URL },
            { concurrency: 20, inOrder: true },
        );
        const started: Array<number> = [];
        let running = 0;
        let mostRunning = 0;
        const finished = new Promise<void>((resolve) => {
            let left = total;
            orderedWorker.onJob(async (job) => {
                started.push(Number(job.msg.object.content));
                mostRunning = Math.max(mostRunning, ++running);
                // Uneven, so that jobs finish while others are fetched.
                await Bun.sleep((started.length * 7) % 5);
                running--;
                if (--left === 0) resolve();
                return undefined;
            });
        });
        try {
            for (let i = 0; i < total; i++) {
                void orderedQueue.add("socket", {
                    type: "send",
                    "@context": creds["@context"],
                    actor: { type: "person", id: "sender" },
                    object: { type: "message", content: String(i) },
                });
            }
            await finished;
            expect(started).toEqual(Array.from({ length: total }, (_, i) => i));
            expect(mostRunning).toBeGreaterThan(1);
        } finally {
            await orderedWorker.shutdown();
            await orderedQueue.shutdown();
        }
    }, 20_000);
});

describe("sweepOrphanedQueues", () => {
    // Unique ids so a shared Redis (or a parallel run) is never touched.
    const tag = crypto.randId(8);
    const crashed = `crash${tag}`;
    const alive = `alive${tag}`;
    const older = `older${tag}`;
    const prefix = (parentId: string) =>
        `bull:sockethub-${parentId}-data-layer-queue-q${tag}`;
    let client: Redis;

    beforeEach(async () => {
        client = new Redis(REDIS_URL);
        for (const parentId of [crashed, alive, older]) {
            await client.set(`${prefix(parentId)}:meta`, "1");
            // An event two hours old (stream ids are millisecond timestamps).
            await client.xadd(
                `${prefix(parentId)}:events`,
                `${Date.now() - 2 * 60 * 60 * 1000}-0`,
                "event",
                "completed",
            );
        }
        await client.sadd(KNOWN_SERVERS_KEY, crashed, alive);
        await client.set(buildAliveKey(alive), "1", "PX", 60_000);
    });

    afterEach(async () => {
        for (const parentId of [crashed, alive, older]) {
            await client.del(`${prefix(parentId)}:meta`);
            await client.del(`${prefix(parentId)}:events`);
        }
        await client.srem(KNOWN_SERVERS_KEY, crashed, alive);
        await client.del(buildAliveKey(alive));
        await client.quit();
    });

    it("removes an idle crashed server's queues and nothing else", async () => {
        await sweepOrphanedQueues(client, `own${tag}`);
        const left = async (parentId: string) =>
            (await client.keys(`${prefix(parentId)}:*`)).length;
        expect(await left(crashed)).toBe(0);
        expect(await client.sismember(KNOWN_SERVERS_KEY, crashed)).toBe(0);
        expect(await left(alive)).toBe(2);
        // Never registered: a release without alive keys is never swept.
        expect(await left(older)).toBe(2);
    });

    it("keeps a crashed server's queues while they were recently active", async () => {
        await client.xadd(`${prefix(crashed)}:events`, "*", "event", "added");
        await sweepOrphanedQueues(client, `own${tag}`);
        expect((await client.keys(`${prefix(crashed)}:*`)).length).toBe(2);
    });
});

describe("redisCheck by servers that start together", () => {
    it("completes for every server and leaves no keys", async () => {
        const client = new Redis(REDIS_URL);
        try {
            await Promise.all(
                Array.from({ length: 8 }, () => redisCheck({ url: REDIS_URL })),
            );
            expect(await client.keys("bull:connectiontest-*")).toEqual([]);
        } finally {
            await client.quit();
        }
    }, 10_000);
});
