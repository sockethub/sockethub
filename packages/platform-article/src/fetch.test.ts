import { describe, expect, it } from "bun:test";
import { decodeHtml, isHtmlType } from "./fetch";

const latin1 = (text: string) => Uint8Array.from(text, (c) => c.charCodeAt(0));

describe("decodeHtml", () => {
    const page = (meta: string) => latin1(`<html><head>${meta}</head><body>café</body></html>`);

    it("uses the charset from Content-Type first", () => {
        expect(decodeHtml(page('<meta charset="utf-8">'), "text/html; charset=ISO-8859-1")).toContain("café");
    });

    it("then a <meta charset> or http-equiv in the first 1,024 bytes", () => {
        expect(decodeHtml(page('<meta charset="windows-1252">'), "text/html")).toContain("café");
        expect(
            decodeHtml(
                page('<meta http-equiv="Content-Type" content="text/html; charset=iso-8859-1">'),
                "text/html",
            ),
        ).toContain("café");
        const late = latin1(`<html><head>${" ".repeat(1100)}<meta charset="latin1"></head><body>café</body></html>`);
        expect(decodeHtml(late, "text/html")).not.toContain("café");
    });

    it("reads a page whose <meta> claims UTF-16, under any name, as UTF-8", () => {
        for (const label of ["utf-16", "UTF-16BE", "ucs-2", "unicode"]) {
            const utf8 = new TextEncoder().encode(
                `<html><head><meta charset="${label}"></head><body>café</body></html>`,
            );
            expect(decodeHtml(utf8, "text/html")).toContain("café");
        }
    });

    it("reads past a quoted > and an unsupported label", () => {
        expect(
            decodeHtml(page('<meta data-label="A > B" charset="windows-1252">'), "text/html"),
        ).toContain("café");
        expect(
            decodeHtml(
                page(`<meta data-label="${"x".repeat(600)}" charset="windows-1252">`),
                "text/html",
            ),
        ).toContain("café");
        expect(
            decodeHtml(page('<meta charset="unknown"><meta charset="windows-1252">'), "text/html"),
        ).toContain("café");
        expect(
            decodeHtml(
                page(
                    '<meta http-equiv="Content-Type" content="text/html; charset=bogus"><meta http-equiv="Content-Type" content="text/html; charset=windows-1252">',
                ),
                "text/html",
            ),
        ).toContain("café");
    });

    it("skips a commented-out declaration", () => {
        const utf8 = new TextEncoder().encode(
            '<html><head><!-- <meta charset="windows-1252"> --><meta charset="utf-8"></head><body>café</body></html>',
        );
        expect(decodeHtml(utf8, "text/html")).toContain("café");
        // Nor `charset=` inside another attribute or a non-Content-Type pragma.
        for (const decoy of [
            '<meta name="description" content="charset=windows-1252">',
            '<meta http-equiv="refresh" content="5; charset=windows-1252">',
        ]) {
            const page = new TextEncoder().encode(
                `<html><head>${decoy}<meta charset="utf-8"></head><body>café</body></html>`,
            );
            expect(decodeHtml(page, "text/html")).toContain("café");
        }
    });

    it("decodes by a byte order mark before any declaration", () => {
        const text = '<html><head><meta charset="windows-1252"></head><body>café</body></html>';
        const utf16 = (littleEndian: boolean) => {
            const bytes = new Uint8Array(2 + text.length * 2);
            const view = new DataView(bytes.buffer);
            view.setUint16(0, 0xfeff, littleEndian);
            for (let i = 0; i < text.length; i++) {
                view.setUint16(2 + i * 2, text.charCodeAt(i), littleEndian);
            }
            return bytes;
        };
        expect(decodeHtml(utf16(true), "text/html")).toBe(text);
        expect(decodeHtml(utf16(false), "text/html; charset=utf-8")).toBe(text);
        const utf8 = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(text)]);
        expect(decodeHtml(utf8, "text/html; charset=iso-8859-1")).toBe(text);
    });

    it("falls back to UTF-8, also for an unknown label", () => {
        const utf8 = new TextEncoder().encode("<p>café</p>");
        expect(decodeHtml(utf8, "text/html")).toBe("<p>café</p>");
        expect(decodeHtml(utf8, "text/html; charset=nonsense")).toBe("<p>café</p>");
    });
});

describe("isHtmlType", () => {
    it("accepts HTML and XHTML only", () => {
        expect(isHtmlType("text/html; charset=utf-8")).toBe(true);
        expect(isHtmlType("Application/XHTML+XML")).toBe(true);
        expect(isHtmlType("application/pdf")).toBe(false);
        expect(isHtmlType("")).toBe(false);
    });
});
