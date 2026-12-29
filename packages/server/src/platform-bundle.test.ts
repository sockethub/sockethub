/** Checks on the built platform process; `bun run build` first. */
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { type AddressInfo, createServer as createTcpServer } from "node:net";
import { dirname, join } from "node:path";

const PLATFORM = join(import.meta.dir, "../dist/platform.js");
const scanner = new Bun.Transpiler({ loader: "js" });

/** All modules loaded with `entry`: files by path, packages by name. */
function staticImports(entry: string, seen = new Set<string>()): Set<string> {
    if (seen.has(entry)) return seen;
    seen.add(entry);
    for (const { path, kind } of scanner.scanImports(
        readFileSync(entry, "utf8"),
    )) {
        if (kind !== "import-statement") continue;
        if (path.startsWith(".")) {
            staticImports(join(dirname(entry), path), seen);
        } else if (path.startsWith("@sockethub/")) {
            seen.add(path);
            const [, name, subpath] = path.split("/");
            const root = join(import.meta.dir, "../..", name);
            const { exports } = JSON.parse(
                readFileSync(join(root, "package.json"), "utf8"),
            );
            const target = exports[subpath ? `./${subpath}` : "."];
            staticImports(join(root, target.import), seen);
        } else {
            seen.add(path);
        }
    }
    return seen;
}

async function runNode(args: Array<string>, env: Record<string, string>) {
    const child = Bun.spawn(["node", ...args], {
        cwd: import.meta.dir,
        env: { PATH: process.env.PATH ?? "", ...env },
        stdout: "pipe",
        stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    return stdout + stderr;
}

const runPlatform = (env: Record<string, string>) =>
    runNode([PLATFORM, "parent", "no-such", "id"], {
        SOCKETHUB_PLATFORM_CHILD: "1",
        ...env,
    });

/** Like the server: kill the platform process as soon as it reports an error. */
async function runPlatformKilledOnError(env: Record<string, string>) {
    const script = `
        import { fork } from "node:child_process";
        const child = fork(${JSON.stringify(PLATFORM)}, ["parent", "no-such", "id"], {
            env: { ...process.env, SOCKETHUB_PLATFORM_CHILD: "1" },
            execArgv: [],
            stdio: ["ignore", "ignore", "ignore", "ipc"],
        });
        child.on("message", (message) => {
            if (Array.isArray(message) && message[0] === "error") {
                console.log("server was told");
                child.kill("SIGKILL");
            }
        });
        child.on("exit", () => process.exit(0));
        setTimeout(() => { child.kill("SIGKILL"); process.exit(2); }, 30_000);
    `;
    return runNode(["--input-type=module", "-e", script], env);
}

/** Everything `run` sends to the Sentry server at the DSN it is given. */
async function sentryReports(run: (dsn: string) => Promise<void>) {
    const bodies: Array<string> = [];
    const server = createServer(async (req, res) => {
        const chunks: Array<Buffer> = [];
        for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        bodies.push(
            req.headers["content-encoding"] === "gzip"
                ? Buffer.from(Bun.gunzipSync(body)).toString()
                : body.toString(),
        );
        res.end("{}");
    });
    await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    try {
        await run(`http://key@127.0.0.1:${port}/1`);
    } finally {
        server.close();
    }
    return bodies.join("\n");
}

describe("platform process bundle", () => {
    it("loads no package it may not need", () => {
        const loaded = [...staticImports(PLATFORM)];
        // The scan reaches the packages the process is made of.
        expect(loaded).toContain("@sockethub/data-layer/worker");
        expect(loaded).toContain("@sockethub/util/crypto");

        const packages = loaded.filter(
            (path) => !path.startsWith("/") && !path.startsWith("node:"),
        );
        const thirdParty = packages.filter(
            (path) =>
                !path.startsWith("@sockethub/") &&
                !require("node:module").builtinModules.includes(path),
        );
        // No @sentry/node in particular.
        expect(thirdParty).toEqual([]);
        // The roots load the validators and the queue side.
        expect(packages).not.toContain("@sockethub/schemas");
        expect(packages).not.toContain("@sockethub/data-layer");

        const code = loaded
            .filter((path) => path.startsWith("/"))
            .map((path) => readFileSync(path, "utf8"))
            .join("\n");
        const bundled = [
            "unknown keyword: \"", // ajv
            "configuration param", // convict
            "[winston]",
        ].filter((marker) => code.includes(marker));
        expect(bundled).toEqual([]);
    });

    it("reports a crash to Sentry when the server has a DSN", async () => {
        const reports = await sentryReports(async (dsn) => {
            const output = await runPlatform({
                SOCKETHUB_SENTRY_CONFIG: JSON.stringify({
                    dsn,
                    environment: "bundle-test",
                }),
            });
            expect(output).toContain("initialized sentry observability");
        });
        expect(reports).toContain('"value":"ERR_MODULE_NOT_FOUND"');
        expect(reports).toContain('"environment":"bundle-test"');
    }, 15_000);

    it("flushes a fatal crash report before the server can kill the platform process", async () => {
        const reports = await sentryReports(async (dsn) => {
            const output = await runPlatformKilledOnError({
                SOCKETHUB_SENTRY_CONFIG: JSON.stringify({
                    dsn,
                    environment: "bundle-test",
                }),
            });
            expect(output).toContain("server was told");
        });
        expect(reports).toContain('"value":"ERR_MODULE_NOT_FOUND"');
        expect(reports).toContain('"environment":"bundle-test"');
    }, 30_000);

    it("keeps Redis commands, and so messages, out of Sentry traces", async () => {
        const redis = createTcpServer((socket) => {
            socket.on("data", () => socket.write("+OK\r\n"));
        });
        await new Promise<void>((resolve) =>
            redis.listen(0, "127.0.0.1", resolve),
        );
        const { port } = redis.address() as AddressInfo;
        const dist = dirname(PLATFORM);
        const sentryModule = readdirSync(dist).find((file) =>
            /^sentry-.*\.js$/.test(file),
        );
        const script = `
            await import(${JSON.stringify(join(dist, sentryModule ?? ""))});
            const Sentry = await import("@sentry/node");
            const { Redis } = await import("ioredis");
            const redis = new Redis(${port}, "127.0.0.1", {
                enableReadyCheck: false,
                disableClientInfo: true,
            });
            await Sentry.startSpan({ name: "traced-action" }, () =>
                // How BullMQ stores a job's result.
                redis.evalsha("sha", 1, "queue", "private message"),
            );
            redis.disconnect();
            await Sentry.flush(5000);
        `;
        try {
            const reports = await sentryReports(async (dsn) => {
                await runNode(["--input-type=module", "-e", script], {
                    SOCKETHUB_SENTRY_CONFIG: JSON.stringify({
                        dsn,
                        tracesSampleRate: 1,
                    }),
                });
            });
            expect(reports).toContain("traced-action");
            expect(reports.includes("private message")).toBe(false);
            expect(reports.includes("db.system")).toBe(false);
        } finally {
            redis.close();
        }
    }, 15_000);

    it("does not start Sentry without a DSN", async () => {
        const output = await runPlatform({});
        expect(output).toContain("EXCEPTION IN PLATFORM");
        expect(output).not.toContain("sentry");
    }, 15_000);
});
