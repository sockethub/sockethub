/**
 * Extraction in a child process that is stopped at the job's deadline. Not a
 * worker thread: when a worker exhausts its heap, V8 can abort the whole
 * process (seen on Linux), taking the platform with it.
 */

import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ExtractedPage } from "./extract";

export interface WorkerInput {
    html: string;
    pageUrl: string;
    requestedUrl?: string;
    /** Largest markdown returned, in bytes. */
    maxBytes: number;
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

/** Characters of the child's stderr kept between reads. */
const STDERR_TAIL = 256;

/**
 * Extract `input.html` in a new child process. Rejects with an
 * {@link ExtractionError}: `timeout` when `deadline` passes first (the
 * child is killed), `too-large` for a page over the size limits or the
 * heap, and `failed` for anything the extractor throws.
 */
export function extractInWorker(
    input: WorkerInput,
    deadline: number,
): Promise<ExtractedPage> {
    return new Promise((resolve, reject) => {
        const child = fork(WORKER_PATH, [], {
            execArgv: [
                // `--input-type` applies to stdin or `--eval` code only; the
                // child runs a file and would fail to load with it. An
                // inspector port is the platform's own.
                ...process.execArgv.filter(
                    (arg) =>
                        !/^--(input-type|max-old-space-size|inspect)/.test(arg),
                ),
                // Bun has no such flag, and runs the unit tests only.
                ...(process.versions.bun
                    ? []
                    : [`--max-old-space-size=${WORKER_HEAP_MB}`]),
            ],
            stdio: ["ignore", "ignore", "pipe", "ipc"],
        });
        // V8 reports an exhausted heap on stderr, before a long stack trace.
        let stderr = "";
        let outOfMemory = false;
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (data: string) => {
            stderr += data;
            outOfMemory ||= /out of memory/i.test(stderr);
            stderr = stderr.slice(-STDERR_TAIL);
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
                              `extraction stopped (${signal ?? `exit code ${code}`})`,
                          ),
                ),
            ),
        );
        child.send(input);
    });
}
