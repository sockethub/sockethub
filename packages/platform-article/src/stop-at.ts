/**
 * Lets an extraction child stop itself, so it does not outlive a platform
 * that was stopped before it could kill the child.
 */

import { Worker } from "node:worker_threads";

/** After the deadline, so the platform's own timeout is what is reported. */
const GRACE_MS = 1000;

/**
 * Kill this process `graceMs` after `deadline`, from a worker thread: a
 * timer on the main thread cannot fire while a synchronous extraction
 * holds it.
 */
export function stopAt(deadline: number, graceMs = GRACE_MS) {
    const delay = Math.max(0, deadline - Date.now()) + graceMs;
    new Worker(
        `setTimeout(() => process.kill(process.pid, "SIGKILL"), ${delay})`,
        { eval: true },
    ).unref();
}
