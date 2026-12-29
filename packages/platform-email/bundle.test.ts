import { describe, expect, it } from "bun:test";
import { join } from "node:path";

describe("platform bundles", () => {
    it("keeps the schema compiler and direct Undici ESM imports out of platform bundles", async () => {
        const scanner = new Bun.Transpiler({ loader: "js" });
        for (const platform of [
            "irc",
            "xmpp",
            "email",
            "caldav",
            "carddav",
            "feeds",
            "article",
            "metadata",
            "media",
            "webpush",
        ]) {
            const file = join(
                import.meta.dir,
                `../platform-${platform}/dist/index.js`,
            );
            const entries = scanner.scanImports(await Bun.file(file).text());
            const imports = entries.map((item) => item.path);
            expect(imports).not.toContain("undici");
            expect(imports).not.toContain("ajv");
            if (platform === "email") {
                expect(
                    entries.some((item) => item.kind === "dynamic-import"),
                ).toBeTrue();
            }
            expect(imports).not.toContain("@sockethub/schemas");
        }
    });

    it("omits disabled features and shares the installed iconv-lite tables", async () => {
        const { sources } = (await Bun.file(
            join(import.meta.dir, "dist/index.js.map"),
        ).json()) as { sources: string[] };
        const dependencies = sources.filter((path) =>
            path.includes("/node_modules/"),
        );
        expect(
            dependencies.filter((path) =>
                path.endsWith("/iconv-lite/lib/index.js"),
            ),
        ).toHaveLength(1);
        for (const pkg of ["socks", "pino", "linkify-it", "html-to-text"]) {
            expect(
                dependencies.some((path) =>
                    path.includes(`/node_modules/${pkg}/`),
                ),
            ).toBeFalse();
        }
    });

    it("preserves charsets, HTML and References with the bundled mail parser", async () => {
        const script = `
            import Email from "./dist/index.js";
            import assert from "node:assert/strict";
            const email = new Email({ log: console });
            const cases = [
                ["iso-2022-jp", "1b2442467c4b5c386c1b2842", "日本語"],
                ["shift_jis", "93fa967b8cea", "日本語"],
                ["gbk", "d6d0cec4", "中文"],
                ["big5", "a4a4a4e5", "中文"],
                ["euc-kr", "c7d1b1b9beee", "한국어"],
                ["windows-1252", "80", "€"],
            ];
            const html = "<p>See https://example.test/ &amp; more</p>";
            const messages = cases.map(([charset, hex]) => ({
                type: "text/plain", charset, data: Buffer.from(hex, "hex")
            }));
            messages.push({ type: "text/html", charset: "utf-8", data: Buffer.from(html) });
            email.client = {
                usable: true, mailbox: {},
                getMailboxLock: async () => ({ release() {} }),
                status: async () => ({ uidNext: messages.length + 1, uidValidity: 1 }),
                search: async () => messages.map((_, index) => index + 1),
                async *fetch(range, query) {
                    for (const uid of range.split(",").map(Number))
                        yield { uid, ...(await this.fetchOne(uid, query)) };
                },
                fetchOne: async (uid, query) => {
                    const { type, charset, data } = messages[uid - 1];
                    if (query.bodyParts) return { bodyParts: new Map([["1", data]]) };
                    return {
                        envelope: {},
                        headers: Buffer.from("References: <root@example.test>\\r\\n\\r\\n"),
                        bodyStructure: { type, parameters: { charset }, size: data.length },
                    };
                },
            };
            const result = await new Promise((resolve, reject) =>
                email.fetch({ actor: { id: "x" } }, (err, result) => err ? reject(err) : resolve(result)));
            for (const [i, [charset, , text]] of cases.entries()) {
                assert.equal(result.items[i].object.content, text, charset);
                assert.deepEqual(result.items[i].object.references, ["<root@example.test>"]);
            }
            assert.equal(result.items.at(-1).object.html, html);
        `;
        const proc = Bun.spawn(["node", "--input-type=module", "-e", script], {
            cwd: import.meta.dir,
            stderr: "inherit",
        });
        expect(await proc.exited).toBe(0);
    });
});
