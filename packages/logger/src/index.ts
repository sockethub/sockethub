import { createWriteStream, mkdirSync, type WriteStream } from "node:fs";
import { EOL } from "node:os";
import { dirname } from "node:path";
import { configure } from "safe-stable-stringify";

/** Symbol keys of the winston/logform record format, which this follows. */
const LEVEL = Symbol.for("level");
const MESSAGE = Symbol.for("message");

export interface LogMethod {
    (message: string, ...meta: Array<unknown>): Logger;
    (message: unknown): Logger;
}

export interface LogTransport {
    level?: string;
    format?: { transform(info: LogInfo): LogInfo; options?: unknown };
}

export interface Logger {
    error: LogMethod;
    warn: LogMethod;
    info: LogMethod;
    debug: LogMethod;
    readonly defaultMeta: { namespace: string };
    readonly transports: ReadonlyArray<LogTransport>;
}

type LogInfo = Record<PropertyKey, unknown>;

export interface LoggerOptions {
    level?: string;
    fileLevel?: string;
    file?: string;
}

export interface LogRecord {
    level: string;
    message: string;
    namespace: string;
}

export type LogSink = (record: LogRecord) => void;

// Global configuration state (set once at bootstrap via initLogger)
let globalConfig: LoggerOptions | null = null;
let hasLoggedInit = false;

// Process-wide logger context (set once at process startup)
let loggerContext = "";
let globalLogSink: LogSink | null = null;

/**
 * Priorities of the npm log levels. Sockethub logs at four of them; the others
 * stay valid as a threshold (`LOG_LEVEL=verbose`). A threshold that is not in
 * this list matches nothing.
 */
const LEVELS: Record<string, number> = {
    error: 0,
    warn: 1,
    info: 2,
    http: 3,
    verbose: 4,
    debug: 5,
    silly: 6,
};

/** ANSI foreground colors, applied whether or not stdout is a terminal. */
const COLORS: Record<string, number> = {
    error: 31,
    warn: 33,
    info: 32,
    debug: 34,
};

/** Messages with printf tokens do not have their metadata merged. */
const PRINTF_TOKENS = /%[scdjifoO%]/g;

interface Transport extends LogTransport {
    write(info: LogInfo): void;
}

function isEnabled(threshold: string | undefined, level: string): boolean {
    return LEVELS[threshold || "debug"] >= LEVELS[level];
}

const pad = (value: number): string => String(value).padStart(2, "0");

/** Local time as `YYYY-MM-DD HH:mm:ss`. */
function consoleTimestamp(): string {
    const now = new Date();
    return (
        `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ` +
        `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`
    );
}

function formatForConsole(info: LogInfo, timestamps: boolean): LogInfo {
    const level = `\u001b[${COLORS[info[LEVEL] as string]}m${info.level}\u001b[39m`;
    const { level: _level, message, namespace, ...meta } = info;
    let prefix = "";
    if (timestamps) {
        delete meta.timestamp;
        prefix = `${consoleTimestamp()} `;
    }
    const ns = namespace ? `${namespace} ` : "";
    const metaStr =
        Object.keys(meta).length > 0 ? ` ${safeStringify(meta)}` : "";
    info[MESSAGE] = `${prefix}${level}: ${ns}${message}${metaStr}`;
    return info;
}

function createConsoleTransport(level: string | undefined): Transport {
    const timestamps = process.env.NODE_ENV !== "production";
    const format = {
        transform: (info: LogInfo) => formatForConsole(info, timestamps),
    };
    return {
        level,
        format,
        write(info) {
            const line = format.transform(info)[MESSAGE] as string;
            // The stream behind `console.log`, without its formatting.
            const { _stdout } = console as unknown as {
                _stdout?: NodeJS.WritableStream;
            };
            if (_stdout) {
                _stdout.write(`${line}${EOL}`);
            } else {
                console.log(line);
            }
        },
    };
}

const stringifyRecord = configure({});
const bigintToString = (_key: string, value: unknown): unknown =>
    typeof value === "bigint" ? value.toString() : value;

/** One append stream per log file, shared by every logger that writes to it. */
const fileStreams = new Map<string, WriteStream>();

function openLogFile(file: string): WriteStream {
    let stream = fileStreams.get(file);
    if (!stream) {
        mkdirSync(dirname(file), { recursive: true });
        stream = createWriteStream(file, { flags: "a" });
        // A log file that cannot be written must not take the process down.
        // The stream closes itself on an error, so this reports once.
        stream.on("error", (err) => {
            process.stderr.write(
                `cannot write log file ${file}: ${err.message}${EOL}`,
            );
        });
        fileStreams.set(file, stream);
    }
    return stream;
}

