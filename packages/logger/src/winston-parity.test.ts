/**
 * The logger used to be built on winston. Operators parse its console and file
 * output, so records must still come out as winston wrote them. These tests
 * send the same calls to this logger and to a winston logger set up the way
 * the package used to, and compare the lines.
 */
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import winston from "winston";
import { createLogger, resetLoggerForTesting, setLogSink } from "./index.js";

type Call = [level: "error" | "warn" | "info" | "debug", ...args: unknown[]];

const circular: Record<string, unknown> = { name: "loop" };
circular.self = circular;
const shared = { x: 1 };
const errorWithCause = new Error("outer", { cause: "inner" });

const CALLS: Array<Call> = [
    ["info", "plain"],
    ["warn", "warning"],
    ["error", "failure"],
    ["debug", "detail"],
    ["info"],
    ["info", ""],
    ["info", undefined],
    ["info", null],
    ["info", 42],
    ["info", { a: 1 }],
    ["info", { message: "from object", a: 1 }],
    ["info", "with meta", { b: 2, a: { d: [1, "x"], c: null } }],
    ["info", "empty meta", {}],
    ["info", "string meta", "ignored"],
    ["info", "undefined meta", undefined],
    ["info", "null meta", null],
    ["info", "array meta", ["a", "b"]],
    ["info", "two metas", { a: 1 }, { b: 2 }],
    ["info", "tokens %s 100%d", { a: 1 }],
    ["info", "percent 100% done", { a: 1 }],
    ["info", "meta with message", { message: "appended", a: 1 }],
    ["info", "reserved keys", { namespace: "other", level: "x", timestamp: 5 }],
    ["error", "error meta", new Error("boom")],
    ["error", "error with cause", errorWithCause],
    ["error", "nested error", { err: new TypeError("bad") }],
    ["info", "circular", { circular }],
    ["info", "shared", { first: shared, second: shared }],
    ["info", "bigint", { n: 10n }],
    ["info", "date", { at: new Date(0) }],
    ["info", "buffer", { data: Buffer.from("ab") }],
    ["info", "undefined value", { gone: undefined, kept: 1 }],
    ["info", "multi\nline \u001b[1mbold"],
];

const dir = mkdtempSync(join(tmpdir(), "sockethub-logger-"));
const console_ = console as unknown as { _stdout?: unknown };

const maskTimes = (text: string): string =>
    text
        .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "<iso>")
        .replace(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d /gm, "<local> ");

/** The logger as it was before it stopped using winston. */
function winstonLogger(
    level: string,
    production: boolean,
    file: string,
    records: Array<unknown>,
    lines: Array<string>,
) {
    const { format } = winston;
    const stringify = (value: unknown): string => {
        const parents: Array<unknown> = [];
        return JSON.stringify(value, function (_key, inner) {
            if (inner instanceof Error) {
                const { name, message, stack } = inner;
                return { name, message, stack };
            }
            if (typeof inner === "bigint") return inner.toString();
            if (typeof inner === "object" && inner !== null) {
                while (parents.length > 0 && parents.at(-1) !== this) {
                    parents.pop();
                }
                if (parents.includes(inner)) return "[Circular]";
                parents.push(inner);
            }
            return inner;
        });
    };
    const print = format.printf(
        ({ level, message, timestamp, namespace, ...meta }) => {
            const rest =
                production && timestamp !== undefined
                    ? { timestamp, ...meta }
                    : meta;
            const metaStr =
                Object.keys(rest).length > 0 ? ` ${stringify(rest)}` : "";
            return `${production ? "" : `${timestamp} `}${level}: ${namespace ? `${namespace} ` : ""}${message}${metaStr}`;
        },
    );
    class Sink extends winston.Transport {
        override log(info: Record<string, unknown>, next: () => void) {
            records.push({
                level: String(info.level ?? "info"),
                message: String(info.message ?? ""),
                namespace: String(info.namespace ?? ""),
            });
            next();
        }
    }
    return winston.createLogger({
        level: "debug",
        defaultMeta: { namespace: "test:parity" },
        transports: [
            new winston.transports.Stream({
                level,
                stream: new Writable({
                    write(chunk, _encoding, next) {
                        lines.push(String(chunk));
                        next();
                    },
                }),
                format: production
                    ? format.combine(format.colorize(), print)
                    : format.combine(
                          format.timestamp({ format: "YYYY-MM-DD HH:mm:ss" }),
                          format.colorize(),
                          print,
                      ),
            }),
            new winston.transports.File({
                level: "debug",
                filename: file,
                format: format.combine(format.timestamp(), format.json()),
            }),
            new Sink(),
        ],
    });
}

async function readLines(file: string, count: number): Promise<string> {
    for (let i = 0; i < 100; i++) {
        const text = existsSync(file)
            ? maskTimes(readFileSync(file, "utf8"))
            : "";
        if (text.split("\n").length > count) return text;
        await Bun.sleep(10);
    }
    throw new Error(`${file} did not get ${count} lines`);
}

/** Copy arguments: winston writes `level` and `namespace` into its input. */
const copyArgs = (args: Array<unknown>): Array<unknown> =>
    args.map((arg) =>
        Object.getPrototypeOf(arg ?? 0) === Object.prototype
            ? { ...(arg as object) }
            : arg,
    );

describe("output compared with winston", () => {
    const nodeEnv = process.env.NODE_ENV;
    const stdout = console_._stdout;

    afterEach(() => {
        console_._stdout = stdout;
        process.env.NODE_ENV = nodeEnv;
        resetLoggerForTesting();
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));

    for (const production of [true, false]) {
        for (const level of ["debug", "info", "error", "verbose", "bogus"]) {
            it(`matches at level ${level} (production: ${production})`, async () => {
                process.env.NODE_ENV = production ? "production" : "test";
                const id = `${production}-${level}`;
                const lines: Array<string> = [];
                const records: Array<unknown> = [];
                console_._stdout = {
                    write: (text: string) => lines.push(text),
                };
                setLogSink((record) => records.push(record));
                const file = join(dir, "new", `${id}.log`);
                const log = createLogger("test:parity", { level, file });

                const expectedLines: Array<string> = [];
                const expectedRecords: Array<unknown> = [];
                const expectedFile = join(dir, "old", `${id}.log`);
                const reference = winstonLogger(
                    level,
                    production,
                    expectedFile,
                    expectedRecords,
                    expectedLines,
                );

                for (const [method, ...args] of CALLS) {
                    log[method](...(copyArgs(args) as [string]));
                    reference[method](...(copyArgs(args) as [string]));
                }

                const [actual, expected] = await Promise.all([
                    readLines(file, CALLS.length),
                    readLines(expectedFile, CALLS.length),
                ]);
                expect(actual.split("\n")).toEqual(expected.split("\n"));
                expect(records).toEqual(expectedRecords);
                expect(lines.map(maskTimes)).toEqual(
                    expectedLines.map(maskTimes),
                );
                expect(lines.length > 0).toBe(level !== "bogus");
            });
        }
    }

    it("prints the message of an error logged on its own", () => {
        // The one intended difference: winston printed "undefined" here.
        const lines: Array<string> = [];
        console_._stdout = { write: (text: string) => lines.push(text) };
        createLogger("test:parity").error(new Error("alone"));
        expect(lines[0]).toEndWith("test:parity alone\n");
    });

    it("does not write to the objects it is given", () => {
        console_._stdout = { write: () => true };
        const meta = { message: "hello", a: 1 };
        createLogger("test:parity").info(meta);
        createLogger("test:parity").info("text", meta);
        expect(meta).toEqual({ message: "hello", a: 1 });
    });
});
