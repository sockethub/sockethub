import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { MemoryRelease, releaseMemory } from "./release-memory.js";

const STARTUP_MS = 20;
const INTERVAL_MS = 40;

function setup() {
    const state = { releases: 0 };
    const memory = new MemoryRelease({
        startupDelayMs: STARTUP_MS,
        intervalMs: INTERVAL_MS,
        release: () => {
            state.releases++;
        },
    });
    return { memory, state };
}

describe("MemoryRelease", () => {
    it("releases once after startup and then stays quiet", async () => {
        const { memory, state } = setup();
        memory.start();
        expect(state.releases).toBe(0);
        await Bun.sleep(STARTUP_MS + INTERVAL_MS * 3);
        expect(state.releases).toBe(1);
    });

    it("does not release while a job is running", async () => {
        const { memory, state } = setup();
        const jobs = [Promise.withResolvers(), Promise.withResolvers()];
        const run = memory.track((index: number) => jobs[index].promise);
        memory.start();
        const results = [run(0), run(1)];
        memory.touch();
        await Bun.sleep(INTERVAL_MS * 2);
        jobs[0].resolve("first");
        await Bun.sleep(INTERVAL_MS * 2);
        expect(state.releases).toBe(0);

        jobs[1].resolve("second");
        expect(await Promise.all(results)).toEqual(["first", "second"]);
        await Bun.sleep(INTERVAL_MS * 3);
        expect(state.releases).toBe(1);
    });

    it("releases once for activity during a job that outlasts the interval", async () => {
        const { memory, state } = setup();
        const job = Promise.withResolvers();
        const run = memory.track(() => job.promise);
        memory.touch();
        const result = run();
        await Bun.sleep(INTERVAL_MS * 1.5);
        memory.touch();
        job.resolve(undefined);
        await result;
        await Bun.sleep(INTERVAL_MS * 3);
        expect(state.releases).toBe(1);
    });

    it("passes on a job's failure and still counts it as finished", async () => {
        const { memory, state } = setup();
        const run = memory.track(async () => {
            throw new Error("job failed");
        });
        await expect(run()).rejects.toThrow("job failed");
        await Bun.sleep(INTERVAL_MS * 3);
        expect(state.releases).toBe(1);
    });

    it("keeps releasing during activity that never stops", async () => {
        const { memory, state } = setup();
        const stop = Date.now() + INTERVAL_MS * 5;
        while (Date.now() < stop) {
            memory.touch();
            await Bun.sleep(INTERVAL_MS / 8);
        }
        expect(state.releases).toBeGreaterThanOrEqual(2);
        expect(state.releases).toBeLessThanOrEqual(5);

        // One more follows the last activity, and then nothing.
        await Bun.sleep(INTERVAL_MS * 2);
        const { releases } = state;
        await Bun.sleep(INTERVAL_MS * 3);
        expect(state.releases).toBe(releases);
    });
});

describe("releaseMemory", () => {
    it("does nothing harmful on a runtime without gc", () => {
        expect(() => releaseMemory()).not.toThrow();
        expect(() => releaseMemory()).not.toThrow();
    });

    it("collects old garbage on Node.js", () => {
        const source = new Bun.Transpiler({ loader: "ts" }).transformSync(
            readFileSync(new URL("./release-memory.ts", import.meta.url), "utf8"),
        );
        const script = `${source}
            let object = { kept: [] };
            const ref = new WeakRef(object);
            // Enough garbage for several minor collections: they move the
            // object to the old generation, which only a full one empties.
            for (let i = 0; i < 2_000_000; i++) object.kept = [i, {}, {}];
            object = undefined;
            await new Promise((resolve) => setTimeout(resolve, 10));
            const before = ref.deref() !== undefined;
            await new Promise((resolve) => setTimeout(resolve, 10));
            releaseMemory();
            console.log(before, ref.deref() === undefined);
        `;
        const { stdout, stderr } = spawnSync(
            "node",
            ["--input-type=module", "-e", script],
            { encoding: "utf8", timeout: 10_000 },
        );
        expect(stdout.trim(), stderr).toBe("true true");
    });
});
