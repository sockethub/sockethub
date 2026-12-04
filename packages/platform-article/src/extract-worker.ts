/**
 * Runs one extraction off the platform's main thread, so a slow page cannot
 * hold up other jobs or the heartbeat, and can be stopped at the deadline.
 */

import { parentPort, workerData } from "node:worker_threads";
import { extractPage, PageLimitError } from "./extract";
import type { WorkerInput, WorkerReply } from "./worker";

const { html, pageUrl, requestedUrl, maxBytes } = workerData as WorkerInput;
let reply: WorkerReply;
try {
    const page = extractPage(html, pageUrl, requestedUrl);
    // Checked here, so an oversized result is never copied to the platform.
    reply =
        page.article && Buffer.byteLength(page.article.content) > maxBytes
            ? { limit: `article text is larger than ${maxBytes} bytes` }
            : { page };
} catch (err) {
    reply =
        err instanceof PageLimitError
            ? { limit: err.message }
            : { error: err instanceof Error ? err.message : String(err) };
}
parentPort?.postMessage(reply);
