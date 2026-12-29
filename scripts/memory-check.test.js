import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { needsApproval } from "./memory-approval.mjs";
import { parseBudgets } from "./memory-check.mjs";

const base = JSON.stringify({ main: 60, irc: 30, gone: 30 });

describe("needsApproval", () => {
    it("reports raised and new budgets, not lowered, equal or removed ones", () => {
        const head = JSON.stringify({ main: 60, irc: 31, matrix: 40 });
        expect(needsApproval(base, head, [])).toEqual([
            "irc 30 -> 31 MiB",
            "matrix (new) -> 40 MiB",
        ]);
        expect(needsApproval(base, '{"main":50,"irc":30}', [])).toEqual([]);
    });

    it("reports a budget file that is deleted or not made of numbers", () => {
        expect(needsApproval(base, undefined, [])).toHaveLength(1);
        for (const head of ['{"irc":"17"}', '{"irc":null}', "not json", "3"]) {
            expect(needsApproval(base, head, [])).toHaveLength(1);
        }
    });

    it("reports a change to the check itself", () => {
        expect(
            needsApproval(base, base, ["scripts/memory-check.mjs", "README.md"]),
        ).toEqual(["changes scripts/memory-check.mjs"]);
    });

    it("has nothing to compare before the base branch has budgets", () => {
        expect(
            needsApproval(undefined, base, ["scripts/memory-check.mjs"]),
        ).toEqual([]);
    });
});

describe("memory-budget.json", () => {
    it("has a budget for the server and every platform", () => {
        const platforms = readdirSync(join(import.meta.dir, "../packages"))
            .filter((dir) => dir.startsWith("platform-"))
            .map((dir) => dir.slice("platform-".length));
        const budgets = parseBudgets(
            readFileSync(join(import.meta.dir, "../memory-budget.json"), "utf8"),
        );
        expect(Object.keys(budgets).sort()).toEqual(
            ["main", ...platforms].sort(),
        );
    });
});
