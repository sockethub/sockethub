import { describe, expect, it } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { page, paragraphs } from "./test-fixtures/pages";
import { ExtractionError, extractInWorker, startChild } from "./worker";

const STOP_AT = fileURLToPath(new URL("./stop-at.ts", import.meta.url));

describe("extractInWorker", () => {
    it("returns the extracted page from the child", async () => {
        const result = await extractInWorker(
            {
                html: page({ body: `<article>${paragraphs(4, 40)}</article>` }),
                pageUrl: "https://example.com/a",
                maxBytes: 100_000,
            },
            Date.now() + 10_000,
        );
        expect(result.article?.wordCount).toBe(160);
    });

    it("logs what the child wrote to stderr when it fails to start", async () => {
        const dir = mkdtempSync(join(tmpdir(), "article-worker-"));
        const broken = join(dir, "broken.ts");
        writeFileSync(broken, 'throw new Error("missing module xyz");\n');
        const failure = await extractInWorker(
            { html: "", pageUrl: "https://example.com/a", maxBytes: 1 },
            Date.now() + 10_000,
            () => startChild(broken),
        ).catch((err) => err);
        expect(failure).toBeInstanceOf(ExtractionError);
        expect(failure.kind).toBe("failed");
        expect(failure.message).toStartWith("extraction stopped (exit code 1)");
        expect(failure.message).toContain("missing module xyz");
    });
    it("fails the job, without throwing, when the child cannot start", async () => {
        // As Node reports EMFILE: an `error` event, no `spawn`, no `send`.
        const child = Object.assign(new EventEmitter(), {
            stderr: null,
            kill: () => true,
        }) as unknown as ChildProcess;
        const job = extractInWorker(
            { html: "", pageUrl: "https://example.com/a", maxBytes: 1 },
            Date.now() + 10_000,
            () => child,
        );
        child.emit("error", new Error("spawn EMFILE"));
        const failure = await job.catch((err) => err);
        expect(failure).toBeInstanceOf(ExtractionError);
        expect(failure.kind).toBe("failed");
        expect(failure.message).toBe("spawn EMFILE");
    });
});

describe("stopAt", () => {
    it("kills a process whose main thread is busy once the deadline passes", async () => {
        const start = Date.now();
        const child = spawn(
            process.execPath,
            [
                "-e",
                `const { stopAt } = await import(${JSON.stringify(STOP_AT)});
                 stopAt(Date.now() + 200, 0);
                 const end = Date.now() + 20_000;
                 while (Date.now() < end) {}`,
            ],
            { stdio: "ignore" },
        );
        const signal = await new Promise((resolve) =>
            child.once("exit", (_code, signal) => resolve(signal)),
        );
        expect(signal).toBe("SIGKILL");
        expect(Date.now() - start).toBeLessThan(5_000);
    });
});
