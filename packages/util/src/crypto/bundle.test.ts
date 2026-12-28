/** Checks on the built file; `bun run build` first. */
import { describe, expect, it } from "bun:test";
import { crypto } from "../../dist/crypto/index.js";
import { crypto as source } from "./index.js";

describe("crypto bundle", () => {
    it("works without the Redis client that is stubbed out of it", async () => {
        const secret = crypto.deriveSecret("parent", "session");
        expect(secret).toBe(source.deriveSecret("parent", "session"));
        expect(crypto.randToken(32)).toHaveLength(32);
        const text = await Bun.file(
            new URL("../../dist/crypto/index.js", import.meta.url),
        ).text();
        expect(text.includes("Connection is closed.")).toBe(false);
    });
});
