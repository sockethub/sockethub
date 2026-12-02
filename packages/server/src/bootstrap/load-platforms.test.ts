import { describe, expect, it } from "bun:test";
import loadPlatforms from "./load-platforms.js";

function fakePlatform(schema: { version: string; apiVersion?: number }) {
    return class FakePlatform {
        get config() {
            return {};
        }

        get schema() {
            return {
                name: "burgundy",
                contextUrl:
                    "https://sockethub.org/ns/context/platform/burgundy/v1.jsonld",
                contextVersion: "1",
                schemaVersion: "1",
                messages: {},
                ...schema,
            };
        }
    };
}

async function loadedApiVersion(schema: {
    version: string;
    apiVersion?: number;
}) {
    const platforms = await loadPlatforms(["burgundy"], async () =>
        fakePlatform(schema),
    );
    return platforms.get("burgundy")?.apiVersion;
}

describe("loadPlatforms apiVersion", () => {
    it("uses the apiVersion the platform declares, not its package version", async () => {
        expect(
            await loadedApiVersion({ version: "5.0.0-beta.8", apiVersion: 4 }),
        ).toBe(4);
        expect(await loadedApiVersion({ version: "5.1.0", apiVersion: 0 })).toBe(
            0,
        );
    });

    it("falls back to the version's major when none is declared", async () => {
        expect(await loadedApiVersion({ version: "2.3.0" })).toBe(2);
    });

    it("rejects an apiVersion that is not a non-negative safe integer", async () => {
        for (const apiVersion of [-1, 1.5, 2 ** 53]) {
            await expect(
                loadedApiVersion({ version: "1.0.0", apiVersion }),
            ).rejects.toThrow();
        }
    });
});
