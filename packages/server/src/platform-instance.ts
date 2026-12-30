import { type ChildProcess, fork } from "node:child_process";
import { join } from "node:path";

import {
    CredentialsStore,
    type JobDataDecrypted,
    JobQueue,
} from "@sockethub/data-layer";
import { createLogger } from "@sockethub/logger";
import type {
    ActivityStream,
    CompletedJobHandler,
    CredentialsObject,
    InternalActivityStream,
    Logger,
    PlatformConfig,
} from "@sockethub/schemas";
import {
    buildCanonicalContext,
    INTERNAL_PLATFORM_CONTEXT_URL,
    validateActivityStreamResponse,
} from "@sockethub/schemas";
import { crypto } from "@sockethub/util/crypto";
import { errorMessage } from "@sockethub/util/error";
import config from "./config.js";
import {
    forgetAnonymousScopes,
    reassignAnonymousScopes,
    reassignPendingScopes,
} from "./connection-scope.js";
import { httpSessionCount } from "./http/session-registry.js";
import { getSocket } from "./listener.js";
import {
    derivePlatformCredentialsSecret,
    migrateRenamedActorCredentials,
    renameActorCredentialsInStore,
} from "./platform-credentials.js";
import { watchHeartbeat } from "./platform-heartbeat.js";
import type {
    MessageFromPlatform,
    MessageToPlatformChild,
} from "./platform-ipc.js";
import { platformProcessEnv } from "./platform-process.js";
import { type SentryConfig, serializeSentryConfig } from "./sentry-config.js";
import { __dirname } from "./util.js";

/** Error for jobs still pending when their worker dies or stops responding. */
function interruptedBy(reason: string): string {
    return `${reason}; pending operation interrupted; message submission may already have succeeded; do not automatically retry sends`;
}

// collection of platform instances, stored by `id`
export const platformInstances = new Map<string, PlatformInstance>();

/**
 * `packageConfig` keys the server acts on itself. The child has no use for
 * them, and `scheduledDelivery.secret` should not leave the parent.
 */
const SERVER_ONLY_CONFIG_KEYS: Record<string, ReadonlyArray<string>> = {
    webpush: ["scheduledDelivery"],
};

/**
 * The part of a platform's `packageConfig` entry (keyed by package name) that
 * its child process is given. Undefined when there is nothing to forward.
 */
export function childPlatformConfig(
    name: string,
    packageConfig: unknown,
): Record<string, unknown> | undefined {
    const entry = (packageConfig as Record<string, unknown> | undefined)?.[
        `@sockethub/platform-${name}`
    ];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        return undefined;
    }
    const forwarded = Object.fromEntries(
        Object.entries(entry).filter(
            ([key]) => !SERVER_ONLY_CONFIG_KEYS[name]?.includes(key),
        ),
    );
    return Object.keys(forwarded).length > 0 ? forwarded : undefined;
}

export interface PlatformInstanceParams {
    identifier: string;
    platform: string;
    parentId?: string;
    parentSecret1?: string;
    actor?: string;
    /**
     * Reuse an existing worker's Redis queue when replacing a dead instance
     * for the same routing identifier (#1166). Omitted for brand-new workers.
     */
    queueId?: string;
    /**
     * Server-derived value mixed into `identifier`. Forwarded to the child so
     * it derives the same identifier when it re-keys on an actor change.
     */
    scope?: string;
}

type EnvFormat = {
    LOG_LEVEL?: string;
    REDIS_URL: string;
    SOCKETHUB_CREDENTIALS_TTL_MS?: string;
    SOCKETHUB_PLATFORM_CHILD?: string;
    SOCKETHUB_PLATFORM_CONFIG?: string;
    SOCKETHUB_PLATFORM_SCOPE?: string;
    SOCKETHUB_PLATFORM_HEARTBEAT_INTERVAL_MS?: string;
    SOCKETHUB_PLATFORM_HEARTBEAT_TIMEOUT_MS?: string;
    SOCKETHUB_QUEUE_INSTANCE_ID?: string;
    SOCKETHUB_RELEASE_VERSION?: string;
    SOCKETHUB_SENTRY_CONFIG?: string;
};

// Handlers for jobs that never complete are pruned after this long. Matches
// the queue's removeOnComplete/removeOnFail age (300s) plus slack.
const JOB_HANDLER_TTL_MS = 6 * 60 * 1000;

// How long a crashing process may take to send its Sentry report. A little
// longer than SENTRY_FLUSH_TIMEOUT_MS in sentry.ts, after which it exits.
const CRASH_REPORT_TIMEOUT_MS = 2500;

