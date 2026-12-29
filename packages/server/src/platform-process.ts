/**
 * How platform child processes are started. Built as its own file so that
 * `scripts/memory-check.mjs` starts platforms exactly as the server does.
 */

/**
 * Environment that keeps a platform process small. The V8 limit is in here
 * rather than in `execArgv`, so that `fork` still hands down the server's own
 * command line options, which take precedence over NODE_OPTIONS.
 *
 * A process that serves one account handles little traffic, and there may be
 * many of them, so memory counts for more than speed. A process that every
 * session shares only gets a limit that costs no measurable CPU time.
 */
export function platformProcessEnv(
    perAccount: boolean,
): Record<string, string> {
    if (!perAccount) {
        // Space for new objects: 4 MiB per half instead of 16. Large objects,
        // such as a downloaded image, are not kept there.
        return { NODE_OPTIONS: "--max-semi-space-size=4" };
    }
    return {
        NODE_OPTIONS: "--max-semi-space-size=1",
        // glibc only: one heap instead of one per thread, and give freed
        // blocks back sooner. Network buffers are 16 KiB and up; freed inside
        // the heap, they would stay with the process. Other C libraries
        // ignore these.
        MALLOC_ARENA_MAX: "1",
        MALLOC_TRIM_THRESHOLD_: "65536",
        MALLOC_MMAP_THRESHOLD_: "16384",
    };
}
