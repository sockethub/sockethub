import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
    type Logger,
    type LoggerOptions,
    createLogger,
    getLoggerContext,
    getLoggerNamespace,
    initLogger,
    resetLoggerContext,
    resetLoggerForTesting,
    setLogSink,
    setLoggerContext,
} from "./index.js";

describe("Logger Package", () => {
    beforeEach(() => {
        resetLoggerForTesting();
        delete process.env.LOG_LEVEL;
        delete process.env.LOG_FILE_LEVEL;
        delete process.env.LOG_FILE;
    });

    afterEach(() => {
        resetLoggerForTesting();
    });

    describe("createLogger", () => {
        it("creates a logger with namespace", () => {
            const log = createLogger("test:namespace");
            expect(log).toBeDefined();
            expect(log.info).toBeFunction();
            expect(log.warn).toBeFunction();
            expect(log.error).toBeFunction();
            expect(log.debug).toBeFunction();
        });

        it("uses default level info when no config provided", () => {
            const log = createLogger("test:namespace");
            expect(log).toBeDefined();
            // Winston loggers have transports array
            expect(log.transports).toBeArray();
            expect(log.transports.length).toBeGreaterThan(0);
        });

        it("respects explicit options over defaults", () => {
            const log = createLogger("test:namespace", { level: "error" });
            expect(log).toBeDefined();
            const consoleTransport = log.transports[0];
            expect(consoleTransport.level).toBe("error");
        });

        it("respects environment variables when no global config", () => {
            process.env.LOG_LEVEL = "warn";
            const log = createLogger("test:namespace");
            const consoleTransport = log.transports[0];
            expect(consoleTransport.level).toBe("warn");
        });

        it("creates file transport when file path provided", () => {
            const log = createLogger("test:namespace", {
                file: "/tmp/test.log",
            });
            expect(log.transports.length).toBe(3); // console + file + sink
        });

        it("keeps running when the log file cannot be written", () => {
            // In its own process: an unhandled stream error ends it.
            const entry = new URL("./index.ts", import.meta.url).href;
            const script = `
                const { createLogger } = await import(${JSON.stringify(entry)});
                const log = createLogger("test", { file: ${JSON.stringify(tmpdir())} });
                log.info("first");
                await new Promise((resolve) => setTimeout(resolve, 100));
                log.info("second");
                await new Promise((resolve) => setTimeout(resolve, 100));
                log.info("third");
            `;
            const { status, stdout, stderr } = spawnSync(
                process.execPath,
                ["-e", script],
                { encoding: "utf8", timeout: 10_000 },
            );
            expect(status, stderr).toBe(0);
            expect(stdout).toContain("third");
            expect(stderr.match(/cannot write log file/g)).toHaveLength(1);
        });

        it("does not create file transport when file is empty string", () => {
            const log = createLogger("test:namespace", { file: "" });
            expect(log.transports.length).toBe(2); // console + sink
        });

        it("forwards records from a logger created before sink setup", async () => {
            const records: Array<{
                level: string;
                message: string;
                namespace: string;
            }> = [];
            const log = createLogger("test:namespace", { level: "error" });
            setLogSink((record) => records.push(record));

            log.warn("health warning");
            await new Promise((resolve) => setImmediate(resolve));

            expect(records).toEqual([
                {
                    level: "warn",
                    message: "health warning",
                    namespace: "test:namespace",
                },
            ]);
        });

        it("can disable the structured sink without affecting other transports", async () => {
            const records: Array<unknown> = [];
            setLogSink((record) => records.push(record));
            setLogSink(null);
            const log = createLogger("test:namespace", { level: "error" });

            log.warn("not forwarded");
            await new Promise((resolve) => setImmediate(resolve));

            expect(records).toHaveLength(0);
            expect(log.transports).toHaveLength(2);
        });
    });

    describe("getLoggerNamespace", () => {
        it("returns namespace from logger instance", () => {
            const log = createLogger("test:namespace");
            const namespace = getLoggerNamespace(log);
            expect(namespace).toBe("test:namespace");
        });

        it("returns namespace with context when set", () => {
            setLoggerContext("myapp");
            const log = createLogger("test:namespace");
            const namespace = getLoggerNamespace(log);
            expect(namespace).toBe("myapp:test:namespace");
        });

        it("returns empty string for logger without namespace", () => {
            const log = createLogger("");
            const namespace = getLoggerNamespace(log);
            expect(namespace).toBe("");
        });
    });

    describe("initLogger", () => {
        it("sets global config for subsequent createLogger calls", () => {
            initLogger({
                level: "debug",
                fileLevel: "info",
                file: "/tmp/global.log",
            });

            const log = createLogger("test:namespace");
            expect(log.transports.length).toBe(3); // console + file + sink
            const consoleTransport = log.transports[0];
            expect(consoleTransport.level).toBe("debug");
        });

        it("allows explicit options to override global config", () => {
            initLogger({ level: "info" });

            const log = createLogger("test:namespace", { level: "error" });
            const consoleTransport = log.transports[0];
            expect(consoleTransport.level).toBe("error");
        });

        it("global config takes precedence over ENV vars", () => {
            process.env.LOG_LEVEL = "warn";
            initLogger({ level: "debug" });

            const log = createLogger("test:namespace");
            const consoleTransport = log.transports[0];
            expect(consoleTransport.level).toBe("debug");
        });
    });

    describe("configuration priority", () => {
        it("follows priority: explicit > global > env > default", () => {
            // Set up all sources
            process.env.LOG_LEVEL = "warn";
            initLogger({ level: "info" });

            // Explicit wins
            const log1 = createLogger("test:1", { level: "error" });
            expect(log1.transports[0].level).toBe("error");

            // Global wins over env
            const log2 = createLogger("test:2");
            expect(log2.transports[0].level).toBe("info");
        });

        it("falls back to env when no global config", () => {
            process.env.LOG_LEVEL = "warn";
            const log = createLogger("test:namespace");
            expect(log.transports[0].level).toBe("warn");
        });

        it("falls back to default when no config at all", () => {
            const log = createLogger("test:namespace");
            expect(log.transports[0].level).toBe("info");
        });
    });

    describe("edge cases", () => {
        it("handles createLogger before initLogger", () => {
            // This happens during early bootstrap
            const earlyLog = createLogger("bootstrap", { level: "info" });
            expect(earlyLog).toBeDefined();

            // Later, initLogger is called
            initLogger({ level: "debug" });

            // New loggers get global config
            const laterLog = createLogger("later");
            expect(laterLog.transports[0].level).toBe("debug");

            // But early logger keeps its config
            expect(earlyLog.transports[0].level).toBe("info");
        });

        it("handles file: undefined vs file: empty string", () => {
            initLogger({ file: "/tmp/test.log" });

            // Explicit empty string disables file
            const log1 = createLogger("test:1", { file: "" });
            expect(log1.transports.length).toBe(2);

            // No explicit option uses global
            const log2 = createLogger("test:2");
            expect(log2.transports.length).toBe(3);
        });

        it("serializes circular metadata with [Circular] marker in log output", () => {
            const previousNodeEnv = process.env.NODE_ENV;
            process.env.NODE_ENV = "production";

            try {
                const log = createLogger("test:namespace");
                const circular: { self?: unknown } = {};
                circular.self = circular;

                const consoleTransport = log.transports[0] as {
                    format: {
                        transform: (
                            info: Record<string, unknown>,
                            opts?: unknown,
                        ) => Record<PropertyKey, unknown>;
                        options?: unknown;
                    };
                };

                const transformed = consoleTransport.format.transform(
                    {
                        level: "info",
                        [Symbol.for("level")]: "info",
                        message: "circular metadata test",
                        namespace: "test:namespace",
                        circular,
                    },
                    consoleTransport.format.options,
                );
                const output = String(
                    transformed[Symbol.for("message")] ?? "",
                ).replace(/\u001b\[[0-9;]*m/g, "");

                expect(output).toContain("circular metadata test");
                expect(output).toContain("\"[Circular]\"");
            } finally {
                process.env.NODE_ENV = previousNodeEnv;
            }
        });

        it("serializes Error metadata with name/message/stack in log output", () => {
            const previousNodeEnv = process.env.NODE_ENV;
            process.env.NODE_ENV = "production";

            try {
                const log = createLogger("test:namespace");
                const consoleTransport = log.transports[0] as {
                    format: {
                        transform: (
                            info: Record<string, unknown>,
                            opts?: unknown,
                        ) => Record<PropertyKey, unknown>;
                        options?: unknown;
                    };
                };

                const transformed = consoleTransport.format.transform(
                    {
                        level: "error",
                        [Symbol.for("level")]: "error",
                        message: "error metadata test",
                        namespace: "test:namespace",
                        err: new Error("boom"),
                    },
                    consoleTransport.format.options,
                );
                const output = String(
                    transformed[Symbol.for("message")] ?? "",
                ).replace(/\u001b\[[0-9;]*m/g, "");

                expect(output).toContain("error metadata test");
                expect(output).toContain("\"name\":\"Error\"");
                expect(output).toContain("\"message\":\"boom\"");
                expect(output).toContain("\"stack\"");
            } finally {
                process.env.NODE_ENV = previousNodeEnv;
            }
        });
    });

    describe("logger context", () => {
        it("createLogger without context uses namespace as-is", () => {
            const log = createLogger("test:namespace");
            expect(log.defaultMeta.namespace).toBe("test:namespace");
        });

        it("createLogger with context prepends context to namespace", () => {
            setLoggerContext("myapp");
            const log = createLogger("test:namespace");
            expect(log.defaultMeta.namespace).toBe("myapp:test:namespace");
        });

        it("getLoggerContext returns empty string by default", () => {
            expect(getLoggerContext()).toBe("");
        });

        it("getLoggerContext returns the set context", () => {
            setLoggerContext("myapp:process");
            expect(getLoggerContext()).toBe("myapp:process");
        });

        it("resetLoggerContext clears the context", () => {
            setLoggerContext("myapp");
            expect(getLoggerContext()).toBe("myapp");

            resetLoggerContext();
            expect(getLoggerContext()).toBe("");

            const log = createLogger("test");
            expect(log.defaultMeta.namespace).toBe("test");
        });

        it("context works with nested namespaces", () => {
            setLoggerContext("sockethub:platform:irc:abc123");
            const log = createLogger("data-layer:worker");
            expect(log.defaultMeta.namespace).toBe(
                "sockethub:platform:irc:abc123:data-layer:worker",
            );
        });

        it("context is process-wide, affects all subsequent loggers", () => {
            setLoggerContext("process-context");

            const log1 = createLogger("module1");
            const log2 = createLogger("module2");
            const log3 = createLogger("module3");

            expect(log1.defaultMeta.namespace).toBe("process-context:module1");
            expect(log2.defaultMeta.namespace).toBe("process-context:module2");
            expect(log3.defaultMeta.namespace).toBe("process-context:module3");
        });

        it("resetLoggerForTesting also resets context", () => {
            setLoggerContext("myapp");
            initLogger({ level: "debug" });

            resetLoggerForTesting();

            expect(getLoggerContext()).toBe("");
            const log = createLogger("test");
            expect(log.defaultMeta.namespace).toBe("test");
            expect(log.transports[0].level).toBe("info"); // back to default
        });
    });
});
