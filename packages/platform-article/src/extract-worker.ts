/**
 * Runs one extraction in a child process, so a slow page cannot hold up
 * other jobs or the heartbeat, can be stopped at the deadline, and cannot
 * take the platform down when it exhausts the heap.
 */

import { extractPage, PageLimitError } from "./extract";
import { stopAt } from "./stop-at";
import type { ChildInput, WorkerInput, WorkerReply } from "./worker";

function extract({
    html,
    pageUrl,
    requestedUrl,
    maxBytes,
}: WorkerInput): WorkerReply {
    try {
        const page = extractPage(html, pageUrl, requestedUrl);
        // Checked here, so an oversized result is never copied to the platform.
        return page.article &&
            Buffer.byteLength(page.article.content) > maxBytes
            ? { limit: `article text is larger than ${maxBytes} bytes` }
            : { page };
    } catch (err) {
        return err instanceof PageLimitError
            ? { limit: err.message }
            : { error: err instanceof Error ? err.message : String(err) };
    }
}

process.once("message", (message) => {
    const { deadline, ...input } = message as ChildInput;
    // Also stops a child whose platform was stopped before it could.
    stopAt(deadline);
    process.send?.(extract(input), () => process.exit(0));
});
