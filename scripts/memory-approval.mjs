/**
 * Decides whether a PR may raise memory use, and sets the `Memory approval`
 * commit status. Runs from the base branch in memory-approval.yml, so a PR
 * cannot change the rules it is judged by. The PR's files are only read.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseBudgets } from "./memory-check.mjs";

const LABEL = "memory-increase-approved";
const BUDGET_FILE = "memory-budget.json";
/** Changing one of these can hide an increase, so it needs approval too. */
const GATE_FILES = [
    ".github/workflows/memory.yml",
    ".github/workflows/memory-approval.yml",
    "scripts/memory-approval.mjs",
    "scripts/memory-check.mjs",
];

/**
 * What in a PR needs approval, as one line each.
 *
 * @param base budget file at the merge base, undefined when there is none yet
 * @param head budget file in the PR, undefined when the PR deletes it
 * @param changedFiles paths the PR changes, including old names of renames
 */
export function needsApproval(base, head, changedFiles) {
    if (base === undefined) return [];
    const reasons = GATE_FILES.filter((file) =>
        changedFiles.includes(file),
    ).map((file) => `changes ${file}`);
    if (head === undefined) return [...reasons, `deletes ${BUDGET_FILE}`];
    let before;
    let after;
    try {
        before = parseBudgets(base);
        after = parseBudgets(head);
    } catch (err) {
        return [...reasons, `${BUDGET_FILE} is invalid: ${err.message}`];
    }
    for (const [name, budget] of Object.entries(after)) {
        const old = Object.hasOwn(before, name) ? before[name] : undefined;
        if (old === undefined || budget > old) {
            reasons.push(`${name} ${old ?? "(new)"} -> ${budget} MiB`);
        }
    }
    return reasons;
}

function api(...args) {
    return execFileSync("gh", ["api", ...args], {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
    });
}

function setStatus(repo, sha, state, description) {
    api(
        `repos/${repo}/statuses/${sha}`,
        "-f",
        "context=Memory approval",
        "-f",
        `state=${state}`,
        "-f",
        `description=${description.slice(0, 140)}`,
    );
}

function main() {
    const { REPO, PR_NUMBER, HEAD_SHA } = process.env;
    // First, so that an earlier success does not stand if the rest fails.
    setStatus(REPO, HEAD_SHA, "pending", "Checking the memory budgets");
    const pr = JSON.parse(api(`repos/${REPO}/pulls/${PR_NUMBER}`));
    // Against the merge base: a budget lowered on the base branch since then
    // is not one this PR raises.
    const { merge_base_commit: mergeBase } = JSON.parse(
        api(`repos/${REPO}/compare/${pr.base.sha}...${pr.head.sha}`),
    );
    const readBudget = (ref) => {
        try {
            return api(
                "-H",
                "Accept: application/vnd.github.raw+json",
                `repos/${REPO}/contents/${BUDGET_FILE}?ref=${ref}`,
            );
        } catch (err) {
            if (String(err.stderr).includes("HTTP 404")) return undefined;
            throw err;
        }
    };
    const changedFiles = api(
        "--paginate",
        `repos/${REPO}/pulls/${PR_NUMBER}/files`,
        "--jq",
        ".[] | .filename, (.previous_filename // empty)",
    ).split("\n");

    const reasons = needsApproval(
        readBudget(mergeBase.sha),
        readBudget(pr.head.sha),
        changedFiles,
    );
    const approved = pr.labels.some(({ name }) => name === LABEL);
    const ok = reasons.length === 0 || approved;
    const summary =
        reasons.length === 0
            ? "No memory budget raised"
            : `${approved ? "Approved" : `Needs the ${LABEL} label`}: ${reasons.join(", ")}`;
    console.log(summary);
    setStatus(REPO, pr.head.sha, ok ? "success" : "failure", summary);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    main();
}
