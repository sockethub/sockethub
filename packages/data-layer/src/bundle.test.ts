/** Checks on the built files; `bun run build` first. */
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import { Job, Scripts, Worker } from "bullmq";

const read = (file: string) =>
    Bun.file(join(import.meta.dir, "../dist", file)).text();

const matches = (text: string, pattern: RegExp): Array<string> =>
    [...text.matchAll(pattern)].map((match) => match[1]);

/** Every Redis script a method of BullMQ's `Scripts` runs, also indirectly. */
function scriptsRunBy(method: string, seen = new Set<string>()): Set<string> {
    const found = new Set<string>();
    const source = (Scripts.prototype as unknown as Record<string, unknown>)[
        method
    ];
    if (seen.has(method) || typeof source !== "function") return found;
    seen.add(method);
    const text = source.toString();
    for (const name of matches(text, /execCommand\(\w+, ["'](\w+)["']/g)) {
        found.add(name);
    }
    for (const called of matches(text, /this\.(\w+)\(/g)) {
        for (const name of scriptsRunBy(called, seen)) found.add(name);
    }
    return found;
}

describe("worker bundle", () => {
    it("has every script a worker or its job can run", async () => {
        const bundle = await read("worker.js");
        const methods = matches(
            `${Worker.toString()}${Job.toString()}`,
            /scripts\.(\w+)\(/g,
        ).filter((method) => method !== "addJob"); // Job.create, for queues
        const needed = new Set(methods.flatMap((m) => [...scriptsRunBy(m)]));

        expect([...needed]).toContain("moveToFinished");
        expect([...needed]).toContain("extendLocks");
        expect(needed.size).toBeGreaterThan(20);
        const missing = [...needed].filter(
            (name) => !bundle.includes(`name:"${name}",content,`),
        );
        expect(missing).toEqual([]);
    });

    it("leaves out the scripts of the queue side, which the root has", async () => {
        const script = 'name:"addStandardJob",content,';
        expect((await read("worker.js")).includes(script)).toBe(false);
        expect((await read("index.js")).includes(script)).toBe(true);
    });

    it("holds one copy of ioredis", async () => {
        const bundle = await read("worker.js");
        expect(matches(bundle, /(Connection is closed\.)/g)).toHaveLength(1);
    });

    it("does not import the schema validators", async () => {
        const { imports } = new Bun.Transpiler({ loader: "js" }).scan(
            await read("worker.js"),
        );
        const sockethub = imports
            .map(({ path }) => path)
            .filter((path) => path.startsWith("@sockethub/"));
        expect(new Set(sockethub)).toEqual(
            new Set(["@sockethub/logger", "@sockethub/util/crypto"]),
        );
    });
});
