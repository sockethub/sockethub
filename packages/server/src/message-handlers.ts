/**
 * Shared handler pipelines for socket and HTTP request paths.
 *
 * Keeps validation, credentials storage, and queueing logic identical so
 * both transports behave the same.
 */
import type { CredentialsStoreInterface } from "@sockethub/data-layer";
import type {
    ActivityStream,
    InternalActivityStream,
} from "@sockethub/schemas";
import { resolvePlatformId } from "@sockethub/schemas";
import { errorMessage } from "@sockethub/util/error";
import normalizeActivityStreamMiddleware from "./middleware/normalize-activity-stream.js";
import storeCredentials from "./middleware/store-credentials.js";
import validate from "./middleware/validate.js";
import middleware from "./middleware.js";
import { observability } from "./observability.js";
import type PlatformInstance from "./platform-instance.js";
import type ProcessManager from "./process-manager.js";
import { SCHEDULE_ACTION, WEBPUSH_PLATFORM_ID } from "./scheduled-delivery.js";

export type MessageHandler<T> = (
    data: T,
    callback: (data?: T | Error) => void,
) => void;

export interface MessageHandlers {
    credentials: MessageHandler<ActivityStream>;
    message: MessageHandler<InternalActivityStream>;
}

export interface MessageHandlersOptions {
    processManager: ProcessManager;
    sessionId: string;
    sessionSecret: string;
    credentialsStore: CredentialsStoreInterface;
    clientIp?: string;
    // Socket path uses this to preserve existing ProcessManager session behavior.
    platformSessionId?: string;
    onPlatformInstance?: (platformInstance: PlatformInstance) => void;
    /** Bounded telemetry dimension identifying the public request path. */
    transport?: "socket" | "http" | "scheduler";
    /** Called only after platform and action labels pass schema validation. */
    onPlatformAction?: (platform: string, action: string) => void;
    /**
     * Stores a Web Push `schedule`. Absent when scheduled delivery is turned
     * off, in which case the action is refused.
     */
    scheduleDelivery?: (
        msg: ActivityStream,
        clientIp?: string,
    ) => Promise<ActivityStream>;
}

/**
 * Normalize middleware errors into payload-safe error responses.
 * Removes internal-only properties that must never be sent to clients.
 */
export function attachError<T extends ActivityStream>(err: unknown, msg?: T) {
    const message = errorMessage(err).slice(0, 256);
    if (!msg) {
        return new Error(message);
    }
    // Never echo client payloads, including credentials, into error acks.
    const context = msg["@context"];
    return {
        ...(Array.isArray(context) &&
        context.length <= 8 &&
        context.every(
            (entry) => typeof entry === "string" && entry.length <= 256,
        )
            ? { "@context": context }
            : {}),
        ...(typeof msg.type === "string" && msg.type.length <= 64
            ? { type: msg.type }
            : {}),
        error: message,
    } as unknown as T;
}

/**
 * Ends a session's use of a connection when it sends `disconnect`: it stops
 * receiving that connection's messages, whatever becomes of the connection.
 * It stays attached when `followedUp`: it sent another message for the same
 * account behind the `disconnect`, such as a `connect`, and that message
 * has already attached it again.
 *
 * While other sessions still use the connection, the platform is not told
 * and the acknowledgement is returned. Returns undefined when the message
 * has to reach the platform to close the connection: the session is the last
 * one, or `object.allSessions` asks to close it for every session.
 */
export function detachOnDisconnect(
    platformInstance: PlatformInstance,
    sessionId: string,
    msg: InternalActivityStream,
    followedUp = false,
): ActivityStream | undefined {
    if (msg.type !== "disconnect" || !platformInstance.config.persist) {
        return undefined;
    }
    const closes =
        msg.object?.allSessions === true ||
        !platformInstance.hasOtherSessions(sessionId);
    if (!followedUp) {
        platformInstance.deregisterSession(sessionId);
    }
    return closes ? undefined : platformInstance.toExternalPayload(msg);
}

