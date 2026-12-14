#!/usr/bin/env bun
/**
 * Fails when a Bun, Vitest or Mocha test file declares a case with `test(`
 * instead of `it(`. See "Code Standards" in AGENTS.md.
 *
 * Playwright specs (files importing `@playwright/test`) use Playwright's own
 * `test` API and are skipped.
 *
 * Files are parsed with TypeScript, so `test(` inside strings, template
 * literals and comments is ignored.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";

const SKIP_DIRS = /(^|\/)(node_modules|dist|build|\.svelte-kit)\//;
const TEST_FILE = /([._](test|spec)|\.integration)\.[cm]?[jt]sx?$/;
const RUNNERS = new Set(["bun:test", "vitest"]);

const files = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard"],
    { encoding: "utf8" },
)
    .split("\n")
    .filter((f) => f && !SKIP_DIRS.test(f));

// `test(...)`, `test.skip(...)`, `test.each([...])(...)`, test.each`...`(...)
function callsTest(expr) {
    let node = expr;
    while (
        ts.isCallExpression(node) ||
        ts.isTaggedTemplateExpression(node) ||
        ts.isPropertyAccessExpression(node)
    ) {
        if (ts.isCallExpression(node)) node = node.expression;
        else if (ts.isTaggedTemplateExpression(node)) node = node.tag;
        else node = node.expression;
    }
    return node !== expr && ts.isIdentifier(node) && node.text === "test";
}

const problems = [];
let checked = 0;
for (const file of files) {
    if (!/\.[cm]?[jt]sx?$/.test(file) || !existsSync(file)) continue;
    const sf = ts.createSourceFile(
        file,
        readFileSync(file, "utf8"),
        ts.ScriptTarget.Latest,
        true,
    );
    const imports = sf.statements
        .filter(ts.isImportDeclaration)
        .map((d) => ({ decl: d, from: d.moduleSpecifier.text }));
    if (imports.some((i) => i.from === "@playwright/test")) continue;
    if (!TEST_FILE.test(file) && !imports.some((i) => RUNNERS.has(i.from))) {
        continue;
    }
    checked++;

    const report = (node, msg) => {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart());
        problems.push(`${file}:${line + 1}: ${msg}`);
    };
    for (const { decl, from } of imports) {
        const named = decl.importClause?.namedBindings;
        if (!RUNNERS.has(from) || !named || !ts.isNamedImports(named)) continue;
        for (const el of named.elements) {
            if ((el.propertyName ?? el.name).text === "test") {
                report(el, "imports `test`; import `it` instead");
            }
        }
    }
    // A test case is a statement, so only statement-level calls count.
    // This leaves `regex.test(...)` and `const ok = test(...)` alone.
    const visit = (node) => {
        if (ts.isExpressionStatement(node) && callsTest(node.expression)) {
            report(node, node.getText(sf).split("\n")[0]);
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
}

if (problems.length) {
    console.error(
        "Use `it(` (not `test(`) for test cases. See AGENTS.md > Code Standards.\n",
    );
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
}
console.log(`check-test-style: ${checked} test files checked, no \`test(\``);