const HEARTBEAT_INTERVAL_MS = Number(
    config.get("platformHeartbeat:intervalMs") ?? 5000,
);
const HEARTBEAT_TIMEOUT_MS = Number(
    config.get("platformHeartbeat:timeoutMs") ?? 15000,
);

export default class PlatformInstance {
    id: string;
    /**
     * Immutable Redis queue name for this worker. Distinct from `id`, which
     * moves when the actor is renamed and can be reused by a later connection.
     */
    readonly queueId: string;
    flaggedForTermination = false;
    /** The process reported a fatal error and exits once Sentry has it. */
    crashed = false;
    queue: JobQueue;
    JobQueue: typeof JobQueue;
    getSocket: typeof getSocket;
    readonly global: boolean = false;
    readonly completedJobHandlers: Map<string, CompletedJobHandler> = new Map();
    private readonly completedJobHandlerTimestamps: Map<string, number> =
        new Map();
    config: PlatformConfig;
    contextUrl?: string;
    private initialized = false;
    readonly name: string;
    process: ChildProcess;
    readonly log: Logger;
    readonly parentId: string;
    private readonly parentSecret1?: string;
    readonly sessions: Set<string> = new Set();
    // Keep admission IPs for the worker lifetime, including socketless HTTP owners.
    readonly ownerIps: Set<string> = new Set();
    readonly sessionIps: Map<string, string> = new Map();
    private readonly sessionSecrets: Map<string, string> = new Map();
    private processMessageListener?: (message: MessageFromPlatform) => void;
    private processCloseListener?: (e: unknown) => void;
    private stopHeartbeat?: () => void;
    private heartbeatFailureHandled = false;
    private replaced = false;
    private shutdownResult?: Promise<void>;
    private retirementError?: string;
    /**
     * Actor this instance was opened for. Updated when the platform re-keys
     * (IRC nick change) so a later rename moves the credential scope off the
     * actor the client is using now, not the one from process start.
     */
    private actor?: string;

    get actorId(): string | undefined {
        return this.actor;
    }

    constructor(params: PlatformInstanceParams) {
        this.id = params.identifier;
        this.queueId = params.queueId ?? crypto.randId(16);
        this.name = params.platform;
        this.parentId = params.parentId;
        this.parentSecret1 = params.parentSecret1;
        if (params.actor) {
            this.actor = params.actor;
        } else {
            this.global = true;
        }

        this.log = createLogger(`server:platform-instance:${this.id}`);
        const env: EnvFormat = {
            REDIS_URL: config.get("redis:url") as string,
            SOCKETHUB_PLATFORM_CHILD: "1",
            SOCKETHUB_QUEUE_INSTANCE_ID: this.queueId,
        };
        if (params.scope) {
            env.SOCKETHUB_PLATFORM_SCOPE = params.scope;
        }
        if (process.env.LOG_LEVEL) {
            env.LOG_LEVEL = process.env.LOG_LEVEL;
        }
        // The worker reports the same release as this process does.
        if (process.env.SOCKETHUB_RELEASE_VERSION) {
            env.SOCKETHUB_RELEASE_VERSION =
                process.env.SOCKETHUB_RELEASE_VERSION;
        }
        // Platform TLS connections need the operator's additional trusted CAs too.
        if (process.env.NODE_EXTRA_CA_CERTS) {
            env.NODE_EXTRA_CA_CERTS = process.env.NODE_EXTRA_CA_CERTS;
        }
        // Forward the credential-key TTL so the child's per-job reads refresh
        // the sliding expiry the parent set on save.
        const credentialsTtl = config.get("credentials:ttlMs");
        if (typeof credentialsTtl !== "undefined") {
            env.SOCKETHUB_CREDENTIALS_TTL_MS = String(credentialsTtl);
        }
        const heartbeatInterval = config.get("platformHeartbeat:intervalMs");
        if (typeof heartbeatInterval !== "undefined") {
            env.SOCKETHUB_PLATFORM_HEARTBEAT_INTERVAL_MS =
                String(heartbeatInterval);
        }
        const heartbeatTimeout = config.get("platformHeartbeat:timeoutMs");
        if (typeof heartbeatTimeout !== "undefined") {
            env.SOCKETHUB_PLATFORM_HEARTBEAT_TIMEOUT_MS =
                String(heartbeatTimeout);
        }
        // Forward the parent's resolved Sentry settings. Without this a worker
        // sees no DSN (it is not in the forked environment, and the worker gets
        // no --config either), so its errors are logged and dropped.
        const sentryConfig = this.resolveSentryEnv();
        if (sentryConfig) {
            env.SOCKETHUB_SENTRY_CONFIG = sentryConfig;
        }
        // Forward this platform's `packageConfig` entry (keyed by package name)
        // to the forked child, which merges it onto the platform's defaults.
        const platformConfig = childPlatformConfig(
            this.name,
            config.get("packageConfig"),
        );
        if (platformConfig) {
            env.SOCKETHUB_PLATFORM_CONFIG = JSON.stringify(platformConfig);
        }

        this.createQueue();
        this.initProcess(this.parentId, this.name, this.id, env);
        this.attachProcessListeners();
        this.startHeartbeatMonitor();
        this.createGetSocket();
    }

