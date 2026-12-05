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

/** A cell spanning rows, whose later rows a markdown table would misalign. */
function spansRows(node: Node): boolean {
    return Array.from(
        (node as unknown as Element).querySelectorAll("[rowspan]"),
    ).some((cell) => {
        // `0` spans the rest of the row group.
        const rows = Number.parseInt(cell.getAttribute("rowspan") ?? "", 10);
        return rows === 0 || rows > 1;
    });
}

const skipped = new WeakMap<Node, boolean>();
/**
 * Every row is padded to the widest, so a very wide row would multiply the
 * output by the number of rows; such tables are laid out as paragraphs.
 */
const MAX_TABLE_COLUMNS = 30;

/**
 * A table is laid out as plain paragraphs when it holds another table or a
 * code block, a cell spanning rows, a single cell, or more than MAX_TABLE_COLUMNS columns. Every cell asks, so
 * the answer is kept per table.
 */
function skipTable(table: Node | null): boolean {
    if (!table) return true;
    let skip = skipped.get(table);
    if (skip === undefined) {
        skip =
            containsBlock(table) ||
            spansRows(table) ||
            (table as unknown as Element).querySelectorAll("td, th").length <=
                1 ||
            rowsOf(table).some((row) => rowWidth(row) > MAX_TABLE_COLUMNS);
        skipped.set(table, skip);
    }
    return skip;
}

function rowsOf(table: Node): Element[] {
    return Array.from(
        (table as unknown as Element).querySelectorAll("tr"),
    ).filter((row) => row.querySelector("td, th") != null);
}

function cellSpan(cell: Element): number {
    const span = Number(cell.getAttribute("colspan"));
    return Number.isInteger(span) && span > 1 ? Math.min(span, 100) : 1;
}

function rowWidth(row: Element): number {
    let width = 0;
    for (const cell of Array.from(row.children)) {
        if (cell.nodeName === "TD" || cell.nodeName === "TH") {
            width += cellSpan(cell);
        }
    }
    return width;
}

function addTableRules(service: TurndownService) {
    service.addRule("tableCell", {
        filter: ["th", "td"],
        replacement(content, node) {
            if (skipTable(parentTable(node))) return `\n\n${content}\n\n`;
            // `content` is already markdown, with text backslashes escaped;
            // only the pipes that would end the cell are left to escape.
            const text = content
                .split("\n")
                .map((line) => line.trim())
                .filter((line) => line !== "")
                .join(" ")
                .split("|")
                .join("\\|");
            const extra = " |".repeat(cellSpan(node as unknown as Element) - 1);
            return ` ${text} |${extra}`;
        },
    });
    service.addRule("tableRow", {
        filter: "tr",
        replacement(content, node) {
            if (skipTable(parentTable(node))) return content;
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
            if (skipTable(node)) return `\n\n${captionLine}${content}\n\n`;
            const rows = rowsOf(node);
            const lines = content.split("\n").filter((line) => line !== "");
            const width = Math.max(...rows.map(rowWidth));
            // GFM needs a header row: the first row is used, whatever its cells.
            const padded = lines.map(
                (line, i) =>
                    line + " |".repeat(width - rowWidth(rows[i] ?? rows[0])),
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
