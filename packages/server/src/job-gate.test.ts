import { describe, expect, it } from "bun:test";
import type { JobDataDecrypted } from "@sockethub/data-layer/worker";
import { JobGate } from "./job-gate.js";

const tick = () => new Promise((resolve) => setImmediate(resolve));

function setup(limit: number, mayOverlap?: (type: string) => boolean) {
    const started: Array<string> = [];
    const jobs = new Map<string, PromiseWithResolvers<undefined>>();
    const gate = new JobGate(limit, ({ msg }) =>
        mayOverlap ? mayOverlap(msg.type) : msg.type === "send",
    );
    const handler = gate.wrap((job) => {
        started.push(job.title);
        return jobs.get(job.title).promise;
    });
    /** Add a job named by its type and a number, such as "send 1". */
    const add = (title: string) => {
        jobs.set(title, Promise.withResolvers());
        const [type] = title.split(" ");
        return handler({ title, msg: { type } } as JobDataDecrypted);
    };
    const finish = async (title: string) => {
        jobs.get(title).resolve(undefined);
        await tick();
    };
    return { add, finish, jobs, started };
}

describe("JobGate", () => {
    it("overlaps sends up to the limit, in order", async () => {
        const { add, finish, started } = setup(2);
        for (const title of ["send 1", "send 2", "send 3", "send 4"]) {
            void add(title);
        }
        await tick();
        expect(started).toEqual(["send 1", "send 2"]);
        await finish("send 2");
        expect(started).toEqual(["send 1", "send 2", "send 3"]);
        await finish("send 1");
        expect(started).toEqual(["send 1", "send 2", "send 3", "send 4"]);
    });

    it("runs any other job alone, without letting a later send pass it", async () => {
        const { add, finish, started } = setup(5);
        for (const title of ["send 1", "send 2", "join 3", "send 4"]) {
            void add(title);
        }
        await tick();
        expect(started).toEqual(["send 1", "send 2"]);
        await finish("send 1");
        expect(started).toEqual(["send 1", "send 2"]);
        await finish("send 2");
        expect(started).toEqual(["send 1", "send 2", "join 3"]);
        await finish("join 3");
        expect(started).toEqual(["send 1", "send 2", "join 3", "send 4"]);
    });

    it("moves on after a job that fails", async () => {
        const { add, jobs, started } = setup(5);
        const update = add("update 1");
        void add("send 2");
        jobs.get("update 1").reject(new Error("nick in use"));
        await expect(update).rejects.toThrow("nick in use");
        await tick();
        expect(started).toEqual(["update 1", "send 2"]);
    });

    it("asks again whether a waiting job may overlap", async () => {
        let pause = false;
        const { add, finish, started } = setup(5, () => !pause);
        void add("send 1");
        void add("send 2");
        pause = true;
        void add("send 3");
        void add("send 4");
        await finish("send 1");
        expect(started).toEqual(["send 1", "send 2"]);
        pause = false;
        await finish("send 2");
        expect(started).toEqual(["send 1", "send 2", "send 3", "send 4"]);
    });
});
