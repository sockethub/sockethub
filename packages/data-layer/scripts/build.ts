/**
 * Builds the package as two bundles.
 *
 * `index` is the server's half and has everything. `worker` is loaded by every
 * platform process, so it is built on its own, without what only the server's
 * half uses. `credentials` is small and shared: both processes import it.
 */
import { basename } from "node:path";
import type { BunPlugin } from "bun";

const options = {
    outdir: "dist",
    target: "node",
    format: "esm",
    external: ["@sockethub/*"],
    // The TypeScript source of secure-store-redis. Its built file already
    // contains a second copy of ioredis.
    conditions: ["bun"],
    sourcemap: "external",
    // Names stay, so stack traces and error names remain readable.
    minify: { whitespace: true, syntax: true },
} as const;

/**
 * BullMQ loads a cron parser, and with it the luxon date library, for
 * repeating jobs. Sockethub has none, so the parser is loaded on first use.
 */
const lazyCronParser: BunPlugin = {
    name: "lazy-cron-parser",
    setup(build) {
        build.onResolve({ filter: /^cron-parser$/ }, ({ path, importer }) => ({
            path: Bun.resolveSync(path, importer),
            namespace: "lazy",
        }));
        build.onLoad({ filter: /.*/, namespace: "lazy" }, ({ path }) => ({
            contents: `exports.parseExpression = (...args) =>
                require(${JSON.stringify(path)}).parseExpression(...args);`,
            loader: "js",
        }));
    },
};

/**
 * The Redis scripts that add jobs, inspect or empty a queue, or schedule
 * repeating jobs. BullMQ defines every script on every connection, but only
 * `Queue`, `FlowProducer` and `JobScheduler` run these. Everything a `Worker`
 * or a job it is processing can call stays.
 */
const QUEUE_ONLY_SCRIPTS = [
    "addDelayedJob",
    "addJobScheduler",
    "addParentJob",
    "addPrioritizedJob",
    "addRepeatableJob",
    "addStandardJob",
    "cleanJobsInSet",
    "drain",
    "getCounts",
    "getCountsPerPriority",
    "getJobScheduler",
    "getMetrics",
    "getRanges",
    "moveJobsToWait",
    "obliterate",
    "paginate",
    "removeJobScheduler",
    "removeRepeatable",
    "updateJobScheduler",
    "updateRepeatableJobMillis",
];

const workerScriptsOnly: BunPlugin = {
    name: "worker-scripts-only",
    setup(build) {
        build.onLoad(
            { filter: /bullmq\/dist\/\w+\/scripts\/index\.js$/ },
            async ({ path }) => {
                let contents = await Bun.file(path).text();
                for (const script of QUEUE_ONLY_SCRIPTS) {
                    // One line per script: `...("./addDelayedJob-6")...`
                    const line = new RegExp(`^.*"\\./${script}-\\d+".*$`, "m");
                    if (!line.test(contents)) {
                        throw new Error(`BullMQ has no script ${script}`);
                    }
                    contents = contents.replace(line, "");
                }
                return { contents, loader: "js" };
            },
        );
    },
};

const builds = await Promise.all([
    Bun.build({
        ...options,
        entrypoints: ["src/index.ts", "src/credentials.ts"],
        splitting: true,
        plugins: [lazyCronParser],
    }),
    Bun.build({
        ...options,
        entrypoints: ["src/worker.ts"],
        plugins: [lazyCronParser, workerScriptsOnly],
    }),
]);

for (const { path, size, kind } of builds.flatMap(({ outputs }) => outputs)) {
    if (kind !== "sourcemap") {
        console.log(`${basename(path)} ${(size / 1024).toFixed(1)} KB`);
    }
}
