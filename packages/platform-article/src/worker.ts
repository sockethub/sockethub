/** Extraction in a worker thread that is stopped at the job's deadline. */

import { Worker } from "node:worker_threads";
import type { ExtractedPage } from "./extract";

export interface WorkerInput {
    html: string;
    pageUrl: string;
    requestedUrl?: string;
}

export type WorkerReply =
    | { page: ExtractedPage }
    | { limit: string }
    | { error: string };

/** The worker's own file: TypeScript when run from source, else the build. */
const WORKER_URL = new URL(
    import.meta.url.endsWith(".ts")
        ? "./extract-worker.ts"
        : "./extract-worker.js",
    import.meta.url,
);

/**
 * Heap for one extraction. A page that needs more fails as too large
 * instead of exhausting the process; the largest real pages measured
 * needed well under a tenth of this.
 */
export const WORKER_HEAP_MB = 512;

export class ExtractionError extends Error {
    constructor(
        readonly kind: "timeout" | "too-large" | "failed",
        message: string,
    ) {
        super(message);
    }
}

/**
 * Extract `input.html` in a new worker thread. Rejects with an
 * {@link ExtractionError}: `timeout` when `deadline` passes first (the
 * worker is terminated), `too-large` for a page over the size limits or the
 * heap, and `failed` for anything the extractor throws.
 */
export function extractInWorker(
    input: WorkerInput,
    deadline: number,
): Promise<ExtractedPage> {
    return new Promise((resolve, reject) => {
        const worker = new Worker(WORKER_URL, {
            workerData: input,
            resourceLimits: { maxOldGenerationSizeMb: WORKER_HEAP_MB },
        });
        let done = false;
        const finish = (settle: () => void) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            worker.terminate().catch(() => {});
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
        worker.once("message", (reply: WorkerReply) =>
            finish(() => {
                if ("page" in reply) resolve(reply.page);
                else if ("limit" in reply) {
                    reject(new ExtractionError("too-large", reply.limit));
                } else reject(new ExtractionError("failed", reply.error));
            }),
        );
        worker.once("error", (err: Error & { code?: string }) =>
            finish(() =>
                reject(
                    err.code === "ERR_WORKER_OUT_OF_MEMORY"
                        ? new ExtractionError(
                              "too-large",
                              "page needs too much memory to extract",
                          )
                        : new ExtractionError("failed", err.message),
                ),
            ),
        );
        worker.once("exit", (code) =>
            finish(() =>
                reject(
                    new ExtractionError(
                        "failed",
                        `extraction stopped (exit code ${code})`,
                    ),
                ),
            ),
        );
    });
}
