import { randomBytes, randomUUID } from "node:crypto";
import {
    createLogger,
    getLoggerNamespace,
    type Logger,
} from "@sockethub/logger";
import { type ActivityStream, resolvePlatformId } from "@sockethub/schemas";
import { type Job, Queue, QueueEvents, Worker } from "bullmq";

import { JobBase } from "./job-base.js";
import { buildQueueId } from "./queue-id.js";
import type { JobDataEncrypted, JobDecrypted, RedisConfig } from "./types.js";

export async function verifyJobQueue(config: RedisConfig): Promise<void> {
    const log = createLogger("data-layer:verify-job-queue");
    // Unique, because servers that start together on one Redis would otherwise
    // take each other's test job, and one of them would wait forever.
    const name = `connectiontest-${randomUUID()}`;

    return new Promise((resolve, reject) => {
        const worker = new Worker(
            name,
            async (job) => {
                if (job.name !== "foo" || job.data?.foo !== "bar") {
                    reject(
                        "Worker received invalid job data during JobQueue connection test",
                    );
                }
                job.data.test = "touched by worker";
            },
            {
                connection: config,
            },
        );
        worker.on("completed", async (job: Job) => {
            if (job.name !== "foo" || job.data?.test !== "touched by worker") {
                reject(
                    "Worker job completed unsuccessfully during JobQueue connection test",
                );
            }
            log.info("job queue connection verified");
            await worker.close();
            // Leave no keys behind under a name that is never used again.
            await queue.obliterate({ force: true });
            await queue.close();
            resolve();
        });
        worker.on("error", (err) => {
            log.warn(
                `connection verification worker error received ${err.toString()}`,
            );
            reject(err);
        });
        const queue = new Queue(name, {
            connection: config,
        });
        queue.on("error", (err) => {
            log.warn(
                `connection verification queue error received ${err.toString()}`,
            );
            reject(err);
        });
        queue.add(
            "foo",
            { foo: "bar" },
            { removeOnComplete: true, removeOnFail: true },
        );
    });
}

/**
 * Redis-backed job queue for managing ActivityStreams message processing.
 *
 * Creates isolated queues per platform instance and session, providing reliable
 * message delivery and processing coordination between Sockethub server and
 * platform workers.
 *
 * @example
 * ```typescript
 * const queue = new JobQueue('irc-platform', 'session123', secret, redisConfig);
 * await queue.add('socket-id', activityStreamMessage);
 * ```
 */
export class JobQueue extends JobBase {
    private readonly connectionName: string;
    protected readonly queueId: string;
    protected queue: Queue;
    protected events: QueueEvents;
    private readonly log: Logger;
    private counter = 0;
    /**
     * Distinguishes this queue object's job titles from those of an earlier
     * instance on the same Redis queue. A replacement for a crashed worker
     * reuses the queue and restarts the counter, and a leftover job of the
     * dead worker must not take the callback of a new job with its title.
     */
    private readonly generation = randomBytes(4).toString("hex");
    private initialized = false;
    /**
     * Completions already being read. A replacement has to let these finish
     * before it drops the listeners they emit on: its own event stream starts
     * at the end and will not see a result this handler then deletes.
     */
    private readonly settlingResults = new Set<Promise<void>>();

    /**
     * Creates a new JobQueue instance.
     *
     * @param parentId - Sockethub instance identifier for queue isolation
     * @param instanceId - Unique identifier for the platform instance
     * @param secret - 32-character encryption secret for message security
     * @param redisConfig - Redis connection configuration
     */
    constructor(
        parentId: string,
        instanceId: string,
        secret: string,
        redisConfig: RedisConfig,
    ) {
        super(secret);
        // Create logger with full namespace (context will be prepended automatically)
        this.log = createLogger(`data-layer:queue:${parentId}:${instanceId}`);

        this.queueId = buildQueueId(parentId, instanceId);
        // Use logger's full namespace (includes context) for Redis connection name
        this.connectionName = getLoggerNamespace(this.log);
        redisConfig.connectionName = this.connectionName;
        this.init(redisConfig);
    }

    protected init(redisConfig: RedisConfig) {
        if (this.initialized) {
            throw new Error(`JobQueue already initialized for ${this.queueId}`);
        }
        this.initialized = true;

        // BullMQ v5+ prohibits colons in queue names; derive the queue name
        // from the canonical queue id by replacing ':' with '-'.
        const queueName = this.queueId.replace(/:/g, "-");
        // Let BullMQ create its own connections (it duplicates them internally anyway)
        this.queue = new Queue(queueName, {
            connection: redisConfig,
        });
        this.events = new QueueEvents(queueName, {
            connection: redisConfig,
        });

        // Handle Redis contention errors (e.g., BUSY from Lua scripts)
        this.queue.on("error", (err) => {
            this.log.warn(`queue error: ${err.message}`);
        });

        this.events.on("error", (err) => {
            this.log.warn(`events error: ${err.message}`);
        });

        this.bindResultEvents();
        this.log.info("initialized");
    }

    /** Read completions and failures onto this queue's own listeners. */
    private bindResultEvents(): void {
        this.events.on("completed", (payload, eventId) => {
            this.trackResult(
                this.onCompleted(payload.jobId, payload.returnvalue, eventId),
            );
        });

        this.events.on("failed", (payload) => {
            this.trackResult(
                this.onFailed(payload.jobId, payload.failedReason),
            );
        });
    }

