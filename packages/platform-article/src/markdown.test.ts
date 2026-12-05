import { describe, expect, it } from "bun:test";
import { toMarkdown } from "./markdown";

describe("toMarkdown", () => {
    it("uses ATX headings and - bullets", () => {
        expect(toMarkdown("<h2>Part</h2><ul><li>one</li><li>two</li></ul>")).toBe(
            "## Part\n\n-   one\n-   two",
        );
    });

    it("converts a table without a header row, padding short rows", () => {
        expect(
            toMarkdown(
                "<table><caption>Sizes</caption><tr><td>a</td><td>b</td><td>c</td></tr><tr><td>d</td></tr><tr><td colspan=2>e</td><td>f</td></tr></table>",
            ),
        ).toBe("Sizes\n\n| a | b | c |\n| --- | --- | --- |\n| d | | |\n| e | | f |");
    });

    it("keeps a table cell on one line and escapes its pipes", () => {
        expect(
            toMarkdown(
                "<table><tr><th>k</th><th>v</th></tr><tr><td><p>a | b</p><p>c</p></td><td>1</td></tr></table>",
            ),
        ).toBe("| k | v |\n| --- | --- |\n| a \\| b c | 1 |");
    });

    it("lays out a table that holds another table, or one cell, as paragraphs", () => {
        const md = toMarkdown(
            "<table><tr><td><p>layout</p><table><tr><td>x</td><td>y</td></tr></table></td></tr></table><table><tr><td>lonely</td></tr></table>",
        );
        expect(md).toContain("layout");
        expect(md).toContain("| x | y |");
        expect(md).toContain("lonely");
        expect(md).not.toContain("| lonely |");
        expect(md).not.toContain("<");
    });

    it("lays out a table that holds a code block as paragraphs, keeping the code's lines", () => {
        const md = toMarkdown(
            "<table><tr><th>Markdown</th><th>HTML</th></tr><tr><td><pre>Heading\n=======\n\nText</pre></td><td><pre>&lt;h1&gt;Heading&lt;/h1&gt;</pre></td></tr></table>",
        );
        expect(md).toContain("```\nHeading\n=======\n\nText\n```");
        expect(md).toContain("```\n<h1>Heading</h1>\n```");
        expect(md).not.toContain("| --- |");
    });

    it("keeps a table with cells spanning rows, leaving the spanned slots empty", () => {
        expect(
            toMarkdown(
                "<table><tr><th>Region</th><th>Revenue</th></tr><tr><td rowspan=2>North</td><td>10</td></tr><tr><td>20</td></tr></table>",
            ),
        ).toBe("| Region | Revenue |\n| --- | --- |\n| North | 10 |\n| | 20 |");
        // A spanned slot in the last column, and one in the middle.
        expect(
            toMarkdown(
                "<table><tr><th>a</th><th>b</th><th>c</th></tr><tr><td>1</td><td rowspan=3>x</td><td rowspan=2>y</td></tr><tr><td>2</td></tr><tr><td>3</td><td>z</td></tr></table>",
            ),
        ).toBe(
            "| a | b | c |\n| --- | --- | --- |\n| 1 | x | y |\n| 2 | | |\n| 3 | | z |",
        );
        // `0` reaches the end of its row group, here the body.
        expect(
            toMarkdown(
                "<table><thead><tr><th>Region</th><th>Revenue</th></tr></thead><tbody><tr><td rowspan=0>North</td><td>10</td></tr><tr><td>20</td></tr></tbody><tbody><tr><td>South</td><td>5</td></tr></tbody></table>",
            ),
        ).toBe(
            "| Region | Revenue |\n| --- | --- |\n| North | 10 |\n| | 20 |\n| South | 5 |",
        );
        // A span ends with its row group.
        expect(
            toMarkdown(
                "<table><thead><tr><th>Region</th><th>Revenue</th></tr></thead><tbody><tr><td rowspan=2>North</td><td>10</td></tr></tbody><tbody><tr><td>South</td><td>20</td></tr></tbody></table>",
            ),
        ).toBe("| Region | Revenue |\n| --- | --- |\n| North | 10 |\n| South | 20 |");
        expect(toMarkdown("<table><tr><td rowspan=1>a</td><td>b</td></tr></table>")).toBe(
            "| a | b |\n| --- | --- |",
        );
    });

    it("keeps a transcript's output beside its command in the code fence", () => {
        expect(
            toMarkdown('<pre><code class="language-shell">$ ls</code>\n<samp>a.txt</samp></pre>'),
        ).toBe("```shell\n$ ls\na.txt\n```");
    });

    it("fences code with its language from <code> or <pre>, longer than any backtick run", () => {
        expect(
            toMarkdown('<pre><code class="hljs language-js">a = `b`\n</code></pre>'),
        ).toBe("```js\na = `b`\n```");
        expect(toMarkdown('<pre class="lang-rust">fn x() {}</pre>')).toBe(
            "```rust\nfn x() {}\n```",
        );
        expect(toMarkdown("<pre><code>use ```fences```</code></pre>")).toBe(
            "````\nuse ```fences```\n````",
        );
    });

    it("lays out a table wider than 30 columns as paragraphs, so rows are not padded", () => {
        const wide = `<tr>${"<td>w</td>".repeat(40)}</tr>`;
        const narrow = "<tr><td>n</td></tr>".repeat(200);
        const md = toMarkdown(
            `<table><caption>Amounts are in thousands</caption>${wide}${narrow}</table>`,
        );
        expect(md).toStartWith("Amounts are in thousands\n\n");
        expect(md).not.toContain("|");
        expect(md.length).toBeLessThan(2000);
        const thirty = toMarkdown(
            `<table><tr>${"<td>w</td>".repeat(30)}</tr><tr><td>n</td></tr></table>`,
        );
        expect(thirty.split("\n")[2]).toBe(`| n |${" |".repeat(29)}`);
    });

    it("gives a nested table's caption once, to the nested table", () => {
        const md = toMarkdown(
            "<table><tr><td>outer</td><td><table><caption>Inner caption</caption><tr><td>a</td><td>b</td></tr></table></td></tr></table>",
        );
        expect(md.split("Inner caption")).toHaveLength(2);
        expect(md).toContain("Inner caption\n\n| a | b |");
    });

    it("keeps blank lines inside fenced code", () => {
        expect(
            toMarkdown('<pre><code class="language-python">s = """a\n\n\n\nb"""</code></pre>'),
        ).toBe('```python\ns = """a\n\n\n\nb"""\n```');
    });

    it("converts a large table in linear time", () => {
        const rows = Array.from(
            { length: 200 },
            (_, r) =>
                `<tr>${Array.from({ length: 8 }, (_, c) => `<td>r${r}c${c}</td>`).join("")}</tr>`,
        ).join("");
        const started = performance.now();
        const md = toMarkdown(`<table>${rows}</table>`);
        expect(performance.now() - started).toBeLessThan(250);
        expect(md.split("\n")).toHaveLength(201);
    });

    it("never passes raw HTML through", () => {
        const md = toMarkdown(
            "<div><custom-el>custom</custom-el><span>span</span><p>a &lt;b&gt; tag</p><table><tr><td><pre><code>x</code></pre></td><td><ul><li>y</li></ul></td></tr></table><script>alert(1)</script><style>p{}</style></div>",
        );
        expect(md).not.toMatch(/(?<!\\)<[a-z/]/i);
        expect(md).toContain("custom");
        expect(md).toContain("a \\<b> tag");
        expect(toMarkdown("<p>C:\\path\\&lt;dir&gt; [x] *y*</p>")).toBe(
            "C:\\\\path\\\\\\<dir> \\[x\\] \\*y\\*",
        );
        expect(md).not.toContain("alert");
    });
});
