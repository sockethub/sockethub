export interface ASCollection {
    "@context": JsonLdContext;
    id?: string;
    summary: string;
    type: "collection";
    totalItems: number;
    items: Array<ActivityStream>;
}

export type JsonLdContext = Array<string>;

export interface ActivityStream {
    "@context": JsonLdContext;
    id?: string;
    type: string;
    actor: ActivityActor;
    object?: ActivityObject;
    target?: ActivityActor;
    error?: string;
}

export interface InternalActivityStream extends ActivityStream {
    sessionSecret?: string;
}

export interface BaseActivityObject {
    id?: string;
    type: string;
}

export interface ActivityActor extends BaseActivityObject {
    id: string;
    type: string;
    name?: string;
    [key: string]: unknown;
}

export interface ActivityObject extends BaseActivityObject {
    content?: string;
    [key: string]: unknown;
}

type ErrorMsg = string | Error;

export type PlatformCallback = (
    err?: ErrorMsg,
    data?: ActivityStream | ASCollection,
) => void;

export type CallbackInterface = (err?: ErrorMsg, data?: unknown) => void;

export type MiddlewareCallback = (data: ActivityStream | Error) => void;

export type CompletedJobHandler = (data: ActivityStream | undefined) => void;

export type PlatformSendToClient = (
    msg: ActivityStream,
    special?: string,
) => void;

export type PlatformUpdateActor = (credentials: object) => Promise<void>;

/**
 * Read-only check that a proposed actor rename will not overwrite a different
 * account. IRC calls this before sending NICK: the refusal has to happen
 * before the server applies the nick, or a collision still changes the nick
 * the connection is using while the client is told the rename failed.
 */
export type PlatformPrepareActorUpdate = (credentials: object) => Promise<void>;

export interface Logger {
    error(message: string, meta?: object): void;
    warn(message: string, meta?: object): void;
    info(message: string, meta?: object): void;
    debug(message: string, meta?: object): void;
}

export interface PlatformSession {
    log: Logger;
    sendToClient: PlatformSendToClient;
    updateActor: PlatformUpdateActor;
    prepareActorUpdate?: PlatformPrepareActorUpdate;
}

export interface CredentialsObject {
    "@context": JsonLdContext;
    type: "credentials";
    actor: ActivityActor;
    object: {
        type: "credentials";
        [x: string | number | symbol]: unknown;
    };
    target?: ActivityActor;
}

/**
 * Platform configuration discriminated union.
 *
 * Sockethub platforms are either stateless or persistent:
 *
 * **Stateless (persist: false):**
 * - Process starts per-request and exits when complete
 * - May require credentials for individual operations
 * - No state maintained between requests
 * - Example: Feeds, Metadata
 *
 * **Persistent (persist: true):**
 * - Process maintains long-running connection state
 * - Always requires credentials (connection tied to actor identity)
 * - Single actor per instance (credentialsHash validates requests)
 * - Example: IRC, XMPP
 */
export type PlatformConfig = StatelessPlatformConfig | PersistentPlatformConfig;

interface BasePlatformConfig {
    connectTimeoutMs?: number;
    // feeds: allow fetching loopback/private destinations (SSRF escape hatch,
    // dev/test only). Set via packageConfig; see platform-feeds README.
    allowPrivateAddresses?: boolean;
    /** CalDAV-only escape hatch for explicitly configured HTTP services. */
    allowInsecureHttp?: boolean;
}

/** Configuration for stateless platforms that start/stop per-request */
export interface StatelessPlatformConfig extends BasePlatformConfig {
    persist: false;
    requireCredentials?: string[];
    /**
     * Number of jobs the platform's worker processes in parallel. Stateless
     * platforms are shared by every session on the server, so serial
     * processing lets one slow job (e.g. a hanging feed fetch) stall all
     * other clients. Defaults to 10; override per-platform via
     * `packageConfig`.
     */
    concurrency?: number;
}

/**
 * Configuration for persistent platforms with long-running connections.
 * These always require credentials because persistent state is actor-specific.
 */
export interface PersistentPlatformConfig extends BasePlatformConfig {
    /** Disable connection sharing when state belongs to a single client session. */
    shareConnections?: boolean;
    /** Disable replay after a worker crash for actions such as SMTP submission. */
    retryStalledJobs?: boolean;
    /**
     * Message types that may run at the same time as each other. They still
     * start in the order they were queued. Every other type runs alone: after
     * all earlier jobs finished and before any later one starts. So does a type
     * in `requireCredentials`, listed here or not. Default: none.
     */
    concurrentTypes?: string[];
    /**
     * How many jobs of `concurrentTypes` run at once. Defaults to 1. A crash
     * can interrupt this many. Override per-platform via `packageConfig`.
     */
    concurrency?: number;
    persist: true;
    /** Message types requiring credentials (must be non-empty for persistent platforms) */
    requireCredentials: string[];
}

export interface PlatformSchemaStruct {
    name: string;
    version: string;
    contextUrl: string;
    contextVersion: string;
    schemaVersion: string;
    messageConstraints?: object;
    credentials?: object;
    messages?: {
        required?: string[];
        properties?: {
            type?: {
                enum?: string[];
            };
        };
    };
    // Outbound (platform → client) response schema. Validated on send.
    responses?: object;
}

export interface PlatformConstructor {
    new (session: PlatformSession): { log: Logger };
}

/**
 * Base interface for all Sockethub platforms.
 * Platforms implement protocol-specific logic for ActivityStreams messages.
 */
export interface PlatformInterface {
    get config(): PlatformConfig;
    get schema(): PlatformSchemaStruct;
    /**
     * Returns whether the platform is ready to handle jobs.
     *
     * For persistent platforms: Returns true once the initial connection succeeds.
     * During temporary network interruptions with automatic reconnection, should
     * remain true to allow queued jobs to retry rather than fail.
     *
     * For stateless platforms: Can always return true since they have no connection state.
     *
     * @returns true if the platform can process jobs, false otherwise
     */
    isInitialized(): boolean;
    cleanup(cb: PlatformCallback): void;
}

/**
 * Interface for persistent platforms with long-running connections.
 *
 * Persistent platforms maintain state tied to a single actor's credentials.
 * The credentialsHash property tracks which credentials this instance is bound to,
 * ensuring that all requests to this platform instance come from the same actor.
 */
export interface PersistentPlatformInterface extends PlatformInterface {
    /**
     * Hash of the credentials object this platform instance is bound to.
     * Used to validate that incoming requests match the actor this instance serves.
     * Prevents credential mismatches and ensures single-actor per instance.
     *
     * May be undefined before credentials are established. Callers should handle both cases.
     */
    credentialsHash: string | undefined;
    get config(): PersistentPlatformConfig;
    connect(
        job: ActivityStream,
        credentials: CredentialsObject,
        done: PlatformCallback,
    ): void;
}