export function createMessageHandlers(
    options: MessageHandlersOptions,
): MessageHandlers {
    const {
        processManager,
        sessionId,
        sessionSecret,
        credentialsStore,
        clientIp,
        platformSessionId,
        onPlatformInstance,
        transport = "socket",
        onPlatformAction,
        scheduleDelivery,
    } = options;

    // Shared handler chain for credentials across socket + HTTP paths.
    const credentials = middleware<ActivityStream>("credentials")
        .use(normalizeActivityStreamMiddleware)
        .use(validate<ActivityStream>("credentials", sessionId))
        .use(storeCredentials(credentialsStore, sessionId))
        .use(
            (
                data: ActivityStream,
                next: (data?: ActivityStream | Error) => void,
            ) => {
                // This runs only after normalization, schema validation, and
                // successful credential storage, so labels are trusted.
                const platform = resolvePlatformId(data) ?? "unknown";
                onPlatformAction?.(platform, "credentials");
                observability.startAction(platform, "credentials", {
                    transport,
                })();
                next(data);
            },
        )
        .use(
            (
                err: Error,
                data: ActivityStream,
                next: (data?: ActivityStream | Error) => void,
            ) => {
                // error handler
                next(attachError(err, data));
            },
        )
        .use(
            (
                data: ActivityStream,
                next: (data?: ActivityStream | Error) => void,
            ) => {
                next(data);
            },
        )
        .done();

    // The newest message this session has sent for each account and that is
    // still looking up its platform instance. That lookup is asynchronous,
    // so this is what tells a `disconnect` that another message was sent
    // behind it.
    let received = 0;
    const newestForAccount = new Map<string, number>();

    // Shared handler chain for message processing across socket + HTTP paths.
    const message = middleware<InternalActivityStream>("message")
        .use(normalizeActivityStreamMiddleware)
        .use(validate<InternalActivityStream>("message", sessionId))
        .use(
            (
                msg: InternalActivityStream,
                next: (data?: InternalActivityStream | Error) => void,
            ) => {
                // The platform thread must find the credentials on their own using the given
                // sessionSecret, which indicates that this specific session (socket
                // connection) has provided credentials.
                msg.sessionSecret = sessionSecret;
                next(msg);
            },
        )
        .use(
            (
                err: Error,
                data: InternalActivityStream,
                next: (data?: InternalActivityStream | Error) => void,
            ) => {
                next(attachError(err, data));
            },
        )
        .use(
            async (
                msg: ActivityStream,
                next: (data?: ActivityStream | Error) => void,
            ) => {
                const platformId = resolvePlatformId(msg);
                if (!platformId) {
                    next(
                        attachError(
                            "unable to resolve platform from @context",
                            msg,
                        ),
                    );
                    return;
                }
                // This middleware runs after AJV validation. Using platform
                // and action as telemetry labels is safe only from here on.
                onPlatformAction?.(platformId, msg.type);
                const finish = observability.startAction(platformId, msg.type, {
                    transport,
                });
                if (
                    platformId === WEBPUSH_PLATFORM_ID &&
                    msg.type === SCHEDULE_ACTION
                ) {
                    // Handled here, not queued: a schedule has to outlive
                    // this server process, and a platform child holds
                    // nothing that does.
                    if (!scheduleDelivery) {
                        finish(true);
                        next(
                            attachError(
                                "scheduled delivery is not enabled on this server",
                                msg,
                            ),
                        );
                        return;
                    }
                    try {
                        const ack = await scheduleDelivery(msg, clientIp);
                        finish(false);
                        next(ack);
                    } catch (err) {
                        finish(true);
                        next(attachError(err, msg));
                    }
                    return;
                }
                const account = `${platformId}:${msg.actor.id}`;
                const arrival = ++received;
                newestForAccount.set(account, arrival);
                let platformInstance: Awaited<
                    ReturnType<ProcessManager["get"]>
                >;
                let followedUp = false;
                try {
                    platformInstance = await processManager.get(
                        platformId,
                        msg.actor.id,
                        platformSessionId,
                        clientIp,
                        // Credentials are registered under this session, which
                        // over HTTP is not the same as platformSessionId.
                        sessionId,
                    );
                } catch (err) {
                    // e.g. limits.maxPlatformInstances reached
                    finish(true);
                    next(attachError(err, msg));
                    return;
                } finally {
                    followedUp = newestForAccount.get(account) !== arrival;
                    if (!followedUp) {
                        newestForAccount.delete(account);
                    }
                }
                if (onPlatformInstance) {
                    onPlatformInstance(platformInstance);
                }
                platformInstance.rememberSessionSecret(
                    sessionId,
                    sessionSecret,
                );
                const detached = detachOnDisconnect(
                    platformInstance,
                    sessionId,
                    msg,
                    followedUp,
                );
                if (detached) {
                    finish(false);
                    next(detached);
                    return;
                }
                // job validated and queued, stores the callback for when the job completes
                try {
                    const job = await platformInstance.queue.add(
                        sessionId,
                        msg,
                    );
                    if (job) {
                        platformInstance.registerCompletedJobHandler(
                            job.title,
                            (result) => {
                                const failed =
                                    result instanceof Error ||
                                    (typeof result === "object" &&
                                        result !== null &&
                                        "error" in result);
                                finish(failed);
                                next(result);
                            },
                        );
                    } else {
                        // failed to add job to queue, reject handler immediately
                        finish(true);
                        next(attachError("failed to add job to queue", msg));
                    }
                } catch (err) {
                    // Queue is closed (platform terminating) - send error to client
                    finish(true);
                    next(attachError(err, msg));
                }
            },
        )
        .done();

    return {
        credentials,
        message,
    };
}
