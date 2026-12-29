import {
    createLogger,
    getLoggerNamespace,
    type Logger,
} from "@sockethub/logger";
import { type Job, Worker } from "bullmq";

import { JobBase } from "./job-base.js";
import { buildQueueId } from "./queue-id.js";
import type { JobEncrypted, JobHandler, RedisConfig } from "./types.js";

/**
 * Starts jobs in queue order when it runs several at once.
 *
 * BullMQ fetches a job in two places: in its main loop, and together with
 * completing another job. At a concurrency above 1 those two race, so two
 * jobs can start in the wrong order. This leaves only the main loop, which
 * fetches one job at a time. It costs one more Redis call per job.
 */
class InOrderWorker extends Worker {
    override processJob(job: Job, token: string) {
        return super.processJob(job, token, () => false);
    }
}

/**
 * Worker for processing jobs from a Redis queue within platform child processes.
 *
 * Connects to the same queue as its corresponding JobQueue instance and processes
 * jobs using a platform-specific handler function. Provides automatic decryption
 * of job data, encryption of results and failure reasons, and error handling.
 *
 * @example
 * ```typescript
 * const worker = new JobWorker('irc-platform', 'session123', secret, redisConfig);
 * worker.onJob(async (job) => {
 *   // Process the decrypted ActivityStreams message
 *   return await processMessage(job.msg);
 * });
 * ```
 */
export interface JobWorkerOptions {
    /**
     * Number of jobs this worker will process in parallel. Defaults to 1
     * (serial processing). Only safe to raise when the handler copes with
     * overlapping jobs, such as the independent ones of feeds or metadata.
     */
    concurrency?: number;
    /** Call the handler in queue order at any `concurrency`. */
    inOrder?: boolean;
    maxStalledCount?: number;
}

export class JobWorker extends JobBase {
    private readonly connectionName: string;
    protected worker: Worker;
    protected handler: JobHandler;
    private readonly log: Logger;
    private readonly redisConfig: RedisConfig;
    protected readonly queueId: string;
    private readonly concurrency: number;
    private readonly inOrder: boolean;
    private readonly maxStalledCount: number;
    private initialized = false;

    /**
     * Creates a new JobWorker instance.
     *
     * @param parentId - Must match the parentId of the corresponding JobQueue
     * @param instanceId - Must match the instanceId of the corresponding JobQueue
     * @param secret - 32-character encryption secret, must match JobQueue secret
     * @param redisConfig - Redis connection configuration
     */
    constructor(
        parentId: string,
        instanceId: string,
        secret: string,
        redisConfig: RedisConfig,
        options: JobWorkerOptions = {},
    ) {
        super(secret);
        const concurrency = Math.floor(options.concurrency ?? 1);
        if (!Number.isFinite(concurrency) || concurrency < 1) {
            throw new Error(
                `JobWorker concurrency must be a positive integer, got ${options.concurrency}`,
            );
        }
        this.concurrency = concurrency;
        // One job at a time is always in order.
        this.inOrder = options.inOrder === true && concurrency > 1;
        this.maxStalledCount = options.maxStalledCount ?? 3;
        // Create logger with full namespace (context will be prepended automatically)
        this.log = createLogger(`data-layer:worker:${parentId}:${instanceId}`);

        // Use logger's full namespace (includes context) for Redis connection name
        this.connectionName = getLoggerNamespace(this.log);
        redisConfig.connectionName = this.connectionName;

        // Queue ID must match JobQueue's namespace (context-free) for cross-process connection
        this.queueId = buildQueueId(parentId, instanceId);
        this.redisConfig = redisConfig;
    }

    protected init() {
        if (this.initialized) {
            throw new Error(
                `JobWorker already initialized for ${this.queueId}`,
            );
        }
        this.initialized = true;
        // BullMQ v5+ prohibits colons in queue names; derive the queue name
        // from the canonical queue id by replacing ':' with '-'.
        const queueName = this.queueId.replace(/:/g, "-");
        // Let BullMQ create its own connection (it duplicates them internally anyway)
        const WorkerClass = this.inOrder ? InOrderWorker : Worker;
        this.worker = new WorkerClass(queueName, this.jobHandler.bind(this), {
            connection: this.redisConfig,
            // Number of jobs processed in parallel; > 1 for stateless platforms
            // shared by every session (feeds, metadata), so one slow network
            // fetch doesn't stall the queue for all other clients.
            concurrency: this.concurrency,
            // Prevent infinite retry loops when platform child process crashes mid-job.
            // If worker disappears (crash/disconnect), job becomes "stalled" and retries
            // up to maxStalledCount times (with default 30s interval) before failing permanently.
            maxStalledCount: this.maxStalledCount,
        });

        // Handle Redis contention errors (e.g., BUSY from Lua scripts)
        this.worker.on("error", (err) => {
            this.log.warn(`worker error: ${err.message}`);
        });

        this.log.info("initialized");
    }

    /**
     * Registers a job handler function and starts processing jobs from the queue.
     *
     * @param handler - Function that processes decrypted job data and returns results
     */
    onJob(handler: JobHandler): void {
        this.handler = handler;
        this.init();
    }

    /**
     * Gracefully shuts down the worker, stopping job processing and cleaning up connections.
     */
    async shutdown() {
        await this.worker.pause();
        this.removeAllListeners();
        this.worker.removeAllListeners();
        await this.worker.close();
    }

    /**
     * BullMQ stores whatever this returns or throws in Redis, so both leave
     * here encrypted. {@link JobQueue} decrypts them.
     */
    protected async jobHandler(encryptedJob: JobEncrypted): Promise<string> {
        try {
            const job = this.decryptJobData(encryptedJob);
            this.log.debug(`handling ${job.title} ${job.msg.type}`);
            return this.encryptResult(await this.handler(job));
        } catch (err) {
            // A new error, because BullMQ also stores the stack, and the
            // original's repeats the message.
            throw new Error(
                this.encryptFailure(
                    err instanceof Error ? err.message : String(err),
                ),
            );
        }
    }
}
