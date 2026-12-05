/**
 * End-to-end coverage for the article platform: a real server (run under
 * Node, so the guarded dispatcher is in force) and a local page origin.
 * Covers discovery, HTTP actions, Socket.IO, a refused block page, and a
 * page that exhausts an extraction's heap.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { io, type Socket } from "socket.io-client";
import config from "./config.js";

const PORT = 10564;
const base = `http://localhost:${PORT}`;
const CONTEXT = [
    "https://www.w3.org/ns/activitystreams",
    "https://sockethub.org/ns/context/v1.jsonld",
    "https://sockethub.org/ns/context/platform/article/v1.jsonld",
];

const paragraph = (i: number) =>
    `<p>${Array.from({ length: 40 }, (_, w) => `p${i}w${w}`).join(" ")}</p>`;
const ARTICLE = `<!doctype html><html lang="en"><head><title>A post</title>
<meta property="og:type" content="article"></head><body>
<nav><a href="/">Home</a></nav>
<article><h1>A post</h1>${Array.from({ length: 6 }, (_, i) => paragraph(i)).join("")}
<p>See <a href="/next">the next post</a>.</p></article></body></html>`;

// Under every pre-check and the default maxBytes (3.4 MB), but its
// attributes need more than an extraction's 256 MB heap.
const ATTRIBUTES = Array.from({ length: 10 }, (_, i) => `a${i}`).join(" ");
const HEAVY = `<!doctype html><html><head><title>Heavy</title></head><body><p>${`<i ${ATTRIBUTES}>x</i>`.repeat(90_000)}</p></body></html>`;

let server: ChildProcess;
let origin: Server;
let originUrl: string;

function fetchArticle(url: string) {
    return {
        "@context": CONTEXT,
        type: "fetch",
        actor: { id: url, type: "website" },
    };
}

async function connect(): Promise<Socket> {
    const socket = io(base, { path: "/sockethub", transports: ["websocket"] });
    await new Promise<void>((resolve) => socket.on("connect", () => resolve()));
    return socket;
}

describe("article platform integration", () => {
    beforeAll(async () => {
        origin = createServer((req, res) => {
            if (req.url === "/heavy") {
                res.writeHead(200, { "content-type": "text/html" });
                res.end(HEAVY);
                return;
            }
            if (req.url === "/blocked") {
                res.writeHead(403, { "content-type": "text/html" });
                res.end(ARTICLE);
                return;
            }
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(ARTICLE);
        });
        await new Promise<void>((r) => origin.listen(0, "127.0.0.1", r));
        originUrl = `http://127.0.0.1:${(origin.address() as AddressInfo).port}`;

        server = spawn(
            "node",
            [join(process.cwd(), "packages/sockethub/bin/sockethub")],
            {
                env: {
                    ...process.env,
                    PORT: String(PORT),
                    REDIS_URL: config.redis.url,
                    // Allows the local origin (127.0.0.1).
                    SOCKETHUB_CONFIG: join(
                        process.cwd(),
                        "integration/sockethub.ci.config.json",
                    ),
                    SOCKETHUB_HTTP_ACTIONS_ENABLED: "true",
                },
                stdio: ["ignore", "pipe", "pipe"],
            },
        );
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(
                () => reject(new Error("sockethub did not start")),
                20000,
            );
            server.stdout?.on("data", (data) => {
                if (String(data).includes("sockethub listening on")) {
                    clearTimeout(timer);
                    resolve();
                }
            });
            server.on("exit", (code) => {
                clearTimeout(timer);
                reject(new Error(`sockethub exited early (${code})`));
            });
        });
    }, 30000);

    afterAll(async () => {
        server?.kill("SIGINT");
        await new Promise((r) => setTimeout(r, 1500));
        if (server && server.exitCode === null) server.kill("SIGKILL");
        origin?.close();
    });

    it("is listed for clients to detect", async () => {
        const res = await fetch(`${base}/sockethub-http`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.platforms).toContainEqual(
            expect.objectContaining({ id: "article", apiVersion: 1 }),
        );
    });

    it("returns a page's article as markdown over HTTP actions", async () => {
        const res = await fetch(`${base}/sockethub-http`, {
            method: "POST",
            headers: {
                "content-type": "application/json",
                "x-request-id": `article-${Date.now()}`,
            },
            body: JSON.stringify(fetchArticle(`${originUrl}/blog/a-post`)),
        });
        expect(res.status).toBe(200);
        const line = JSON.parse((await res.text()).trim().split("\n")[0]);
        expect(line.object).toMatchObject({
            type: "article",
            url: `${originUrl}/blog/a-post`,
            title: "A post",
            language: "en",
            mediaType: "text/markdown",
            wordCount: 244,
            confidence: "high",
            source: "live",
        });
        expect(line.object.content).toStartWith("# A post\n\np0w0 ");
        expect(line.object.content).toContain(
            `[the next post](${originUrl}/next)`,
        );
        expect(line.object.content).not.toContain("Home");
    });

    it("returns an article over Socket.IO and refuses a 403 page", async () => {
        const socket = await connect();
        try {
            const send = (msg: unknown) =>
                new Promise<{ object?: { title?: string }; error?: string }>(
                    (resolve) => socket.emit("message", msg, resolve),
                );
            const ok = await send(fetchArticle(`${originUrl}/post`));
            expect(ok.object?.title).toBe("A post");

            const blocked = await send(fetchArticle(`${originUrl}/blocked`));
            expect(blocked.error).toContain(
                `article fetch failed (origin-refused) for ${originUrl}/blocked: HTTP 403`,
            );
        } finally {
            socket.close();
        }
    });

    it("refuses a page that exhausts the extraction heap, and keeps serving", async () => {
        const socket = await connect();
        try {
            const send = (msg: unknown) =>
                new Promise<{ object?: { title?: string }; error?: string }>(
                    (resolve) => socket.emit("message", msg, resolve),
                );
            const heavy = await send(fetchArticle(`${originUrl}/heavy`));
            expect(heavy.error).toContain(
                `article fetch failed (too-large) for ${originUrl}/heavy: page needs too much memory to extract`,
            );
            const ok = await send(fetchArticle(`${originUrl}/after-heavy`));
            expect(ok.object?.title).toBe("A post");
        } finally {
            socket.close();
        }
    }, 30000);
});