function createFileTransport(
    level: string | undefined,
    file: string,
): Transport {
    const stream = openLogFile(file);
    return {
        level,
        write(info) {
            info.timestamp ||= new Date().toISOString();
            stream.write(`${stringifyRecord(info, bigintToString)}${EOL}`);
        },
    };
}

const sinkTransport: Transport = {
    write(info) {
        globalLogSink?.({
            level: String(info.level ?? "info"),
            message: String(info.message ?? ""),
            namespace: String(info.namespace ?? ""),
        });
    },
};

/** Build the record for one log call, merging object metadata into it. */
function buildInfo(
    defaultMeta: Logger["defaultMeta"],
    level: string,
    args: Array<unknown>,
): LogInfo {
    if (args.length === 1) {
        const [first] = args;
        const { message } = (first ?? {}) as { message?: unknown };
        return Object.assign(
            {},
            message ? first : undefined,
            { message: message || first, level, [LEVEL]: level },
            defaultMeta,
        );
    }
    const [message = "", meta] = args;
    const hasTokens =
        typeof message === "string" && message.match(PRINTF_TOKENS);
    if (typeof meta !== "object" || meta === null || hasTokens) {
        return { ...defaultMeta, level, message, [LEVEL]: level };
    }
    const info: LogInfo = {
        ...defaultMeta,
        ...meta,
        level,
        message,
        [LEVEL]: level,
    };
    // Error properties are not enumerable, so the spread above skips them.
    const error = meta as Partial<Error>;
    if (error.message) info.message = `${message} ${error.message}`;
    if (error.stack) info.stack = error.stack;
    if (error.cause) info.cause = error.cause;
    return info;
}

/** Attach or remove a process-wide structured-log sink. */
export function setLogSink(sink: LogSink | null): void {
    globalLogSink = sink;
}

// Keep log formatting resilient when metadata contains errors, bigints, or cycles.
function safeStringify(value: unknown): string {
    try {
        const parents: object[] = [];
        return JSON.stringify(value, function (_key, innerValue) {
            if (innerValue instanceof Error) {
                return {
                    name: innerValue.name,
                    message: innerValue.message,
                    stack: innerValue.stack,
                };
            }
            if (typeof innerValue === "bigint") {
                return innerValue.toString();
            }
            if (typeof innerValue === "object" && innerValue !== null) {
                // Only treat values on the current traversal path as circular.
                // Shared references in sibling branches should serialize normally.
                const parent = this as unknown;
                while (
                    parents.length > 0 &&
                    parents[parents.length - 1] !== parent
                ) {
                    parents.pop();
                }
                if (parents.includes(innerValue)) {
                    return "[Circular]";
                }
                parents.push(innerValue);
            }
            return innerValue;
        });
    } catch {
        return '"[Unserializable]"';
    }
}

/**
 * Initialize the logger system with global configuration.
 *
 * Called once at server bootstrap with config settings. All subsequent
 * createLogger() calls will use these settings as defaults unless explicitly
 * overridden.
 *
 * @param options - Global logger configuration
 *
 * @example
 * ```typescript
 * // In server bootstrap
 * initLogger({
 *   level: config.get("logging:level"),
 *   fileLevel: config.get("logging:fileLevel"),
 *   file: config.get("logging:file"),
 * });
 * ```
 */
export function initLogger(options: LoggerOptions): void {
    globalConfig = options;

    if (!hasLoggedInit) {
        hasLoggedInit = true;
        const initLog = createLogger("sockethub:logger");
        initLog.debug("logger system initialized");
        if (options.file) {
            initLog.info(`log file path: ${options.file}`);
            initLog.info(`file log level: ${options.fileLevel || "debug"}`);
        }
        initLog.info(`console log level: ${options.level || "info"}`);
    }
}

/**
 * Set the logger context for this process.
 *
 * All subsequent createLogger() calls will prepend this context to their namespace.
 * This is typically set once at process startup to identify the process (e.g., "sockethub"
 * for the main server, or "sockethub:platform:irc:abc123" for a platform child process).
 *
 * @param context - The context string to prepend to all logger namespaces in this process
 *
 * @example
 * ```typescript
 * // In main server process
 * setLoggerContext('sockethub');
 * const log = createLogger('server:listener');
 * // Output namespace: "sockethub:server:listener"
 *
 * // In platform child process
 * setLoggerContext('sockethub:platform:irc:abc123');
 * const log = createLogger('main');
 * // Output namespace: "sockethub:platform:irc:abc123:main"
 * ```
 */
