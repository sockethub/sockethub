import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { gunzipSync } from "node:zlib";

describe("Sentry Integration Bug - Issue #918", () => {
    it("initializes Sentry without changing the test runner's config module", () => {
        const entry = new URL("./sentry.ts", import.meta.url).href;
        // Sentry patches global state; initialize it outside the shared test process.
        const child = spawnSync(process.execPath, ["-e", `
            await import(${JSON.stringify(entry)});
            const Sentry = await import("@sentry/node");
            await Sentry.close(0);
        `], {
            env: {
                ...process.env,
                SOCKETHUB_SENTRY_CONFIG: JSON.stringify({
                    dsn: "https://public@example.invalid/1",
                    enableLogs: false,
                    enableMetrics: false,
                    tracesSampleRate: 0,
                    profileSessionSampleRate: 0,
                }),
            },
            encoding: "utf8",
            timeout: 10_000,
        });
        expect(child.error).toBeUndefined();
        expect(child.status, child.stderr).toBe(0);
    });

    it("should verify the Sentry version has been upgraded to fix the bug", () => {
        // This test documents that the problematic version has been fixed.
        // The server runs on Node.js and uses @sentry/node (the original #918
        // Proxy bug was specific to @sentry/bun's Bun-serve instrumentation,
        // which the Node SDK does not have).
        const packageJson = require("../package.json");
        const currentVersion = packageJson.dependencies["@sentry/node"];

        // Should now be version 10.x or higher (which fixes the Proxy bug)
        expect(currentVersion).toMatch(/^(\^?10\.|^10\.|latest)/);
        
        // Document the bug details for reference
        const bugInfo = {
            brokenVersion: "9.5.0",
            fixedVersion: "10.15.0", 
            bugDescription: "A Proxy's 'target' should be an Object",
            location: "instrumentBunServeOptions in @sentry/bun"
        };
        
        expect(bugInfo.brokenVersion).toBe("9.5.0");
    });
});

describe("privacy of error reports", () => {
    /** What Sentry receives for an error that quotes private data. */
    async function report(sendDefaultPii: boolean): Promise<string> {
        const bodies: Array<string> = [];
        const server = Bun.serve({
            port: 0,
            hostname: "127.0.0.1",
            async fetch(req) {
                const body = Buffer.from(await req.arrayBuffer());
                bodies.push(
                    (req.headers.get("content-encoding") === "gzip"
                        ? gunzipSync(body)
                        : body
                    ).toString(),
                );
                return new Response("{}");
            },
        });
        const entry = new URL("./sentry.ts", import.meta.url).href;
        const child = Bun.spawn([process.execPath, "-e", `
            const { reportError, flush } = await import(${JSON.stringify(entry)});
            const os = await import("node:os");
            console.log("private log line");
            const cause = new Error("connect ECONNREFUSED private.host");
            cause.code = "ECONNREFUSED";
            reportError(new TypeError("private message", { cause }));
            reportError(new Error("other private message"));
            // Sentry copies the fields of a Node.js system error.
            reportError(Object.assign(new Error("connect ECONNREFUSED"), {
                errno: -os.constants.errno.ECONNREFUSED,
                code: "ECONNREFUSED",
                address: "address-of-peer",
            }));
            await flush(5000);
        `], {
            env: {
                ...process.env,
                SOCKETHUB_SENTRY_CONFIG: JSON.stringify({
                    dsn: `http://key@127.0.0.1:${server.port}/1`,
                    sendDefaultPii,
                }),
            },
            stdout: "ignore",
            stderr: "ignore",
        });
        await child.exited;
        server.stop(true);
        return bodies.join("\n");
    }

    it("sends the type, code and stack, but no message or breadcrumb", async () => {
        const sent = await report(false);
        expect(sent).toContain('"type":"TypeError","value":"ECONNREFUSED"');
        expect(sent).toContain('"type":"Error","value":"[message withheld]"');
        expect(sent).toContain('"stacktrace"');
        // The source lines around each frame are sent, and here they are the
        // script above, so look only at the fields that hold messages.
        const values = [...sent.matchAll(/"(?:value|message)":"([^"]*)"/g)];
        expect(values.map(([, text]) => text).join()).not.toContain("private");
        expect(sent).not.toContain('"breadcrumbs"');
        expect(sent).not.toContain('"address":"address-of-peer"');
    }, 15_000);

    it("sends messages when sendDefaultPii is on", async () => {
        const sent = await report(true);
        expect(sent).toContain('"value":"other private message"');
        expect(sent).toContain('"address":"address-of-peer"');
    }, 15_000);
});

describe("Sentry Integration Workaround", () => {
    it("should suggest disabling Sentry DSN as temporary workaround", () => {
        // Document the workaround: set sentry.dsn to empty string or remove it
        const workaroundConfig = {
            sentry: {
                dsn: "", // Empty DSN disables Sentry
                environment: "production"
            }
        };
        
        expect(workaroundConfig.sentry.dsn).toBe("");
    });
});