    createQueue() {
        this.JobQueue = JobQueue;
    }

    // Separate method to help with testing
    resolveSentryEnv(): string | undefined {
        return serializeSentryConfig(config.get("sentry") as SentryConfig);
    }

    initProcess(parentId: string, name: string, id: string, env: EnvFormat) {
        // spin off a process
        this.process = fork(
            join(__dirname, "platform.js"),
            [parentId, name, id],
            { env: { ...env, ...platformProcessEnv(!this.global) } },
        );
    }

    createGetSocket() {
        this.getSocket = getSocket;
    }

    /**
     * Returns whether the platform instance is initialized and ready to handle jobs.
     */
    public isInitialized(): boolean {
        return this.initialized;
    }

    /**
     * Marks this instance as superseded by a replacement that shares its
     * identifier — and therefore its Redis queue name and platformInstances
     * slot. shutdown() on a replaced instance must leave those shared
     * resources alone: pausing/obliterating the queue would destroy the
     * replacement's pending jobs, and deleting the map entry would evict
     * the replacement, causing duplicate child processes (#1166).
     */
    public markReplaced() {
        this.replaced = true;
        this.flaggedForTermination = true;
    }

    /**
     * Destroys all references to this platform instance, internal listeners and controlled processes.
     *
     * Single-flight: every caller shares one teardown run. A crash-close
     * teardown pauses and obliterates the Redis queue asynchronously, so a
     * caller about to create a replacement (ProcessManager.ensureProcess)
     * must be able to await the teardown *already in flight* — a second,
     * independent run would resolve while the first is still obliterating
     * the queue name the replacement is about to reuse.
     */
    public shutdown(pendingJobError?: string): Promise<void> {
        if (pendingJobError && !this.retirementError) {
            this.retirementError = pendingJobError;
            const pending = [...this.completedJobHandlers.values()];
            this.completedJobHandlers.clear();
            this.completedJobHandlerTimestamps.clear();
            for (const handler of pending) this.failRetiredJob(handler);
        }
        if (!this.shutdownResult) {
            this.shutdownResult = this.teardown();
        }
        return this.shutdownResult;
    }

    private async teardown() {
        this.log.debug("platform process shutdown");
        this.flaggedForTermination = true;
        // Any session-derived scope pointing here dies with the connection, so
        // a later session can never inherit a scope whose worker is gone.
        forgetAnonymousScopes(this.id);
        try {
            this.stopHeartbeat?.();
            this.stopHeartbeat = undefined;
            if (this.processMessageListener) {
                this.process.removeListener(
                    "message",
                    this.processMessageListener,
                );
                this.processMessageListener = undefined;
            }
            if (this.processCloseListener) {
                this.process.removeListener("close", this.processCloseListener);
                this.processCloseListener = undefined;
            }
            this.process.removeAllListeners("close");
            this.process.unref();
            if (this.crashed) await this.waitForCrashReport();
            this.process.kill();
        } catch (_e) {
            // needs to happen
        }

        try {
            if (this.replaced) {
                // Leave the queue and the map entry for the caller. It
                // disconnects once the replacement is committed
                // (releaseReplacedQueue), or obliterates and drops the entry
                // if the start is refused (abandonReplacement). Removing the
                // entry here would free the slot while this handoff is still
                // in progress, and disconnecting would leave no way to
                // obliterate the jobs if the replacement never starts.
            } else if (platformInstances.get(this.id) !== this) {
                // A replacement instance shares this queue's Redis name;
                // pausing or obliterating it would destroy the replacement's
                // pending jobs. Close our connections only.
                await this.queue.disconnect();
                this.queue = undefined;
            } else {
                await this.queue.shutdown();
                this.queue = undefined;
            }
        } catch (_e) {
            // this needs to happen
        }

        try {
            // Guard against evicting a replacement instance that has taken
            // over this identifier since our teardown began. A handoff
            // (`replaced`) keeps its own entry until the caller commits or
            // abandons it, so the slot stays occupied through the yield.
            if (!this.replaced && platformInstances.get(this.id) === this) {
                platformInstances.delete(this.id);
            }
        } catch (_e) {
            // this needs to happen
        }
    }

