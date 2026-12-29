import { join } from "node:path";
import { describe, expect, it } from "bun:test";

describe("socket-only network guards", () => {
    it("checks addresses and creates a DNS lookup without loading undici", async () => {
        const script = `
            import { createRequire } from "node:module";
            import { isBlockedAddress, createGuardedLookup } from "./dist/net/index.js";
            const require = createRequire(import.meta.url);
            createGuardedLookup(false);
            if (!isBlockedAddress("127.0.0.1") || require.cache[require.resolve("undici")]) {
                throw new Error("expected the address guard without the HTTP client");
            }
        `;
        const proc = Bun.spawn(["node", "--input-type=module", "-e", script], {
            cwd: join(import.meta.dir, "../.."),
            stderr: "inherit",
        });
        expect(await proc.exited).toBe(0);
    });
});