export function setLoggerContext(context: string): void {
    loggerContext = context;
}

/**
 * Get the current logger context for this process.
 *
 * @returns The current logger context string, or empty string if not set
 *
 * @example
 * ```typescript
 * const context = getLoggerContext();
 * if (context.includes(':platform:')) {
 *   // We're in a platform child process
 * }
 * ```
 */
export function getLoggerContext(): string {
    return loggerContext;
}

/**
 * Reset the logger context.
 *
 * Primarily used for testing to reset state between test cases.
 *
 * @example
 * ```typescript
 * afterEach(() => {
 *   resetLoggerContext();
 * });
 * ```
 */
export function resetLoggerContext(): void {
    loggerContext = "";
}

/**
 * Creates a logger that writes to the console and, optionally, to a file.
 *
 * Configuration priority (highest to lowest):
 * 1. Explicit options parameter
 * 2. Global config (set via initLogger)
 * 3. Environment variables (LOG_LEVEL, LOG_FILE_LEVEL, LOG_FILE)
 * 4. Defaults (info for console, debug for file)
 *
 * Log levels: error, warn, info, debug
 *
 * NODE_ENV=production disables console timestamps (for systemd)
 *
 * @param namespace - Logger namespace (e.g., "sockethub:data-layer:queue:...")
 * @param options - Optional logger configuration overrides
 * @returns Logger instance
 *
 * @example
 * ```typescript
 * // Uses global config if initLogger() was called
 * const log = createLogger("sockethub:data-layer:queue:irc-123");
 *
 * // Override for specific use case (e.g., early bootstrap logging)
 * const earlyLog = createLogger("sockethub:bootstrap", { level: "info" });
 * ```
 */
export function createLogger(
    namespace: string,
    options: LoggerOptions = {},
): Logger {
    // Prepend logger context if set
    const fullNamespace = loggerContext
        ? `${loggerContext}:${namespace}`
        : namespace;

    // Priority: explicit options > global config > ENV > defaults
    const cfg: LoggerOptions = {
        level:
            options.level ??
            globalConfig?.level ??
            process.env.LOG_LEVEL ??
            "info",
        fileLevel:
            options.fileLevel ??
            globalConfig?.fileLevel ??
            process.env.LOG_FILE_LEVEL ??
            "debug",
        file:
            options.file !== undefined
                ? options.file
                : globalConfig?.file !== undefined
                  ? globalConfig.file
                  : (process.env.LOG_FILE ?? ""),
    };

    const transports: Array<Transport> = [createConsoleTransport(cfg.level)];
    if (cfg.file) {
        transports.push(createFileTransport(cfg.fileLevel, cfg.file));
    }
    // Always attached, so a sink installed later also receives records from
    // loggers created during bootstrap. It reads globalLogSink at write time.
    transports.push(sinkTransport);

    const defaultMeta = { namespace: fullNamespace };
    const write =
        (level: string): LogMethod =>
        (...args: Array<unknown>) => {
            let info: LogInfo | undefined;
            for (const transport of transports) {
                if (isEnabled(transport.level, level)) {
                    info ??= buildInfo(defaultMeta, level, args);
                    // A copy, because formatting changes the record.
                    transport.write({ ...info });
                }
            }
            return logger;
        };
    const logger: Logger = {
        error: write("error"),
        warn: write("warn"),
        info: write("info"),
        debug: write("debug"),
        defaultMeta,
        transports,
    };
    return logger;
}

/**
 * Get the namespace from a logger instance.
 *
 * Extracts the full namespace (including context) that was set when the logger was created.
 * Useful for reusing the namespace in other systems like Redis connection names.
 *
 * @param logger - Logger instance created by createLogger()
 * @returns The full namespace string, or empty string if not found
 *
 * @example
 * ```typescript
 * const log = createLogger('data-layer:queue');
 * const namespace = getLoggerNamespace(log);
 * // Returns: "sockethub:data-layer:queue" (if context is "sockethub")
 *
 * // Use for Redis connection name
 * redisConfig.connectionName = namespace;
 * ```
 */
export function getLoggerNamespace(logger: Logger): string {
    return logger.defaultMeta?.namespace ?? "";
}

/**
 * Reset logger state. Used primarily for testing.
 * @internal
 */
export function resetLoggerForTesting(): void {
    globalConfig = null;
    hasLoggedInit = false;
    loggerContext = "";
    globalLogSink = null;
    for (const stream of fileStreams.values()) {
        stream.end();
    }
    fileStreams.clear();
}
