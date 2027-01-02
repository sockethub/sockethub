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

    it("guesses the charset of a page that declares none", () => {
        // "日本語のページです。今日はいい天気ですね。" in Shift_JIS.
        const bytes = Buffer.from(
            "93fa967b8cea82cc83798357815b82c582b78142" +
                "8da193fa82cd82a282a293568b4382c582b782cb8142",
            "hex",
        );
        expect(decodeHtml(bytes, "text/html")).toContain("今日はいい天気");
        expect(decodeHtml(bytes, "text/html; charset=cp932")).toContain(
            "今日はいい天気",
        );
    });

    it("prefers the charset a page declares over its Content-Type", () => {
        const bytes = new TextEncoder().encode('<meta charset="utf-8">é');
        expect(decodeHtml(bytes, "text/html; charset=iso-8859-1")).toContain(
            "é",
        );
    });

    it("decodes a declared windows-1252 charset", () => {
        const bytes = Uint8Array.from([0x93, 0x68, 0x69, 0x94]);
        expect(decodeHtml(bytes, "text/html; charset=windows-1252")).toEqual(
            "\u201Chi\u201D",
        );
    });
});
