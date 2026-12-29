import packageJson from "../../package.json" with { type: "json" };
import { versionedSchemaId } from "../schema-id.js";

export const SockethubConfigSchema = {
    $id: "https://sockethub.org/schemas/v/sockethub-config.json",
    description: "Sockethub Config Schema",
    type: "object",
    required: ["platforms"],
    additionalProperties: false,
    properties: {
        $schema: {
            type: "string",
        },
        examples: {
            type: "boolean",
            default: true,
            description:
                "Enable the examples pages served at [host]:[port]/examples",
        },
        // Operator-supplied details shown on the server info page served at
        // the root URL. Every field is optional; empty values are omitted.
        about: {
            type: "object",
            additionalProperties: false,
            description:
                "Details about this deployment shown on the root info page",
            properties: {
                name: {
                    type: "string",
                    default: "",
                    description: "Display name of this Sockethub instance",
                },
                description: {
                    type: "string",
                    default: "",
                    description:
                        "Short description of who this instance is for",
                },
                contact: {
                    type: "string",
                    default: "",
                    description: "Operator contact (email address or URL)",
                },
                links: {
                    type: "array",
                    default: [],
                    description:
                        "Extra links (privacy policy, terms, website) shown " +
                        "on the info page",
                    items: {
                        type: "object",
                        additionalProperties: false,
                        required: ["label", "url"],
                        properties: {
                            label: { type: "string", minLength: 1 },
                            url: {
                                type: "string",
                                pattern: "^https?://",
                            },
                        },
                    },
                },
                showVersion: {
                    type: "boolean",
                    default: false,
                    description:
                        "Show the exact server version on the info page " +
                        "(off by default to limit fingerprinting)",
                },
                showUptime: {
                    type: "boolean",
                    default: false,
                    description:
                        "Show the process uptime on the info page (off by " +
                        "default: it reveals when the server last restarted)",
                },
            },
        },
        logging: {
            type: "object",
            additionalProperties: false,
            properties: {
                level: {
                    type: "string",
                    enum: ["error", "warn", "info", "debug"],
                    default: "info",
                },
                fileLevel: {
                    type: "string",
                    enum: ["error", "warn", "info", "debug"],
                    default: "debug",
                },
                file: {
                    type: "string",
                    default: "sockethub.log",
                },
            },
        },
        platforms: {
            type: "array",
            items: {
                type: "string",
            },
            description: "Platform packages to load",
            default: [
                "@sockethub/platform-article",
                "@sockethub/platform-carddav",
                "@sockethub/platform-caldav",
                "@sockethub/platform-dummy",
                "@sockethub/platform-feeds",
                "@sockethub/platform-email",
                "@sockethub/platform-media",
                "@sockethub/platform-irc",
                "@sockethub/platform-metadata",
                "@sockethub/platform-messenger",
                "@sockethub/platform-instagram",
                "@sockethub/platform-whatsapp",
                "@sockethub/platform-xmpp",
            ],
        },
        // Per-platform config, keyed by package name. Each platform's entry is
        // validated against its declared keys; entries for platforms without a
        // declared shape here are passed through unvalidated.
        packageConfig: {
            type: "object",
            default: {},
            description:
                "Per-platform config keyed by package name, validated against " +
                "each platform's config schema and forwarded to its child process",
            properties: {
                "@sockethub/platform-article": {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        allowPrivateAddresses: { type: "boolean" },
                        concurrency: {
                            type: "integer",
                            minimum: 1,
                            default: 3,
                            description:
                                "Articles fetched and parsed at once across all clients",
                        },
                        userAgent: {
                            type: "string",
                            minLength: 1,
                            description:
                                "User agent for page requests (defaults to SockethubBot)",
                        },
                        maxBytes: {
                            type: "integer",
                            minimum: 1,
                            maximum: 10485760,
                            default: 5242880,
                            description:
                                "Largest HTML page read, and largest markdown returned, in bytes (at most 10 MiB)",
                        },
                        timeoutMs: {
                            type: "integer",
                            minimum: 1,
                            default: 12000,
                            description:
                                "Time allowed for one job: live fetch, any archive fallback, and extraction. Keep it under httpActions.idleTimeoutMs",
                        },
                        archiveFallback: {
                            type: "boolean",
                            default: true,
                            description:
                                "Honour a request's archive: true by reading a Wayback Machine snapshot when the live page fails. false never contacts archive.org",
                        },
                    },
                },
                "@sockethub/platform-carddav": {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        connectTimeoutMs: { type: "integer", minimum: 1 },
                        allowPrivateAddresses: { type: "boolean" },
                        allowInsecureHttp: { type: "boolean" },
                        concurrency: { type: "integer", minimum: 1 },
                        discoveryCacheTtlMs: { type: "integer", minimum: 0 },
                    },
                },
                "@sockethub/platform-caldav": {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        connectTimeoutMs: { type: "integer", minimum: 1 },
                        allowPrivateAddresses: { type: "boolean" },
                        allowInsecureHttp: { type: "boolean" },
                        concurrency: { type: "integer", minimum: 1 },
                        discoveryCacheTtlMs: { type: "integer", minimum: 0 },
                    },
                },
                "@sockethub/platform-email": {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        connectTimeoutMs: {
                            type: "integer",
                            minimum: 5000,
                            maximum: 120000,
                        },
                        allowPrivateAddresses: { type: "boolean" },
                    },
                },
                "@sockethub/platform-dummy": {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        greeting: { type: "string", default: "Hello" },
                    },
                },
                "@sockethub/platform-feeds": {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        connectTimeoutMs: { type: "number" },
                        allowPrivateAddresses: { type: "boolean" },
                        concurrency: { type: "integer", minimum: 1 },
                    },
                },
                "@sockethub/platform-irc": {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        connectTimeoutMs: { type: "number" },
                        allowPrivateAddresses: { type: "boolean" },
                        concurrency: {
                            type: "integer",
                            minimum: 1,
                            default: 5,
                            description:
                                "Messages one account may have waiting for the IRC server's reply. 1 sends the next message only after the last was accepted",
                        },
                    },
                },
                "@sockethub/platform-xmpp": {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        connectTimeoutMs: { type: "number" },
                        allowPrivateAddresses: { type: "boolean" },
                    },
                },
                "@sockethub/platform-metadata": {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        allowPrivateAddresses: { type: "boolean" },
                        concurrency: { type: "integer", minimum: 1 },
                        userAgent: {
                            type: "string",
                            minLength: 1,
                            description:
                                "User agent for outbound requests (defaults to SockethubBot)",
                        },
                        compatUserAgent: {
                            type: "string",
                            minLength: 1,
                            description:
                                "User agent for sites that serve previews only to known embed crawlers",
                        },
                    },
                },
                "@sockethub/platform-media": {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        allowPrivateAddresses: { type: "boolean" },
                        concurrency: {
                            type: "integer",
                            minimum: 1,
                            default: 3,
                            description:
                                "Downloads run at once across all clients. Peak memory is about concurrency × maxBytes × 2.5",
                        },
                        userAgent: {
                            type: "string",
                            minLength: 1,
                            description:
                                "User agent for image requests (defaults to SockethubBot)",
                        },
                        maxBytes: {
                            type: "integer",
                            minimum: 1,
                            maximum: 26214400,
                            default: 10485760,
                            description:
                                "Largest image returned, in bytes (at most 25 MiB)",
                        },
                        timeoutMs: {
                            type: "integer",
                            minimum: 1,
                            default: 12000,
                            description:
                                "Time allowed for one download, response and body together. Keep it under httpActions.idleTimeoutMs, or HTTP clients lose slow downloads",
                        },
                        types: {
                            type: "array",
                            uniqueItems: true,
                            items: {
                                enum: [
                                    "avif",
                                    "gif",
                                    "ico",
                                    "jpeg",
                                    "png",
                                    "svg",
                                    "webp",
                                ],
                            },
                            description:
                                "Image types that may be returned, identified from the file's bytes (default: all)",
                        },
                    },
                },
                "@sockethub/platform-webpush": {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        vapid: {
                            type: "object",
                            additionalProperties: false,
                            required: ["publicKey", "privateKey", "subject"],
                            description:
                                "The key pair that signs every push request. A subscription only works with the key it was created against: changing the pair invalidates every existing subscription",
                            properties: {
                                publicKey: {
                                    type: "string",
                                    pattern: "^[A-Za-z0-9_-]{87}$",
                                    description:
                                        "P-256 public key, base64url. Published in the service descriptor for apps to subscribe with",
                                },
                                privateKey: {
                                    type: "string",
                                    pattern: "^[A-Za-z0-9_-]{43}$",
                                    description:
                                        "P-256 private key, base64url. Keep it secret and backed up",
                                },
                                subject: {
                                    type: "string",
                                    pattern: "^(mailto:.+@.+|https://.+)$",
                                    description:
                                        "Contact URI for the operator, as mailto: or https:, sent to push services so they can reach whoever runs this server. Named after the token claim that carries it (sub, RFC 8292)",
                                },
                            },
                        },
                        allowedHosts: {
                            type: "array",
                            uniqueItems: true,
                            items: { type: "string", minLength: 1 },
                            description:
                                "Push service hosts that may be sent to; *.example.com matches subdomains (default: Apple, Google, Mozilla and Microsoft)",
                        },
                        timeoutMs: {
                            type: "integer",
                            minimum: 1,
                            default: 15000,
                            description:
                                "Time allowed for a push service to answer one request",
                        },
                        concurrency: {
                            type: "integer",
                            minimum: 1,
                            description: "Requests sent at once (default 10)",
                        },
                        allowPrivateAddresses: { type: "boolean" },
                        allowInsecureHttp: { type: "boolean" },
                        scheduledDelivery: {
                            type: "object",
                            additionalProperties: false,
                            description:
                                "Messages held for delivery at a later time. Read by the server, not passed to the platform. Needs Redis persistence so a Redis restart does not lose them",
                            properties: {
                                secret: {
                                    type: "string",
                                    pattern: "^(|.{32,})$",
                                    default: "",
                                    description:
                                        "Used only by the server, to encrypt stored schedules; apps never send it. At least 32 characters; must stay the same across restarts and on every server sharing the Redis. Empty turns scheduled delivery off",
                                },
                                maxMessagesPerSubscription: {
                                    type: "integer",
                                    minimum: 1,
                                    maximum: 1000,
                                    default: 60,
                                    description:
                                        "Messages one subscription may have pending. Each can be up to 5.5 KB in Redis",
                                },
                                maxSubscriptions: {
                                    type: "integer",
                                    minimum: 1,
                                    default: 10000,
                                    description:
                                        "Subscriptions that may have a schedule at once. Bounds Redis memory together with maxMessagesPerSubscription",
                                },
                                maxDaysAhead: {
                                    type: "integer",
                                    minimum: 1,
                                    default: 60,
                                    description:
                                        "How far in the future a message may be due",
                                },
                                maxSchedulesPerMinute: {
                                    type: "integer",
                                    minimum: 0,
                                    default: 30,
                                    description:
                                        "Schedule requests accepted per client address each minute. 0 disables the limit",
                                },
                            },
                        },
                    },
                },
            },
        },
        credentials: {
            type: "object",
            additionalProperties: false,
            properties: {
                ttlMs: {
                    type: "number",
                    minimum: 0,
                    default: 604800000,
                    description:
                        "Sliding TTL in milliseconds for per-session encrypted " +
                        "credential keys in Redis, refreshed on every save and " +
                        "read. A backstop against keys orphaned by crashes; " +
                        "sessions normally delete their key on disconnect. " +
                        "Size generously — idle sessions do not refresh it. " +
                        "0 disables expiry.",
                },
            },
        },
        credentialCheck: {
            type: "object",
            additionalProperties: false,
            properties: {
                reconnectIpSource: {
                    type: "string",
                    enum: ["socket", "proxy"],
                    default: "socket",
                },
                proxyHeader: {
                    type: "string",
                    default: "x-forwarded-for",
                },
            },
        },
        public: {
            type: "object",
            additionalProperties: false,
            properties: {
                protocol: {
                    type: "string",
                    default: "http",
                },
                host: {
                    type: "string",
                    default: "localhost",
                },
                port: {
                    type: "number",
                    default: 10550,
                },
                path: {
                    type: "string",
                    default: "/",
                },
            },
        },
        rateLimiter: {
            type: "object",
            additionalProperties: false,
            properties: {
                windowMs: {
                    type: "number",
                    default: 1000,
                },
                maxRequests: {
                    type: "number",
                    default: 100,
                },
                blockDurationMs: {
                    type: "number",
                    default: 5000,
                },
                maxConnectionsPerIp: {
                    type: "number",
                    minimum: 0,
                    default: 20,
                    description:
                        "Maximum concurrent socket connections per client IP. " +
                        "The per-event rate limiter is keyed by socket id, so " +
                        "without a connection cap a client can bypass it by " +
                        "opening more sockets. 0 disables the cap.",
                },
            },
        },
        limits: {
            type: "object",
            additionalProperties: false,
            properties: {
                maxInstancesPerSession: {
                    type: "integer",
                    minimum: 0,
                    default: 10,
                    description:
                        "Maximum persistent instances per socket session. 0 disables the cap.",
                },
                maxInstancesPerIp: {
                    type: "integer",
                    minimum: 0,
                    default: 20,
                    description:
                        "Maximum persistent instances per client IP, including HTTP actions. 0 disables the cap.",
                },
                maxStartsPerIpPerMinute: {
                    type: "integer",
                    minimum: 0,
                    default: 60,
                    description:
                        "Maximum new persistent instances a client IP may start per minute, " +
                        "including HTTP actions. Bounds fork/teardown churn that the " +
                        "concurrent caps allow. Reusing a running instance does not count. " +
                        "0 disables the cap.",
                },
                maxPlatformInstances: {
                    type: "number",
                    minimum: 0,
                    default: 100,
                    description:
                        "Upper bound on concurrently running persistent platform instances " +
                        "(child processes). Each persistent-platform actor forks " +
                        "its own process, so an unbounded count is a resource " +
                        "exhaustion risk on public instances. 0 disables the cap.",
                },
            },
        },
        redis: {
            type: "object",
            additionalProperties: false,
            properties: {
                url: {
                    type: "string",
                    default: "redis://127.0.0.1:6379",
                },
                connectTimeout: {
                    type: "number",
                    default: 10000,
                    description: "Connection timeout in milliseconds",
                },
                disconnectTimeout: {
                    type: "number",
                    default: 5000,
                    description: "Disconnect timeout in milliseconds",
                },
                maxRetriesPerRequest: {
                    type: ["number", "null"],
                    default: null as number | null,
                    description:
                        "Maximum number of retries per request (null for BullMQ default)",
                },
            },
        },
        sentry: {
            type: "object",
            additionalProperties: false,
            properties: {
                dsn: {
                    type: "string",
                    default: "",
                },
                environment: {
                    type: "string",
                    default: "production",
                },
                release: {
                    type: "string",
                    default: "",
                },
                enableLogs: {
                    type: "boolean",
                    default: false,
                },
                logLevels: {
                    type: "array",
                    items: {
                        type: "string",
                        enum: ["debug", "info", "warn", "error"],
                    },
                    default: ["warn", "error"],
                },
                enableMetrics: {
                    type: "boolean",
                    default: true,
                },
                tracesSampleRate: {
                    type: "number",
                    minimum: 0,
                    maximum: 1,
                    default: 0.1,
                },
                profileSessionSampleRate: {
                    type: "number",
                    minimum: 0,
                    maximum: 1,
                    default: 0,
                },
                sendDefaultPii: {
                    type: "boolean",
                    default: false,
                },
            },
        },
        sockethub: {
            type: "object",
            additionalProperties: false,
            properties: {
                port: {
                    type: "number",
                    default: 10550,
                },
                host: {
                    type: "string",
                    default: "localhost",
                },
                path: {
                    type: "string",
                    default: "/sockethub",
                },
                maxPayloadBytes: {
                    type: "integer",
                    minimum: 1,
                    default: 262144,
                    description:
                        "Maximum size in bytes of a single Socket.IO message.",
                },
                trustProxy: {
                    type: ["boolean", "number", "string"],
                    default: false,
                    description:
                        "Express 'trust proxy' setting, deciding whether " +
                        "'x-forwarded-for' is believed when determining a " +
                        "client's IP for HTTP rate limiting. false trusts no " +
                        "proxy; a number trusts that many hops; a string " +
                        "takes an address, subnet or preset ('loopback'). " +
                        "Only enable behind a reverse proxy that overwrites " +
                        "the header. When left false while " +
                        "credentialCheck.reconnectIpSource is 'proxy' and " +
                        "credentialCheck.proxyHeader is 'x-forwarded-for', " +
                        "one hop is trusted so both paths agree; a custom " +
                        "proxyHeader requires setting this explicitly.",
                },
                cors: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                        origin: {
                            type: "string",
                            default: "*",
                            description:
                                "Allowed CORS origin(s) for socket.io connections " +
                                "and the HTTP actions endpoint. '*' allows any " +
                                "website to connect visitors' browsers to this " +
                                "instance; public deployments should set an " +
                                "explicit origin or comma-separated list of " +
                                "origins.",
                        },
                    },
                },
            },
        },
        httpActions: {
            type: "object",
            additionalProperties: false,
            properties: {
                enabled: {
                    type: "boolean",
                    default: false,
                    description: "Enable the HTTP actions endpoint",
                },
                path: {
                    type: "string",
                    default: "/sockethub-http",
                },
                requireRequestId: {
                    type: "boolean",
                    default: true,
                },
                maxMessagesPerRequest: {
                    type: "number",
                    minimum: 1,
                    default: 20,
                },
                maxPayloadBytes: {
                    type: "number",
                    minimum: 1,
                    default: 262144,
                },
                idempotencyTtlMs: {
                    type: "number",
                    minimum: 0,
                    default: 300000,
                },
                idempotencyMaxBytes: {
                    type: "integer",
                    minimum: 0,
                    default: 1048576,
                    description:
                        "Largest response, in bytes, kept for replay. Larger results are not cached; 0 disables the cap.",
                },
                requestTimeoutMs: {
                    type: "number",
                    minimum: 0,
                    default: 30000,
                },
                idleTimeoutMs: {
                    type: "number",
                    minimum: 0,
                    default: 15000,
                },
            },
        },
        platformHeartbeat: {
            type: "object",
            additionalProperties: false,
            properties: {
                intervalMs: {
                    type: "number",
                    default: 5000,
                },
                timeoutMs: {
                    type: "number",
                    default: 15000,
                },
            },
        },
    },
};

/**
 * The versioned canonical URL of this schema, matching the `$id` written into
 * the published JSON artifact (`dist/schemas/json/sockethub-config.json`) by
 * the build's version substitution. Suitable as the `$schema` value in
 * generated config files.
 */
export const SockethubConfigSchemaId = versionedSchemaId(
    SockethubConfigSchema.$id,
    packageJson.version,
);
