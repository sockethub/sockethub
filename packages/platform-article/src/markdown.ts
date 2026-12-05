/**
 * HTML to markdown: ATX headings, fenced code blocks with their language,
 * `-` bullets and GFM tables. Raw HTML never passes through.
 */

import TurndownService from "turndown";

type Node = TurndownService.Node;

/** A `language-x` or `lang-x` class, as highlighters and Markdown renderers emit. */
const LANGUAGE_CLASS = /(?:^|\s)lang(?:uage)?-([\w+#.-]{1,40})(?:\s|$)/;

export function codeLanguage(node: {
    getAttribute(name: string): string | null;
}): string | undefined {
    return LANGUAGE_CLASS.exec(node.getAttribute("class") ?? "")?.[1];
}

function parentTable(node: Node): Node | null {
    let parent = node.parentNode as Node | null;
    while (parent && parent.nodeName !== "TABLE") {
        parent = parent.parentNode as Node | null;
    }
    return parent;
}

/** A nested table, or a code block, whose lines a table row would flatten. */
function containsBlock(node: Node): boolean {
    return (node as unknown as Element).querySelector("table, pre") != null;
}

/**
 * Every row is padded to the widest, so a very wide row would multiply the
 * output by the number of rows; such tables are laid out as paragraphs.
 */
const MAX_TABLE_COLUMNS = 30;

function rowsOf(table: Node): Element[] {
    return Array.from(
        (table as unknown as Element).querySelectorAll("tr"),
    ).filter((row) => row.querySelector("td, th") != null);
}

function cellsOf(row: Element): Element[] {
    return Array.from(row.children).filter(
        (cell) => cell.nodeName === "TD" || cell.nodeName === "TH",
    );
}

function cellSpan(cell: Element): number {
    const span = Number(cell.getAttribute("colspan"));
    return Number.isInteger(span) && span > 1 ? Math.min(span, 100) : 1;
}

/** Rows a cell fills; `rowspan="0"` reaches the end of its row group. */
function rowSpan(cell: Element, rows: Element[], index: number): number {
    const span = Number.parseInt(cell.getAttribute("rowspan") ?? "", 10);
    if (span > 0) return span;
    if (span !== 0) return 1;
    const group = rows[index].parentNode;
    let end = index;
    while (end + 1 < rows.length && rows[end + 1].parentNode === group) end++;
    return end - index + 1;
}

/**
 * A table's grid: the rows, each row's width, and the empty cells a row
 * needs before a cell, or after its last, for slots that a cell from a row
 * above still fills.
 */
interface Layout {
    rows: Element[];
    widths: number[];
    before: Map<Element, number>;
    after: Map<Element, number>;
}

/**
 * The table's layout, or null when it is laid out as plain paragraphs: it
 * holds another table or a code block, has a single cell, or is wider than
 * MAX_TABLE_COLUMNS. Every cell asks, so the answer is kept per table.
 */
const layouts = new WeakMap<Node, Layout | null>();

function layoutOf(table: Node | null): Layout | null {
    if (!table) return null;
    let layout = layouts.get(table);
    if (layout === undefined) {
        layout =
            containsBlock(table) ||
            (table as unknown as Element).querySelectorAll("td, th").length <= 1
                ? null
                : gridOf(table);
        layouts.set(table, layout);
    }
    return layout;
}

function gridOf(table: Node): Layout | null {
    const rows = rowsOf(table);
    const layout: Layout = {
        rows,
        widths: [],
        before: new Map(),
        after: new Map(),
    };
    // Rows each column is still filled for, counting the current one.
    let filled: number[] = [];
    for (const [index, row] of rows.entries()) {
        // A span ends with its row group (`<thead>`, `<tbody>`, `<tfoot>`).
        if (index > 0 && row.parentNode !== rows[index - 1].parentNode) {
            filled = [];
        }
        let column = 0;
        const cells = cellsOf(row);
        for (const cell of cells) {
            const start = column;
            while ((filled[column] ?? 0) > 0) column++;
            layout.before.set(cell, column - start);
            const rowspan = rowSpan(cell, rows, index);
            const span = cellSpan(cell);
            if (column + span > MAX_TABLE_COLUMNS) return null;
            for (let i = 0; i < span; i++) filled[column++] = rowspan;
        }
        let end = filled.length;
        while (end > column && !((filled[end - 1] ?? 0) > 0)) end--;
        layout.after.set(cells[cells.length - 1], end - column);
        layout.widths.push(Math.max(column, end));
        filled = filled.map((left) => left - 1);
    }
    return layout;
}

function addTableRules(service: TurndownService) {
    service.addRule("tableCell", {
        filter: ["th", "td"],
        replacement(content, node) {
            const layout = layoutOf(parentTable(node));
            if (!layout) return `\n\n${content}\n\n`;
            // `content` is already markdown, with text backslashes escaped;
            // only the pipes that would end the cell are left to escape.
            const text = content
                .split("\n")
                .map((line) => line.trim())
                .filter((line) => line !== "")
                .join(" ")
                .split("|")
                .join("\\|");
            const cell = node as unknown as Element;
            const before = " |".repeat(layout.before.get(cell) ?? 0);
            const extra = " |".repeat(cellSpan(cell) - 1);
            const after = " |".repeat(layout.after.get(cell) ?? 0);
            return `${before} ${text} |${extra}${after}`;
        },
    });
    service.addRule("tableRow", {
        filter: "tr",
        replacement(content, node) {
            if (!layoutOf(parentTable(node))) return content;
            if (!(node as unknown as Element).querySelector("td, th")) {
                return "";
            }
            return `\n|${content}`;
        },
    });
    service.addRule("tableSection", {
        filter: ["thead", "tbody", "tfoot"],
        replacement: (content) => content,
    });
    service.addRule("tableCaption", {
        filter: ["caption", "colgroup", "col"],
        replacement: () => "",
    });
    service.addRule("table", {
        filter: "table",
        replacement(content, node) {
            // Only this table's own caption, not a nested table's.
            const caption = Array.from((node as unknown as Element).children)
                .find((child) => child.nodeName === "CAPTION")
                ?.textContent?.trim();
            const captionLine = caption ? `${service.escape(caption)}\n\n` : "";
            const layout = layoutOf(node);
            if (!layout) return `\n\n${captionLine}${content}\n\n`;
            const { widths } = layout;
            const lines = content.split("\n").filter((line) => line !== "");
            const width = Math.max(...widths);
            // GFM needs a header row: the first row is used, whatever its cells.
            const padded = lines.map(
                (line, i) =>
                    line + " |".repeat(width - (widths[i] ?? widths[0])),
            );
            const divider = `|${" --- |".repeat(width)}`;
            const table = [padded[0], divider, ...padded.slice(1)].join("\n");
            return `\n\n${captionLine}${table}\n\n`;
        },
    });
}

function addCodeRule(service: TurndownService) {
    service.addRule("fencedCode", {
        filter: (node) => node.nodeName === "PRE",
        replacement(_content, node) {
            const pre = node as unknown as Element;
            const code = pre.querySelector("code");
            const language =
                (code && codeLanguage(code)) ?? codeLanguage(pre) ?? "";
            // All of it: a transcript puts `<samp>` output beside the
            // `<code>` command.
            const text = pre.textContent ?? "";
            let longest = 0;
            let run = 0;
            for (const char of text) {
                run = char === "`" ? run + 1 : 0;
                longest = Math.max(longest, run);
            }
            const fence = "`".repeat(Math.max(3, longest + 1));
            const body = text.endsWith("\n") ? text : `${text}\n`;
            return `\n\n${fence}${language}\n${body}${fence}\n\n`;
        },
    });
}

/**
 * Turndown's text escapes, plus `<`: text that looks like a tag would render
 * as raw HTML. The backslash comes first so later escapes are not undone.
 */
const TEXT_ESCAPES: Array<[RegExp, string]> = [
    [/\\/g, "\\\\"],
    [/\*/g, "\\*"],
    [/^-/g, "\\-"],
    [/^\+ /g, "\\+ "],
    [/^(=+)/g, "\\$1"],
    [/^(#{1,6}) /g, "\\$1 "],
    [/`/g, "\\`"],
    [/^~~~/g, "\\~~~"],
    [/\[/g, "\\["],
    [/\]/g, "\\]"],
    [/^>/g, "\\>"],
    [/</g, "\\<"],
    [/_/g, "\\_"],
    [/^(\d+)\. /g, "$1\\. "],
];

function escapeText(text: string): string {
    return TEXT_ESCAPES.reduce(
        (escaped, [pattern, replacement]) =>
            escaped.replace(pattern, replacement),
        text,
    );
}

let service: TurndownService | undefined;

function getService(): TurndownService {
    if (service) return service;
    service = new TurndownService({
        headingStyle: "atx",
        codeBlockStyle: "fenced",
        bulletListMarker: "-",
        emDelimiter: "_",
        // Anything without a rule (an unknown element) becomes its text.
        keepReplacement: (content) => content,
    });
    service.escape = escapeText;
    service.remove(["script", "style", "noscript", "template", "iframe"]);
    addTableRules(service);
    addCodeRule(service);
    return service;
}

/** Convert an article's HTML to markdown. */
export function toMarkdown(html: string): string {
    return getService().turndown(html).trim();
}

/** Escape text so it renders as itself, not as markdown or HTML. */
export function escapeMarkdown(text: string): string {
    return getService().escape(text);
}
