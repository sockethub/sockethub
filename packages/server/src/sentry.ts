/** Privacy-conscious Sentry observability for the server and platform workers. */

import * as Sentry from "@sentry/node";
import { createLogger, setLogSink } from "@sockethub/logger";
import {
    redactObservabilityLog,
    sanitizeObservabilityNamespace,
    setObservabilityAdapter,
} from "./observability.js";
import { resolveSentryConfig } from "./sentry-config.js";
import { defaultSentryRelease } from "./version.js";

type MetricAttributes = Record<string, string | number | boolean>;

/** How long fatal-error paths wait for queued events to reach Sentry. */
export const SENTRY_FLUSH_TIMEOUT_MS = 2000;

const logger = createLogger("sentry");
const sentryConfig = await resolveSentryConfig();

if (!sentryConfig.dsn) {
    throw new Error("Sentry attempted initialization with no DSN provided");
}

const integrations = [
    // By default Sentry attaches the body of each incoming HTTP request to
    // the transaction it records for it. An HTTP actions body is a client's
    // message: credentials, chat text, a Web Push delivery URL. None of that
    // may leave the server. Nor do traces of incoming requests: they hold the
    // client's address and user agent. Actions are traced by `startAction`.
    Sentry.httpIntegration({
        maxIncomingRequestBodySize: "none",
        disableIncomingRequestSpans: true,
    }),
];
// Sentry records every outbound request's URL as a breadcrumb, and as a span
// when tracing is sampled. For the Web Push platform that URL is a secret:
// knowing a subscription's delivery URL is all it takes to change or cancel
// its schedule. That child makes no other outbound requests.
if (
    process.env.SOCKETHUB_PLATFORM_CHILD === "1" &&
    process.argv[3] === "webpush"
) {
    integrations.push(
        Sentry.nativeNodeFetchIntegration({
            ignoreOutgoingRequests: () => true,
        }),
    );
}
if (sentryConfig.profileSessionSampleRate > 0) {
    const { nodeProfilingIntegration } = await import("@sentry/profiling-node");
    integrations.push(nodeProfilingIntegration());
}

/** The first error code in a chain of causes, such as `ECONNREFUSED`. */
function errorCode(error: unknown): string | undefined {
    for (let depth = 0; depth < 5 && error instanceof Error; depth++) {
        const { code } = error as { code?: unknown };
        if (typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code)) {
            return code;
        }
        error = error.cause;
    }
    return undefined;
}

/**
 * Error messages quote what failed: message bodies, actor IDs, servers, URLs.
 * Report the type, code and stack of an error, but not its message.
 */
function withholdDetails(
    event: Sentry.ErrorEvent,
    hint: Sentry.EventHint,
): Sentry.ErrorEvent {
    const value = errorCode(hint.originalException) ?? "[message withheld]";
    for (const exception of event.exception?.values ?? []) {
        exception.value = value;
    }
    delete event.request;
    // The fields of a system error, such as the address it failed to reach,
    // and of a thrown value that is not an Error.
    delete event.contexts?.node_system_error;
    delete event.extra;
    return event;
}

Sentry.init({
    dsn: sentryConfig.dsn,
    environment: sentryConfig.environment,
    // Fall back to the running package version so releases are tagged
    // correctly without every deployment having to restate its own version.
    release: sentryConfig.release || defaultSentryRelease(),
    enableLogs: sentryConfig.enableLogs,
    enableMetrics: sentryConfig.enableMetrics,
    tracesSampleRate: sentryConfig.tracesSampleRate,
    profileSessionSampleRate: sentryConfig.profileSessionSampleRate,
    profileLifecycle: "trace",
    sendDefaultPii: sentryConfig.sendDefaultPii,
    // Breadcrumbs hold console output and the URLs of outbound requests.
    ...(sentryConfig.sendDefaultPii
        ? {}
        : { beforeSend: withholdDetails, maxBreadcrumbs: 0 }),
    // Sockethub fetches caller-controlled feed and metadata URLs. Never attach
    // project/deployment baggage or trace identifiers to outbound requests.
    tracePropagationTargets: [],
    // Do not continue arbitrary trace headers received by the public server.
    strictTraceContinuation: true,
    integrations: (defaults) => [
        // Records Redis commands with their arguments. Sockethub's hold the
        // job queue: message contents, results and actor IDs.
        ...defaults.filter(({ name }) => name !== "Redis"),
        ...integrations,
    ],
});

if (sentryConfig.enableLogs) {
    const enabledLevels = new Set(sentryConfig.logLevels);
    setLogSink(({ level, message, namespace }) => {
        const normalizedLevel = level as "debug" | "info" | "warn" | "error";
        if (!enabledLevels.has(normalizedLevel)) {
            return;
        }
        Sentry.logger[normalizedLevel](redactObservabilityLog(message), {
            namespace: sanitizeObservabilityNamespace(namespace),
        });
    });
}

Sentry.setTag("service", "sockethub");
Sentry.setTag(
    "process",
    process.env.SOCKETHUB_PLATFORM_CHILD === "1" ? "platform" : "server",
);
logger.info("initialized sentry observability");

export function reportError(err: Error): void {
    logger.warn("reporting error");
    Sentry.captureException(err);
}

/**
 * Drain queued events to Sentry. `captureException` only enqueues; a process
 * that exits without flushing discards everything still in the buffer, which
 * is exactly the case for fatal-error paths that call `process.exit`.
 * Resolves `false` if the timeout elapsed with events still unsent.
 */
export function flush(timeoutMs = SENTRY_FLUSH_TIMEOUT_MS): Promise<boolean> {
    return Sentry.flush(timeoutMs);
}

export function count(
    name: string,
    value = 1,
    attributes: MetricAttributes = {},
): void {
    if (sentryConfig.enableMetrics) {
        Sentry.metrics.count(name, value, { attributes });
    }
}

export function gauge(
    name: string,
    value: number,
    attributes: MetricAttributes = {},
): void {
    if (sentryConfig.enableMetrics) {
        Sentry.metrics.gauge(name, value, { attributes });
    }
}

export function distribution(
    name: string,
    value: number,
    unit: string,
    attributes: MetricAttributes = {},
): void {
    if (sentryConfig.enableMetrics) {
        Sentry.metrics.distribution(name, value, { unit, attributes });
    }
}

export function startAction(
    platform: string,
    action: string,
    additionalAttributes: MetricAttributes = {},
): (error?: boolean) => void {
    const startedAt = performance.now();
    const attributes = { platform, action, ...additionalAttributes };
    count("sockethub.action.started", 1, attributes);
    const span = Sentry.startInactiveSpan({
        name: `${platform}.${action}`,
        op: "sockethub.action",
        attributes,
    });
    return (error = false) => {
        const duration = performance.now() - startedAt;
        span.setStatus({ code: error ? 2 : 1 });
        span.end();
        count(
            error ? "sockethub.action.failed" : "sockethub.action.completed",
            1,
            attributes,
        );
        distribution(
            "sockethub.action.duration",
            duration,
            "millisecond",
            attributes,
        );
    };
}

export async function sendTestEvent(): Promise<boolean> {
    Sentry.captureMessage("Sockethub Sentry verification event", "info");
    return Sentry.flush(5000);
}

setObservabilityAdapter({ count, gauge, distribution, startAction });
