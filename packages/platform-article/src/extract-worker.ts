/**
 * Runs one extraction off the platform's main thread, so a slow page cannot
 * hold up other jobs or the heartbeat, and can be stopped at the deadline.
 */

import { parentPort, workerData } from "node:worker_threads";
import { extractPage, PageLimitError } from "./extract";
import type { WorkerInput, WorkerReply } from "./worker";

const { html, pageUrl, requestedUrl } = workerData as WorkerInput;
let reply: WorkerReply;
try {
    reply = { page: extractPage(html, pageUrl, requestedUrl) };
} catch (err) {
    reply =
        err instanceof PageLimitError
            ? { limit: err.message }
            : { error: err instanceof Error ? err.message : String(err) };
}
parentPort?.postMessage(reply);
