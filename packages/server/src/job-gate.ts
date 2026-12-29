import type {
    JobDataDecrypted,
    JobHandler,
} from "@sockethub/data-layer/worker";

interface WaitingJob {
    job: JobDataDecrypted;
    start: () => void;
}

/**
 * Decides when each job of a persistent platform may start.
 *
 * Jobs start in the order they arrive. A job that may overlap runs together
 * with others like it, up to a limit. Any other job runs alone: it waits for
 * every earlier job to finish, and holds back every later one until it has
 * finished.
 */
export class JobGate {
    private readonly limit: number;
    private readonly mayOverlap: (job: JobDataDecrypted) => boolean;
    private readonly waiting: Array<WaitingJob> = [];
    private running = 0;
    private runningAlone = false;

    /**
     * @param limit most jobs to run at once.
     * @param mayOverlap asked when a job reaches the front of the line, and
     *   again after each job that finishes while it waits there.
     */
    constructor(limit: number, mayOverlap: (job: JobDataDecrypted) => boolean) {
        this.limit = limit;
        this.mayOverlap = mayOverlap;
    }

    wrap(handler: JobHandler): JobHandler {
        return async (job) => {
            await new Promise<void>((start) => {
                this.waiting.push({ job, start });
                this.startNext();
            });
            try {
                return await handler(job);
            } finally {
                this.running--;
                this.runningAlone = false;
                this.startNext();
            }
        };
    }

    private startNext(): void {
        while (
            this.waiting.length > 0 &&
            this.running < this.limit &&
            !this.runningAlone
        ) {
            const overlaps = this.mayOverlap(this.waiting[0].job);
            if (!overlaps && this.running > 0) {
                return;
            }
            this.running++;
            this.runningAlone = !overlaps;
            this.waiting.shift().start();
        }
    }
}