    /**
     * Killing a crashed process at once would lose its Sentry report. Without
     * Sentry it exits right away. It starts no more jobs in the meantime.
     */
    private async waitForCrashReport(): Promise<void> {
        const { process } = this;
        if (process.exitCode !== null || process.signalCode !== null) return;
        await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, CRASH_REPORT_TIMEOUT_MS);
            process.once("exit", () => {
                clearTimeout(timer);
                resolve();
            });
        });
    }

    /**
     * Deliver a result this queue is already reading, before its callbacks
     * move to a replacement. The replacement's event stream starts at the
     * end, and disconnect() drops the listener that would have reported it.
     */
    public settleQueueResults(): Promise<void> {
        return this.queue?.settleResults?.() ?? Promise.resolve();
    }

    /**
     * Drop the Redis connection kept across a committed handoff. The jobs
     * stay; the replacement opens its own connection to the same queue.
     */
    public async releaseReplacedQueue(): Promise<void> {
        // Clear the reference only after disconnect succeeds. A failure leaves
        // the queue in place so abandonReplacement can still obliterate it.
        await this.queue?.disconnect();
        this.queue = undefined;
    }

    /**
     * The handoff will not finish. Answer jobs that were waiting on this
     * worker, delete the queue `shutdown` left in place, and free the slot.
     */
    public async abandonReplacement(): Promise<void> {
        if (!this.retirementError) {
            this.retirementError = interruptedBy(
                "platform worker stopped and could not be restarted",
            );
            const pending = [...this.completedJobHandlers.values()];
            this.completedJobHandlers.clear();
            this.completedJobHandlerTimestamps.clear();
            for (const handler of pending) this.failRetiredJob(handler);
        }
        const queue = this.queue;
        this.queue = undefined;
        try {
            // shutdown() obliterates. disconnect() would leave the jobs with
            // no worker, and a later start of this actor opens a new queue id.
            await queue?.shutdown();
        } catch (_e) {
            // The caller still has to surface why the start was refused.
        }
        if (platformInstances.get(this.id) === this) {
            platformInstances.delete(this.id);
        }
    }

    /**
     * When jobs are completed or failed, we prepare the results and send them to the client socket
     */
    public initQueue(secret: string) {
        this.queue = new this.JobQueue(
            this.parentId,
            this.queueId,
            secret,
            config.get("redis"),
        );

        this.queue.on(
            "completed",
            async (
                job: JobDataDecrypted,
                result: ActivityStream | undefined,
            ) => {
                await this.handleJobResult("completed", job, result);
            },
        );

        this.queue.on(
            "failed",
            async (
                job: JobDataDecrypted,
                result: ActivityStream | undefined,
            ) => {
                await this.handleJobResult("failed", job, result);
            },
        );
    }

    /**
     * Register a handler to be invoked when the job with the given title
     * completes or fails. Entries are pruned after JOB_HANDLER_TTL_MS so
     * jobs that never produce a result (e.g. the platform process dies
     * mid-job) don't leak handlers for the lifetime of the instance.
     */
    public registerCompletedJobHandler(
        title: string,
        handler: CompletedJobHandler,
    ) {
        if (this.retirementError) {
            this.failRetiredJob(handler);
            return;
        }
        this.pruneExpiredJobHandlers();
        this.completedJobHandlers.set(title, handler);
        this.completedJobHandlerTimestamps.set(title, Date.now());
    }

    /**
     * Detach callbacks for jobs this instance will not see complete.
     * Empty once a retirement error has already answered them, so a caller
     * cannot deliver the same job twice.
     */
    public takePendingJobHandlers(): Array<[string, CompletedJobHandler]> {
        if (this.retirementError) return [];
        const pending = [...this.completedJobHandlers.entries()];
        this.completedJobHandlers.clear();
        this.completedJobHandlerTimestamps.clear();
        return pending;
    }

    private failRetiredJob(handler: CompletedJobHandler): void {
        try {
            handler({
                "@context": buildCanonicalContext(
                    this.contextUrl ?? INTERNAL_PLATFORM_CONTEXT_URL,
                ),
                type: "error",
                actor: { id: this.actor ?? this.name, type: "service" },
                error: this.retirementError,
            });
        } catch (error) {
            this.log.error(
                `failed to acknowledge retired job: ${errorMessage(error)}`,
            );
        }
    }

    private takeCompletedJobHandler(
        title: string,
    ): CompletedJobHandler | undefined {
        const handler = this.completedJobHandlers.get(title);
        if (handler) {
            this.completedJobHandlers.delete(title);
            this.completedJobHandlerTimestamps.delete(title);
        }
        return handler;
    }

    /** True while a caller still waits for the result of a job. */
    public hasPendingJobs(): boolean {
        this.pruneExpiredJobHandlers();
        return this.completedJobHandlers.size > 0;
    }

    private pruneExpiredJobHandlers() {
        const cutoff = Date.now() - JOB_HANDLER_TTL_MS;
        for (const [title, registeredAt] of this
            .completedJobHandlerTimestamps) {
            if (registeredAt < cutoff) {
                this.log.debug(
                    `pruning expired completed-job handler ${title}`,
                );
                this.completedJobHandlers.delete(title);
                this.completedJobHandlerTimestamps.delete(title);
            }
        }
    }

    /**
     * Register listener to be called when the process emits a message.
     * @param sessionId ID of socket connection that will receive messages from platform emits
     */
    public registerSession(sessionId: string, clientIp?: string) {
        if (clientIp) {
            this.sessionIps.set(sessionId, clientIp);
        }
        this.sessions.add(sessionId);
    }

    /**
     * Records the per-session secret used to derive that session's credential
     * store. Required so an actor rename can persist the renamed credentials
     * for every session sharing this connection, not only the one that issued
     * the nick change.
     */
    public rememberSessionSecret(sessionId: string, sessionSecret: string) {
        if (!sessionId || !sessionSecret) {
            return;
        }
        this.sessionSecrets.set(sessionId, sessionSecret);
    }

    /**
     * Stop delivering this instance's messages to a session. Used when the
     * session loses (or never had) the right to be attached; the janitor
     * separately drops sessions whose sockets have gone away.
     */
    public deregisterSession(sessionId: string) {
        if (!this.sessions.delete(sessionId)) {
            return;
        }
        this.sessionIps.delete(sessionId);
        this.sessionSecrets.delete(sessionId);
        this.log.debug(`deregistered session ${sessionId}`);
    }

    /**
     * Whether a session other than `sessionId` is still using this connection.
     * A socket the janitor has yet to drop does not count. HTTP requests have
     * no socket: they are counted while the request is in flight, and the
     * disconnecting HTTP session itself is excluded.
     */
    public hasOtherSessions(sessionId: string): boolean {
        for (const sid of this.sessions) {
            if (sid !== sessionId && this.getSocket(sid)) {
                return true;
            }
        }
        const httpCount = httpSessionCount(this.id);
        if (sessionId.startsWith("http:")) {
            return httpCount > 1;
        }
        return httpCount > 0;
    }

    /**
     * Sends a message to client (user), can be registered with an event emitted from the platform
     * process.
     * @param sessionId ID of the socket connection to send the message to
     * @param msg ActivityStream object to send to client
     */
    public sendToClient(sessionId: string, msg: InternalActivityStream) {
        const socket = this.getSocket(sessionId);
        if (!socket) {
            // Socket not connected (e.g. mid page-refresh, within the janitor
            // grace window). Nothing to deliver to right now; skip quietly. The
            // session/reconnect lifecycle is the janitor's job.
            this.log.debug(
                `skipping delivery to ${sessionId}: socket not connected`,
            );
            return;
        }
        this.toExternalPayload(msg);
        if (msg.type === "error" && typeof msg.actor === "undefined") {
            // ensure an actor is present if not otherwise defined; global
            // platforms have no `this.actor`, so fall back to the platform name
            // (an id-bearing, valid actor).
            msg.actor = { id: this.actor ?? this.name, type: "service" };
        }
        // Validate successful protocol responses against the platform's
        // `responses` schema and drop malformed messages (#1120). Error and
        // failure notifications are exempt: a `type: "error"` envelope, or any
        // message carrying an `error` field (e.g. a failed job echoes the
        // original request plus `error`), is a generic cross-cutting shape, not
        // a protocol response. Platforms without a `responses` schema are a
        // no-op (validateActivityStreamResponse returns "").
        if (msg.type !== "error" && typeof msg.error === "undefined") {
            const responseError = validateActivityStreamResponse(
                msg as ActivityStream,
            );
            if (responseError) {
                this.log.error(
                    `dropping malformed outbound message [${this.name}] to ${sessionId}: ${responseError}`,
                );
                return;
            }
        }
        socket.emit("message", msg as ActivityStream);
    }

    // send message to every connected socket associated with this platform instance.
    private broadcastToSharedPeers(sessionId: string, msg: ActivityStream) {
        for (const sid of this.sessions.values()) {
            if (sid !== sessionId) {
                this.log.debug(`broadcasting message to ${sid}`);
                this.sendToClient(sid, msg);
            }
        }
    }

    /**
     * Strip internal-only transport metadata and stamp the canonical `@context`
     * before returning payloads to clients. Platforms may emit payloads without
     * a `@context`; the instance always knows which platform it represents.
     *
     * Any legacy `context` field is removed so outbound payloads carry only
     * `@context` as the routing signal, regardless of what an internal platform
     * emits.
     */
    public toExternalPayload(payload: ActivityStream): ActivityStream {
        const external = payload as InternalActivityStream & {
            context?: unknown;
        };
        delete external.sessionSecret;
        delete external.context;
        const contextUrl = this.contextUrl ?? INTERNAL_PLATFORM_CONTEXT_URL;
        payload["@context"] = buildCanonicalContext(contextUrl);
        return payload;
    }

    // handle job results coming in on the queue from platform instances
    private async handleJobResult(
        state: string,
        job: JobDataDecrypted,
        result: ActivityStream | undefined,
    ) {
        if (this.retirementError) return;
        let payload = result; // some platforms return new AS objects as result
        if (state === "failed") {
            payload = job.msg; // failures always use original AS job object
            payload.error = result
                ? result.toString()
                : "job failed for unknown reason";
        }
        this.log.debug(
            `${job.title} ${state}${payload?.error ? `: ${payload.error}` : ""}`,
        );

        if (!payload || typeof payload === "string") {
            payload = job.msg;
        }

        payload = this.toExternalPayload(payload);

        // send result to client
        const callback = this.takeCompletedJobHandler(job.title);
        if (callback) {
            callback(payload);
        } else {
            this.sendToClient(job.sessionId, payload);
        }

        if (payload) {
            // let all related peers know of result as an independent message
            // (not as part of a job completion, or failure)
            this.broadcastToSharedPeers(job.sessionId, payload);
        }

        // persistent. A replaced worker's late result must not pause or
        // resume the queue its replacement now shares.
        if (
            !this.replaced &&
            this.config.persist &&
            this.config.requireCredentials?.includes(job.msg.type)
        ) {
            if (state === "failed") {
                // Only terminate if platform is not yet initialized
                // If already initialized, credential failures are non-fatal (wrong session credentials)
                if (!this.initialized) {
                    this.log.warn(
                        `critical job type ${job.msg.type} failed during initialization, flagging for termination`,
                    );
                    await this.queue.pause();
                    this.initialized = false;
                    this.flaggedForTermination = true;
                } else {
                    this.log.debug(
                        `credential job ${job.msg.type} failed on initialized platform, not flagged for termination`,
                    );
                    // Platform stays alive - error sent to client via sendToClient above
                }
            } else {
                this.log.info("persistent platform initialized");
                this.initialized = true;
                this.flaggedForTermination = false;
                await this.queue.resume();
            }
        }
    }

    /**
     * Sends a fatal error message to every connected session, then clears
     * all references to this class. Previously only the session whose
     * listener happened to run first received the error; every other
     * session sharing the instance lost the platform silently.
     */
    private async broadcastFatalError(message: string) {
        const errorObject: ActivityStream = {
            "@context": buildCanonicalContext(
                this.contextUrl ?? INTERNAL_PLATFORM_CONTEXT_URL,
            ),
            type: "error",
            // Global platforms have no `this.actor`; fall back to the platform
            // name so the error always carries a valid (id-bearing) actor.
            actor: { id: this.actor ?? this.name, type: "service" },
            error: message,
        };

        for (const sessionId of this.sessions.values()) {
            try {
                this.sendToClient(sessionId, errorObject);
            } catch (err) {
                this.log.error(
                    `Failed to send error to client: ${errorMessage(err)}`,
                );
            }
        }

        this.sessions.clear();
        // Jobs the process was running die with it. Answer their callers now
        // instead of leaving acks and HTTP requests to hang.
        await this.shutdown(interruptedBy(message));
    }

    /**
     * Persists renamed credentials for every attached session except the one
     * that already stored them in the platform child before reporting the
     * actor change. `dryRun` performs the same collision checks without
     * writing, so a nick change can be refused before the server applies it.
     */
    private async migratePeerActorCredentials(
        credentials: CredentialsObject,
        previousActorId: string,
        originatingSessionId?: string,
        options?: { dryRun?: boolean },
    ): Promise<void> {
        if (!this.parentSecret1) {
            return;
        }
        const redisConfig = config.get("redis");
        const ttlMs = config.get("credentials:ttlMs") as number | undefined;
        const writers = [];
        for (const sessionId of this.sessions) {
            if (sessionId === originatingSessionId) {
                continue;
            }
            const sessionSecret = this.sessionSecrets.get(sessionId);
            if (!sessionSecret) {
                continue;
            }
            const store = new CredentialsStore(
                this.parentId,
                sessionId,
                derivePlatformCredentialsSecret(
                    this.parentSecret1,
                    sessionSecret,
                ),
                redisConfig,
                { ttlMs },
            );
            writers.push({
                sessionId,
                renameActorCredentials: (
                    fromActorId: string,
                    renamed: CredentialsObject,
                ) =>
                    renameActorCredentialsInStore(
                        store,
                        this.name,
                        fromActorId,
                        renamed,
                        options,
                    ),
            });
        }
        await migrateRenamedActorCredentials(
            this.name,
            previousActorId,
            credentials,
            writers,
        );
    }

    /**
     * Updates the instance with a new identifier, updating the platformInstances mapping as well.
     *
     * The Redis queue stays on the identifier this process was forked with.
     * `this.queue` captured that name in `initQueue()`, and the child worker
     * keeps consuming it. Rebinding either side here would leave jobs on a
     * queue nobody reads.
     *
     * @param identifier
     */
    private updateIdentifier(identifier: string, actorId?: string) {
        if (typeof identifier !== "string" || identifier.length === 0) {
            this.log.error(
                `ignoring actor change with an invalid identifier platform=${this.name}`,
            );
            return;
        }
        const previousId = this.id;
        const previousActor = this.actor;
        platformInstances.delete(this.id);
        this.id = identifier;
        platformInstances.set(this.id, this);
        // Any session-derived scope was recorded against the old identifier
        // and the old actor; move it so a refresh still finds this connection,
        // and so teardown can still clear it.
        reassignAnonymousScopes(previousId, this.id, this.name, actorId);
        if (
            previousActor &&
            typeof actorId === "string" &&
            actorId.length > 0 &&
            actorId !== previousActor
        ) {
            reassignPendingScopes(
                this.sessions,
                this.name,
                previousActor,
                actorId,
            );
            this.actor = actorId;
        }
    }

    /**
     * Attach one message and one close listener to the child process,
     * serving every session registered with this instance. Sessions no
     * longer add their own listener pair, so listener count stays constant
     * regardless of how many sockets share the instance. Previously each
     * session registered two listeners: O(sessions) callback invocations
     * per platform emit, plus MaxListenersExceeded warnings past ten
     * sessions on shared (e.g. global) platforms.
     */
    private sendUpdateActorAck() {
        this.sendToChild(["updateActorAck"]);
    }

    private sendUpdateActorFailed(message: string) {
        this.sendToChild(["updateActorFailed", message]);
    }

    private sendToChild(message: MessageToPlatformChild) {
        if (!this.process?.send) {
            this.log.error(
                `unable to send ${message[0]} to platform child: no IPC channel`,
            );
            return;
        }
        this.process.send(message);
    }

    private attachProcessListeners() {
        if (!this.process?.on) {
            return;
        }
        this.processMessageListener = (message: MessageFromPlatform) => {
            this.handleProcessMessage(message).catch((err) => {
                this.log.error(`message handler failed: ${errorMessage(err)}`);
            });
        };
        this.processCloseListener = (e: unknown) => {
            this.handleProcessClose(e).catch((err) => {
                this.log.error(`close handler failed: ${errorMessage(err)}`);
            });
        };
        this.process.on("message", this.processMessageListener);
        this.process.on("close", this.processCloseListener);
    }

    private async handleProcessClose(e: unknown) {
        this.log.error(`close event triggered ${this.id}: ${e}`);
        // `close` fires after the child has already exited and its IPC channel
        // torn down, so `this.process.connected` is always false by this point —
        // it can't distinguish an unexpected crash from an intentional shutdown.
        // `flaggedForTermination` is set *before* we tear anything down in every
        // intentional path (shutdown(), credential-init failure, heartbeat
        // timeout), so it alone tells us whether this close was expected.
        if (!this.flaggedForTermination) {
            await this.broadcastFatalError(
                `Error: session thread closed unexpectedly: ${e}`,
            );
        } else {
            this.log.debug(
                "process already flagged for termination, skipping error report",
            );
        }
        await this.shutdown();
    }

    private async handleProcessMessage([
        first,
        second,
        third,
        fourth,
        fifth,
        sixth,
    ]: MessageFromPlatform) {
        if (first === "updateActor") {
            // Internal control message: platform process is reporting a new actor id.
            // We need to update the key to the store in order to find it in the future.
            if (typeof third !== "string" || third.length === 0) {
                const message = `actor change rejected: invalid identifier platform=${this.name}`;
                this.log.error(message);
                this.sendUpdateActorFailed(message);
                return;
            }
            // With the dry-run flag the child is asking whether a rename
            // would collide with another session's stored account, before
            // NICK is sent. Nothing is written or re-keyed.
            const dryRun = sixth === true;
            try {
                const credentials = fourth;
                const originatingSessionId =
                    typeof fifth === "string" && fifth.length > 0
                        ? fifth
                        : undefined;
                const previousActor = this.actor;
                if (credentials) {
                    if (
                        typeof previousActor !== "string" ||
                        previousActor.length === 0
                    ) {
                        throw new Error(
                            `cannot migrate peer credentials for ${this.name} without a previous actor`,
                        );
                    }
                    await this.migratePeerActorCredentials(
                        credentials,
                        previousActor,
                        originatingSessionId,
                        { dryRun },
                    );
                }
                if (dryRun) {
                    this.sendUpdateActorAck();
                    return;
                }
                this.updateIdentifier(
                    third,
                    typeof second === "string" ? second : undefined,
                );
                this.sendUpdateActorAck();
            } catch (err) {
                this.sendUpdateActorFailed(errorMessage(err));
                throw err;
            }
        } else if (first === "sessionUnauthorized") {
            if (
                typeof third !== "string" ||
                third.length === 0 ||
                (typeof second !== "undefined" && second !== null)
            ) {
                const sessionContext =
                    typeof third === "string"
                        ? ` sessionId=${JSON.stringify(third)}`
                        : "";
                this.log.error(
                    `ignoring malformed platform IPC control message platform=${this.name} action=sessionUnauthorized${sessionContext}`,
                );
                return;
            }
            // The child could not validate this session's credentials against
            // the running connection. Drop it so the fan-out in this method
            // (and broadcastToSharedPeers) stops delivering the connection's
            // traffic to it. A session that later presents valid credentials
            // re-registers through ProcessManager on its next message.
            this.deregisterSession(third);
        } else if (first === "error") {
            // Error messages travel over IPC as plain objects; normalize to a string.
            let normalizedError: string;
            if (typeof second === "string") {
                normalizedError = second;
            } else if (
                second &&
                typeof second === "object" &&
                "message" in (second as Record<string, unknown>)
            ) {
                normalizedError = String(
                    (second as Record<string, unknown>).message,
                );
            } else {
                try {
                    normalizedError = JSON.stringify(second);
                } catch {
                    normalizedError = String(second);
                }
            }
            this.crashed = true;
            await this.broadcastFatalError(normalizedError);
        } else if (first === "heartbeat") {
            // Internal heartbeat signals are handled by the monitor listener only.
            return;
        } else {
            // treat like a message to clients: deliver to every session
            // registered with this platform instance
            for (const sessionId of this.sessions.values()) {
                this.sendToClient(sessionId, second as InternalActivityStream);
            }
        }
    }

    private startHeartbeatMonitor() {
        this.stopHeartbeat = watchHeartbeat(this.process, {
            intervalMs: HEARTBEAT_INTERVAL_MS,
            timeoutMs: HEARTBEAT_TIMEOUT_MS,
            onTimeout: (elapsed) => {
                // Avoid double-handling once shutdown starts or a timeout was already handled.
                if (
                    this.flaggedForTermination ||
                    this.heartbeatFailureHandled
                ) {
                    return;
                }
                this.heartbeatFailureHandled = true;
                this.log.error(
                    `heartbeat timeout for ${this.id} after ${elapsed}ms`,
                );
                // The child is unresponsive; mark for termination and trigger shutdown.
                this.flaggedForTermination = true;
                void this.shutdown(
                    interruptedBy(`heartbeat timeout after ${elapsed}ms`),
                );
            },
        });
    }
}
