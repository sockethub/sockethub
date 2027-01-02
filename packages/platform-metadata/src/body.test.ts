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

    it("skips declarations that are not the page's charset", () => {
        for (const decoy of [
            '<!-- <meta charset="windows-1252"> -->',
            '<meta name="description" content="about charset=windows-1252">',
            '<meta charset="bogus">',
            '<meta charset="utf-16">',
        ]) {
            const bytes = new TextEncoder().encode(
                `${decoy}<meta charset="utf-8"><title>é</title>`,
            );
            expect(decodeHtml(bytes)).toContain("<title>é</title>");
        }
    });

    it("lets a byte order mark outrank any declaration", () => {
        const latin = "text/html; charset=windows-1252";
        const utf8 = new TextEncoder().encode(
            '\ufeff<meta charset="windows-1252"><title>é</title>',
        );
        expect(decodeHtml(utf8, latin)).toContain("<title>é</title>");
        const utf16 = Buffer.from("\ufeff<title>é</title>", "utf16le");
        expect(decodeHtml(utf16, latin)).toContain("<title>é</title>");
    });

    it("guesses rather than trust Content-Type over an unknown meta charset", () => {
        const bytes = Buffer.concat([
            Buffer.from('<meta charset="cp932">'),
            Buffer.from("8da193fa82cd82a282a293568b4382c582b782cb8142", "hex"),
        ]);
        expect(decodeHtml(bytes, "text/html; charset=utf-8")).toContain(
            "今日はいい天気",
        );
    });

    it("decodes a declared windows-1252 charset", () => {
        const bytes = Uint8Array.from([0x93, 0x68, 0x69, 0x94]);
        expect(decodeHtml(bytes, "text/html; charset=windows-1252")).toEqual(
            "\u201Chi\u201D",
        );
    });
});
