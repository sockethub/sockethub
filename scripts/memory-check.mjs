#!/usr/bin/env node
/**
 * Measures the memory of the built server and of every platform process, and
 * compares it with `memory-budget.json`.
 *
 * The figure is private memory: what one more process adds to the machine.
 * RSS is printed too, but it counts pages shared between processes (mostly the
 * node binary) once per process.
 *
 *   node scripts/memory-check.mjs                  measure and print
 *   node scripts/memory-check.mjs irc main         measure only these
 *   node scripts/memory-check.mjs --check          fail when over budget
 *   node scripts/memory-check.mjs --update         write new budgets
 *
 * Needs `bun run build` first and a Redis server (REDIS_URL). Budgets are for
 * Linux with the Node.js version CI uses; other systems give other numbers.
 */
import { execFileSync, fork, spawn } from "node:child_process";
import {
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(ROOT, "packages/server/dist");
const BUDGET_FILE = join(ROOT, "memory-budget.json");
const REDIS_URL = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const RUNS = 3;
const PARALLEL = 4;
const START_TIMEOUT_MS = 20_000;
/** Idle time before reading, so startup garbage is not counted. */
const SETTLE_MS = 3_000;
/** Added to a measurement when writing a budget, to absorb run-to-run noise. */
const HEADROOM_MIB = 2;

/** Killed on exit, so a failed run leaves nothing behind. */
const children = new Set();
process.on("exit", () => {
    for (const child of children) child.kill("SIGKILL");
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const median = (values) =>
    values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];

/** Private memory and RSS of a process, in MiB. */
export function readMemory(pid) {
    if (process.platform === "linux") {
        const text = readFileSync(`/proc/${pid}/smaps_rollup`, "utf8");
        const kib = (name) =>
            Number(text.match(new RegExp(`^${name}:\\s+(\\d+)`, "m"))[1]);
        return {
            // Not Private_Clean: those are file pages the kernel can drop, and
            // they count as private only while no other node process runs.
            private: kib("Private_Dirty") / 1024,
            rss: kib("Rss") / 1024,
        };
    }
    if (process.platform === "darwin") {
        const run = (cmd, ...args) =>
            execFileSync(cmd, args, { encoding: "utf8" });
        const [, size, unit] = run("footprint", "-p", String(pid)).match(
            /Footprint: ([\d.]+) (KB|MB|GB)/,
        );
        return {
            private: Number(size) * { KB: 1 / 1024, MB: 1, GB: 1024 }[unit],
            rss: Number(run("ps", "-o", "rss=", "-p", String(pid))) / 1024,
        };
    }
    throw new Error(`cannot measure memory on ${process.platform}`);
}

/** Read a budget file, rejecting anything but positive numbers. */
export function parseBudgets(text) {
    const budgets = JSON.parse(text);
    if (!budgets || typeof budgets !== "object" || Array.isArray(budgets)) {
        throw new Error("the budgets are not an object");
    }
    for (const [name, budget] of Object.entries(budgets)) {
        if (!Number.isFinite(budget) || budget <= 0) {
            throw new Error(`the budget of ${name} is not a positive number`);
        }
    }
    return budgets;
}

/** Resolves when `ready` does; rejects with the output if the child exits. */
async function measureWhenReady(name, child, ready) {
    children.add(child);
    let output = "";
    child.stdout.on("data", (data) => {
        output += data;
    });
    child.stderr.on("data", (data) => {
        output += data;
    });
    let timer;
    const failed = new Promise((_, reject) => {
        child.once("error", reject);
        child.once("exit", (code) =>
            reject(new Error(`${name} exited (${code}):\n${output}`)),
        );
        timer = setTimeout(
            () => reject(new Error(`${name} did not start:\n${output}`)),
            START_TIMEOUT_MS,
        );
    });
    try {
        await Promise.race([ready(() => output), failed]);
        await Promise.race([sleep(SETTLE_MS), failed]);
        return readMemory(child.pid);
    } finally {
        clearTimeout(timer);
        failed.catch(() => {});
        child.kill("SIGKILL");
        children.delete(child);
    }
}

/** Whether the platform runs one process per account. */
async function isPerAccount(name) {
    const url = import.meta.resolve(
        join(ROOT, `packages/platform-${name}/dist/index.js`),
    );
    const child = fork(join(DIST, "platform-discovery.js"), {
        env: {},
        stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    children.add(child);
    child.send(url);
    let timer;
    const reply = await new Promise((resolve, reject) => {
        const fail = () => reject(new Error(`cannot load ${name}`));
        timer = setTimeout(fail, START_TIMEOUT_MS);
        child.once("exit", fail);
        child.on("message", (message) => {
            if (message?.discovered === url) resolve(message);
        });
    }).finally(() => {
        clearTimeout(timer);
        child.kill("SIGKILL");
        children.delete(child);
    });
    if (reply.error) throw new Error(`cannot load ${name}: ${reply.error}`);
    return reply.config.persist === true;
}

async function measurePlatform(name, run) {
    const { platformProcessEnv } = await import(
        join(DIST, "platform-process.js")
    );
    const processEnv = platformProcessEnv(await isPerAccount(name));
    const id = `memcheck-${process.pid}-${name}-${run}`;
    const child = fork(join(DIST, "platform.js"), [id, name, id], {
        // Only what PlatformInstance forwards, so the environment matches.
        env: {
            REDIS_URL,
            LOG_LEVEL: "info",
            SOCKETHUB_PLATFORM_CHILD: "1",
            SOCKETHUB_QUEUE_INSTANCE_ID: id,
            ...processEnv,
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    return measureWhenReady(name, child, async (output) => {
        while (!output().includes("platform handler loaded")) {
            await sleep(50);
        }
        child.send([
            "secrets",
            { parentSecret1: "a".repeat(16), parentSecret2: "b".repeat(16) },
        ]);
        while (!output().includes("listening on the queue")) {
            await sleep(50);
        }
    });
}

async function freePort() {
    const server = createServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    await new Promise((resolve) => server.close(resolve));
    return port;
}

async function measureServer(platforms) {
    const cwd = mkdtempSync(join(tmpdir(), "sockethub-memory-"));
    const port = await freePort();
    writeFileSync(
        join(cwd, "sockethub.config.json"),
        JSON.stringify({
            examples: false,
            platforms: platforms.map((name) => `@sockethub/platform-${name}`),
        }),
    );
    const env = { ...process.env, REDIS_URL, PORT: String(port) };
    delete env.SOCKETHUB_CONFIG;
    const child = spawn(
        process.execPath,
        [join(ROOT, "packages/sockethub/bin/sockethub"), "--host", "127.0.0.1"],
        { cwd, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
        return await measureWhenReady("main", child, async () => {
            const url = `http://127.0.0.1:${port}/health`;
            while (!(await fetch(url).catch(() => undefined))?.ok) {
                await sleep(100);
            }
        });
    } finally {
        rmSync(cwd, { recursive: true, force: true });
    }
}

async function measureAll(names, platforms) {
    const samples = new Map(names.map((name) => [name, []]));
    // One server at a time: servers that start together on one Redis can take
    // each other's job when they test the queue, and then never get ready.
    let server = Promise.resolve();
    const nextServer = () => {
        server = server.then(() => measureServer(platforms));
        return server;
    };
    const queue = [];
    for (let run = 0; run < RUNS; run++) {
        for (const name of names) queue.push([name, run]);
    }
    const next = async () => {
        for (let item = queue.shift(); item; item = queue.shift()) {
            const [name, run] = item;
            samples
                .get(name)
                .push(
                    name === "main"
                        ? await nextServer()
                        : await measurePlatform(name, run),
                );
        }
    };
    await Promise.all(Array.from({ length: PARALLEL }, next));
    return new Map(
        [...samples].map(([name, runs]) => [
            name,
            {
                private: median(runs.map((run) => run.private)),
                rss: median(runs.map((run) => run.rss)),
            },
        ]),
    );
}

async function main() {
    const args = process.argv.slice(2);
    const check = args.includes("--check");
    const update = args.includes("--update");
    const platforms = readdirSync(join(ROOT, "packages"))
        .filter((dir) => dir.startsWith("platform-"))
        .map((dir) => dir.slice("platform-".length));
    const wanted = args.filter((arg) => !arg.startsWith("--"));
    const names = wanted.length > 0 ? wanted : ["main", ...platforms];
    const budgets =
        check || update
            ? parseBudgets(readFileSync(BUDGET_FILE, "utf8"))
            : undefined;

    const results = await measureAll(names, platforms);
    let failed = false;
    console.log(
        `private MiB (RSS), median of ${RUNS}, node ${process.version}`,
    );
    for (const [name, { private: used, rss }] of results) {
        const budget = budgets?.[name];
        let note = "";
        if (check && !(used <= budget)) {
            failed = true;
            note =
                budget === undefined
                    ? "  NO BUDGET"
                    : `  OVER BUDGET (${budget})`;
        } else if (check) {
            note = `  ok (budget ${budget})`;
        }
        console.log(
            `${name.padEnd(12)} ${used.toFixed(1).padStart(6)} (${rss.toFixed(0)})${note}`,
        );
        if (update) budgets[name] = Math.ceil(used + HEADROOM_MIB);
    }
    if (update) {
        writeFileSync(BUDGET_FILE, `${JSON.stringify(budgets, null, 4)}\n`);
    }
    if (failed) {
        console.error(
            "\nMemory use is over budget. Reduce it, or raise the value in memory-budget.json and ask a maintainer to approve the increase.",
        );
        process.exitCode = 1;
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    await main();
}
