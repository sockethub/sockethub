#!/usr/bin/env bun
/**
 * Fails when a Bun, Vitest or Mocha test file declares a case with `test(`
 * instead of `it(`. See "Code Standards" in AGENTS.md.
 *
 * Playwright specs (files importing `@playwright/test`) use Playwright's own
 * `test` API and are skipped.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const SKIP_DIRS = /(^|\/)(node_modules|dist|build|\.svelte-kit)\//;
const TEST_FILE = /([._](test|spec)|\.integration)\.[cm]?[jt]sx?$/;
const RUNNER_IMPORT = /from\s+["'](bun:test|vitest)["']/;
const PLAYWRIGHT_IMPORT = /^import\s[^;"']*from\s+["']@playwright\/test["']/m;
const TEST_IMPORT = /import\s*\{([^}]*)\}\s*from\s*["'](bun:test|vitest)["']/g;
// A test case is a statement, so only match `test` at the start of a line.
// This leaves `regex.test(`, `"...test("` and `foo-test.json` alone.
const TEST_CALL = /^\s*test(\.\w+)*\s*[(`]/;

const files = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard"],
    { encoding: "utf8" },
)
    .split("\n")
    .filter((f) => f && !SKIP_DIRS.test(f));

const problems = [];
let checked = 0;
for (const file of files) {
    if (!/\.[cm]?[jt]sx?$/.test(file) || !existsSync(file)) continue;
    const src = readFileSync(file, "utf8");
    if (!TEST_FILE.test(file) && !RUNNER_IMPORT.test(src)) continue;
    if (PLAYWRIGHT_IMPORT.test(src)) continue;
    checked++;

    for (const [, names] of src.matchAll(TEST_IMPORT)) {
        if (
            names
                .split(",")
                .some((n) => n.trim().split(/\s+as\s+/)[0] === "test")
        ) {
            problems.push(`${file}: imports \`test\`; import \`it\` instead`);
        }
    }
    src.split("\n").forEach((line, i) => {
        if (TEST_CALL.test(line)) {
            problems.push(`${file}:${i + 1}: ${line.trim()}`);
        }
    });
}

if (problems.length) {
    console.error(
        "Use `it(` (not `test(`) for test cases. See AGENTS.md > Code Standards.\n",
    );
    for (const p of problems) console.error(`  ${p}`);
    process.exit(1);
}
console.log(`check-test-style: ${checked} test files checked, no \`test(\``);
