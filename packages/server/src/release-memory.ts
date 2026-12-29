/**
 * Returns unused heap memory to the operating system.
 *
 * Loading modules leaves garbage behind that is as large as the code itself,
 * and V8 collects it only under allocation pressure or, once, some time after
 * the process goes quiet. A process that then sits idle holds that memory for
 * as long as it lives.
 */

import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";

type CollectGarbage = (options?: {
    type: "major";
    execution: "sync";
    flavor: "last-resort";
}) => void;

let collectGarbage: CollectGarbage | null | undefined;

// Only the "last-resort" flavor also returns the pages it empties. Before
// Node.js 22 any argument turns the call into a minor collection, and the
// call without one returns the pages.
const takesOptions = Number(process.versions.node.split(".")[0]) >= 22;

/**
 * Run one full garbage collection and give the freed pages back. Blocks the
 * event loop while it runs, about 10 ms for a small heap, so call it when the
 * process has nothing else to do. Does nothing on a runtime without `gc`.
 */
export function releaseMemory(): void {
    if (collectGarbage === undefined) {
        // `gc` exists only in contexts created after the flag is set. This
        // also works in a process that was not started with `--expose-gc`.
        setFlagsFromString("--expose-gc");
        collectGarbage = runInNewContext(
            "typeof gc === 'function' ? gc : null",
        ) as CollectGarbage | null;
    }
    if (takesOptions) {
        collectGarbage?.({
            type: "major",
            execution: "sync",
            flavor: "last-resort",
        });
    } else {
        collectGarbage?.();
    }
}

export interface MemoryReleaseOptions {
    /** How long after `start` the garbage of startup is released. */
    startupDelayMs?: number;
    /** How long after new activity memory is released again. */
    intervalMs?: number;
    release?: () => void;
}

/**
 * Releases memory shortly after startup, and then at most once per interval
 * while there is activity. The last release always follows the last activity,
 * so a process that goes quiet ends up small, and one that never goes quiet,
 * such as an account in a busy chat room, does not keep growing. Never releases
 * while a tracked job is running.
 */
export class MemoryRelease {
    private readonly startupDelayMs: number;
    private readonly intervalMs: number;
    private readonly release: () => void;
    private runningJobs = 0;
    /** The interval ended during a job; release as soon as none is running. */
    private overdue = false;
    private timer: NodeJS.Timeout | undefined;

    constructor(options: MemoryReleaseOptions = {}) {
        this.startupDelayMs = options.startupDelayMs ?? 1_000;
        this.intervalMs = options.intervalMs ?? 30_000;
        this.release = options.release ?? releaseMemory;
    }

    /** Call once startup work is done, except for what is still in flight. */
    start(): void {
        this.schedule(this.startupDelayMs);
    }

    /** Record activity other than a job. */
    touch(): void {
        this.schedule(this.intervalMs);
    }

    /** Wrap a job handler so that its jobs count as activity. */
    track<Args extends Array<unknown>, Result>(
        handler: (...args: Args) => Promise<Result>,
    ): (...args: Args) => Promise<Result> {
        return async (...args) => {
            this.runningJobs++;
            try {
                return await handler(...args);
            } finally {
                this.runningJobs--;
                if (this.overdue) {
                    this.releaseUnlessBusy();
                } else {
                    this.touch();
                }
            }
        };
    }

    private schedule(delayMs: number): void {
        if (this.timer) {
            return;
        }
        this.timer = setTimeout(() => {
            this.timer = undefined;
            this.releaseUnlessBusy();
        }, delayMs);
        this.timer.unref();
    }

    private releaseUnlessBusy(): void {
        this.overdue = this.runningJobs > 0;
        if (!this.overdue) {
            // Activity during a job may have started the next interval.
            clearTimeout(this.timer);
            this.timer = undefined;
            this.release();
        }
    }
}