    /**
     * Adds an ActivityStreams message to the job queue for processing.
     *
     * @param socketId - Socket.IO connection identifier for response routing
     * @param msg - ActivityStreams message to be processed by platform worker
     * @returns Promise resolving to encrypted job data
     * @throws Error if queue is closed or Redis connection fails
     */
    async add(
        socketId: string,
        msg: ActivityStream,
    ): Promise<JobDataEncrypted> {
        const job = this.createJob(socketId, msg);
        if (await this.queue.isPaused()) {
            // this.queue.emit("error", new Error("queue closed"));
            this.log.debug(
                `failed to add ${job.title} ${msg.type} to queue: queue closed`,
            );
            throw new Error("queue closed");
        }
        await this.queue.add(job.title, job, {
            // Auto-remove jobs after 5 minutes to prevent Redis memory buildup.
            // Jobs only need to exist long enough for event handlers to look them up
            // by jobId and send results to clients (typically < 1 second).
            removeOnComplete: { age: 300 }, // 5 minutes in seconds
            removeOnFail: { age: 300 },
        });
        this.log.debug(`added ${job.title} ${msg.type} to queue`);
        return job;
    }

    /**
     * Pauses job processing. New jobs can still be added but won't be processed.
     */
    async pause() {
        await this.queue.pause();
        this.log.debug("paused");
    }

    /**
     * Resumes job processing after being paused.
     */
    async resume() {
        await this.queue.resume();
        this.log.debug("resumed");
    }

    /**
     * Gracefully shuts down the queue, cleaning up all resources and connections.
     */
    async shutdown() {
        this.removeAllListeners();
        this.queue.removeAllListeners();
        if (!(await this.queue.isPaused())) {
            await this.queue.pause();
        }
        await this.queue.obliterate({ force: true });
        await this.queue.close();
        await this.events.close();
    }

    /**
     * Stop reading new results and wait for one already in flight to be
     * emitted. Call this before moving completion callbacks off this queue:
     * {@link disconnect} drops the listeners the handler emits on, and a
     * replacement stream starts at the end, so it never sees the result this
     * handler then deletes.
     */
    async settleResults(): Promise<void> {
        this.events.removeAllListeners("completed");
        this.events.removeAllListeners("failed");
        while (this.settlingResults.size > 0) {
            await Promise.allSettled([...this.settlingResults]);
        }
    }

    /**
     * Closes this queue's connections without pausing or obliterating the
     * underlying Redis queue. The queue name is derived from the platform
     * instance identifier, so a replacement instance for the same identifier
     * shares it; use this instead of shutdown() when a replacement exists
     * and must keep accepting and processing jobs.
     */
    async disconnect() {
        // Emit a result already being read before its listeners go away.
        // The handler deletes that result, and a replacement stream starts
        // at the end, so nobody else will see it.
        await this.settleResults();
        this.removeAllListeners();
        this.queue.removeAllListeners();
        await this.queue.close();
        await this.events.close();
    }

    private trackResult(work: Promise<void>): void {
        const tracked = work.finally(() => {
            this.settlingResults.delete(tracked);
        });
        this.settlingResults.add(tracked);
    }

    private async onCompleted(
        jobId: string,
        returnvalue: string,
        eventId: string,
    ): Promise<void> {
        const job = await this.getJob(jobId);
        if (!job) {
            this.log.debug(`completed job ${jobId} (already removed)`);
            return;
        }
        this.log.debug(`completed ${job.data.title} ${job.data.msg.type}`);
        this.emit("completed", job.data, this.decryptResult(returnvalue));
        // Cleanup is not waited on by settleResults(): the result is
        // already delivered, and a slow Redis call must not hold up a
        // replacement.
        void this.removeResult(job, jobId, eventId);
    }

    private async removeResult(
        job: JobDecrypted,
        jobId: string,
        eventId: string,
    ): Promise<void> {
        // The result is handed off. Both the job and this event hold a
        // copy of it, which would otherwise stay in Redis for
        // `removeOnComplete`'s five minutes and until 10,000 later events
        // trim the stream.
        await job.remove().catch((err: unknown) => {
            this.log.debug(`could not remove completed job ${jobId}: ${err}`);
        });
        await this.queue.client
            .then((client) => client.xdel(this.queue.keys.events, eventId))
            .catch((err: unknown) => {
                this.log.debug(
                    `could not delete completed event for job ${jobId}: ${err}`,
                );
            });
    }

    private async onFailed(jobId: string, storedReason: string): Promise<void> {
        const failedReason = this.decryptFailure(storedReason);
        const job = await this.getJob(jobId);
        if (!job) {
            this.log.debug(
                `failed job ${jobId} (already removed): ${failedReason}`,
            );
            return;
        }
        this.log.warn(
            `failed ${job.data.title} ${job.data.msg.type}: ${failedReason}`,
        );
        this.emit("failed", job.data, failedReason);
    }

    private async getJob(jobId: string): Promise<JobDecrypted> {
        const job = await this.queue.getJob(jobId);
        if (job) {
            job.data = this.decryptJobData(job);
            try {
                delete job.data.msg.sessionSecret;
            } catch (_e) {
                // this property should never be exposed externally
            }
        }
        return job;
    }

    private createJob(socketId: string, msg: ActivityStream): JobDataEncrypted {
        const platformId = resolvePlatformId(msg) || "unknown";
        // The title keys the per-instance completed-job handler registry, so
        // it must be unique per job. Client-supplied msg.id values are not
        // guaranteed unique (or honest); two in-flight jobs sharing a title
        // silently overwrite each other's completion handlers, dropping or
        // misrouting responses. Always use the internal counter.
        const title = `${platformId}-${this.generation}-${this.counter++}`;
        return {
            title: title,
            sessionId: socketId,
            msg: this.encryptActivityStream(msg),
        };
    }
}
