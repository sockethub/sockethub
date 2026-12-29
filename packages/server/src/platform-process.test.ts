import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { platformProcessEnv } from "./platform-process.js";

describe("platformProcessEnv", () => {
    it("limits memory most for a process that serves one account", () => {
        const perAccount = platformProcessEnv(true);
        expect(perAccount.NODE_OPTIONS).toBe("--max-semi-space-size=1");
        expect(perAccount.MALLOC_ARENA_MAX).toBe("1");
        expect(platformProcessEnv(false)).toEqual({
            NODE_OPTIONS: "--max-semi-space-size=4",
        });
    });

    it("uses only options that Node.js accepts", () => {
        for (const perAccount of [true, false]) {
            const { status } = spawnSync("node", ["-e", "0"], {
                env: { ...process.env, ...platformProcessEnv(perAccount) },
            });
            expect(status).toBe(0);
        }
    });
});
