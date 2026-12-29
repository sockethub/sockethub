import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import loadPlatforms from "./load-platforms.js";

async function withPlatform(
    source: string,
    check: (path: string) => Promise<void>,
) {
    const dir = mkdtempSync(join(tmpdir(), "sockethub-discovery-"));
    try {
        const path = join(dir, "fixture.mjs");
        writeFileSync(path, source);
        await check(path);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
}

describe("platform discovery", () => {
    it("reads metadata in a separate process without the server environment", async () => {
        await withPlatform(
            `
            export default class Fixture {
                config = { persist: false, separate: process.pid !== ${process.pid}, inherited: Boolean(process.env.PATH) };
                schema = {
                    name: "fixture", version: "1.2.3", contextVersion: "1", schemaVersion: "1",
                    contextUrl: "https://sockethub.org/ns/context/platform/fixture/v1.jsonld",
                    messages: { properties: { type: { enum: ["echo"] } } }
                };
            }
        `,
            async (path) => {
                const result = await loadPlatforms([
                    path,
                    "@sockethub/platform-dummy",
                ]);
                expect(result.get("fixture")?.config).toMatchObject({
                    separate: true,
                    inherited: false,
                });
                expect(result.get("dummy")?.types).toContain("echo");
            },
        );
    });
    it("forwards module errors", async () => {
        await withPlatform(
            'throw new Error("fixture load failed")',
            async (path) => {
                await expect(loadPlatforms([path])).rejects.toThrow(
                    "fixture load failed",
                );
            },
        );
    });
    it("ignores messages a platform sends itself", async () => {
        await withPlatform(
            `process.send?.("ready"); process.send?.(null); process.send?.({ error: "mine" });
            throw new Error("the real reply")`,
            async (path) => {
                await expect(loadPlatforms([path])).rejects.toThrow(
                    "the real reply",
                );
            },
        );
    });
    it("rejects an unexpected exit", async () => {
        await withPlatform(
            "if (process.send) process.exit(2)",
            async (path) => {
                await expect(loadPlatforms([path])).rejects.toThrow(
                    "Platform discovery exited unexpectedly",
                );
            },
        );
    });
    it("keeps platform validation diagnostics", async () => {
        await withPlatform(
            "export default class { schema = {}; }",
            async (path) => {
                await expect(loadPlatforms([path])).rejects.toThrow(
                    `${path} platform schema failed to validate:`,
                );
            },
        );
    });
});
