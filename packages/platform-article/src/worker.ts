/**
 * Extraction in a child process that is stopped at the job's deadline. Not a
 * worker thread: when a worker exhausts its heap, V8 can abort the whole
 * process (seen on Linux), taking the platform with it.
 */

import { type ChildProcess, fork, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ExtractedPage } from "./extract";

export interface WorkerInput {
    html: string;
    pageUrl: string;
    requestedUrl?: string;
    /** Largest markdown returned, in bytes. */
    maxBytes: number;
}

/** What the child is sent: the input and when to stop. */
export interface ChildInput extends WorkerInput {
    deadline: number;
}

export type WorkerReply =
    | { page: ExtractedPage }
    | { limit: string }
    | { error: string };

/** The child's own file: TypeScript when run from source, else the build. */
const WORKER_PATH = fileURLToPath(
    new URL(
        import.meta.url.endsWith(".ts")
            ? "./extract-worker.ts"
            : "./extract-worker.js",
        import.meta.url,
    ),
);

/**
 * Heap for one extraction. A page that needs more fails as too large
 * instead of exhausting the platform. A 2.3 MB Wikipedia article, the
 * largest real page measured, needed between 64 and 128 MB.
 */
export const WORKER_HEAP_MB = 256;

export class ExtractionError extends Error {
    constructor(
        readonly kind: "timeout" | "too-large" | "failed",
        message: string,
    ) {
        super(message);
    }
}

/** Characters of the child's stderr kept for the log. */
const STDERR_HEAD = 1024;

/** Characters kept between reads, to find the out-of-memory message. */
const STDERR_TAIL = 256;

/**
 * The child, under Node with its heap limited. On a Unix system it is
 * started through `sh` with core dumps off: an exhausted heap aborts it,
 * and in a container that can write a core file the size of its memory.
 */
export function startChild(path: string): ChildProcess {
    const stdio = ["ignore", "ignore", "pipe", "ipc"] as const;
    // `--input-type` applies to stdin or `--eval` code only; the child runs
    // a file and would fail to load with it. An inspector port is the
    // platform's own.
    const execArgv = process.execArgv.filter(
        (arg) => !/^--(input-type|max-old-space-size|inspect)/.test(arg),
    );
    // Bun has no heap flag, and runs the unit tests only.
    if (process.versions.bun)
        return fork(path, [], { execArgv, stdio: [...stdio] });
    execArgv.push(`--max-old-space-size=${WORKER_HEAP_MB}`);
    if (process.platform === "win32") {
        return fork(path, [], { execArgv, stdio: [...stdio] });
    }
    return spawn(
        "/bin/sh",
        [
            "-c",
            'ulimit -c 0 2>/dev/null; exec "$0" "$@"',
            process.execPath,
            ...execArgv,
            path,
        ],
        { stdio: [...stdio] },
    );
}

/**
 * Extract `input.html` in a new child process. Rejects with an
 * {@link ExtractionError}: `timeout` when `deadline` passes first (the
 * child is killed), `too-large` for a page over the size limits or the
 * heap, and `failed` for anything the extractor throws.
 */
export function extractInWorker(
    input: WorkerInput,
    deadline: number,
    start: () => ChildProcess = () => startChild(WORKER_PATH),
): Promise<ExtractedPage> {
    return new Promise((resolve, reject) => {
        const child = start();
        // V8 reports an exhausted heap on stderr, before a long stack trace.
        // Anything else the child writes there, such as why it could not
        // start, is kept for the log.
        let head = "";
        let tail = "";
        let outOfMemory = false;
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (data: string) => {
            if (head.length < STDERR_HEAD) head += data.slice(0, STDERR_HEAD);
            tail += data;
            outOfMemory ||= /out of memory/i.test(tail);
            tail = tail.slice(-STDERR_TAIL);
        });
        let done = false;
        const finish = (settle: () => void) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            child.kill("SIGKILL");
            settle();
        };
        const timer = setTimeout(
            () =>
                finish(() =>
                    reject(
                        new ExtractionError(
                            "timeout",
                            "page not extracted in time",
                        ),
                    ),
                ),
            Math.max(0, deadline - Date.now()),
        );
        child.once("message", (reply: WorkerReply) =>
            finish(() => {
                if ("page" in reply) resolve(reply.page);
                else if ("limit" in reply) {
                    reject(new ExtractionError("too-large", reply.limit));
                } else reject(new ExtractionError("failed", reply.error));
            }),
        );
        child.once("error", (err) =>
            finish(() => reject(new ExtractionError("failed", err.message))),
        );
        // `close`, not `exit`: by then stderr has been read in full.
        child.once("close", (code, signal) =>
            finish(() =>
                reject(
                    outOfMemory
                        ? new ExtractionError(
                              "too-large",
                              "page needs too much memory to extract",
                          )
                        : new ExtractionError(
                              "failed",
                              `extraction stopped (${signal ?? `exit code ${code}`})${stderrNote(head)}`,
                          ),
                ),
            ),
        );
        // The child stops itself at the deadline too, should the platform
        // be stopped before it can.
        // Once started: a child that fails to start has no IPC channel, and
        // its `error` event settles the job.
        child.once("spawn", () =>
            child.send({ ...input, deadline } satisfies ChildInput),
        );
    });
}

function stderrNote(stderr: string): string {
    const text = stderr.slice(0, STDERR_HEAD).replace(/\s+/g, " ").trim();
    return text ? `: ${text}` : "";
}
