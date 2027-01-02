import { describe, expect, it } from "bun:test";
import {
    decodeHtml,
    MetadataTooLargeError,
    readCappedBytes,
    readCappedJson,
    readCappedText,
} from "./body";

describe("metadata response cap", () => {
    it("reads a body up to the limit", async () => {
        const body = new Blob(["hello world"]).stream();
        expect(await readCappedText({ body }, 11)).toEqual("hello world");
    });

    it("stops reading a body that decompresses past the limit", async () => {
        const wire = Bun.gzipSync(new Uint8Array(10_000));
        expect(wire.length).toBeLessThan(100);
        const body = new Blob([wire])
            .stream()
            .pipeThrough(new DecompressionStream("gzip"));
        await expect(readCappedBytes({ body }, 1_000)).rejects.toBeInstanceOf(
            MetadataTooLargeError,
        );
    });

    it("rejects a decoded JSON payload larger than the limit", async () => {
        const body = new Blob([`{"n":"${"a".repeat(50)}"}`]).stream();
        await expect(readCappedJson({ body }, 16)).rejects.toBeInstanceOf(
            MetadataTooLargeError,
        );
    });

    it("decodes a declared windows-1252 charset", () => {
        const bytes = Uint8Array.from([0x93, 0x68, 0x69, 0x94]);
        expect(decodeHtml(bytes, "text/html; charset=windows-1252")).toEqual(
            "\u201Chi\u201D",
        );
    });
});
