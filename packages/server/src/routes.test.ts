import {
    afterAll,
    afterEach,
    beforeAll,
    describe,
    expect,
    it,
} from "bun:test";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import {
    type IncomingMessage,
    type OutgoingHttpHeaders,
    request as httpRequest,
    type Server,
} from "node:http";
import type { AddressInfo } from "node:net";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import express from "express";
import * as sinon from "sinon";

import routes, { basePaths } from "./routes.js";

describe("routes/base", () => {
    afterEach(() => {
        sinon.restore();
    });

    it("can find each of the base files it serves", () => {
        Object.values(basePaths).forEach((fwd: string) => {
            try {
                // eslint-disable-next-line security/detect-non-literal-fs-filename
                expect(existsSync(fwd)).toBeTrue();
            } catch (e) {
                throw new Error(`Unable to resolve path ${fwd}`);
            }
        });
    });

    it("adds base routes", () => {
        const app = {
            get: sinon.spy(),
        };
        routes.setup(app);
        sinon.assert.callCount(app.get, Object.keys(basePaths).length);
    });

    it("serves one client bundle through both client URLs", () => {
        expect(basePaths["/sockethub-client.min.js"]).toBe(
            basePaths["/sockethub-client.js"],
        );
    });
});

describe("routes over HTTP", () => {
    const scripts = ["/sockethub-client.js", "/socket.io.js"];
    let server: Server;

    beforeAll(async () => {
        const app = express();
        routes.setup(app);
        server = app.listen(0, "127.0.0.1");
        await once(server, "listening");
    });

    afterAll(() => {
        server.close();
    });

    // Not fetch, which decodes the body and adds its own Accept-Encoding.
    async function request(
        path: string,
        headers: OutgoingHttpHeaders = {},
        method = "GET",
    ) {
        const { port } = server.address() as AddressInfo;
        const req = httpRequest({
            host: "127.0.0.1",
            port,
            path,
            headers,
            method,
            agent: false,
        });
        req.end();
        const [res] = (await once(req, "response")) as [IncomingMessage];
        const chunks: Array<Buffer> = [];
        for await (const chunk of res) {
            chunks.push(chunk);
        }
        return {
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks),
        };
    }

    it("serves every base file, with or without a query string", async () => {
        for (const [path, file] of Object.entries(basePaths)) {
            for (const url of [path, `${path}?v=1`]) {
                const res = await request(url);
                expect(res.status).toBe(200);
                expect(res.headers["access-control-allow-origin"]).toBe("*");
                expect(res.body.equals(readFileSync(file))).toBeTrue();
            }
        }
    });

    for (const [accept, encoding] of [
        ["br", "br"],
        ["gzip", "gzip"],
        ["gzip, deflate, br, zstd", "br"],
        ["gzip, br;q=0", "gzip"],
        ["identity", undefined],
        ["deflate", undefined],
        [undefined, undefined],
    ]) {
        it(`answers Accept-Encoding ${accept} with ${encoding}`, async () => {
            for (const path of scripts) {
                const res = await request(
                    path,
                    accept ? { "accept-encoding": accept } : {},
                );
                expect(res.status).toBe(200);
                expect(res.headers["content-encoding"]).toBe(encoding);
                expect(res.headers.vary).toBe("Accept-Encoding");
                expect(res.headers["content-type"]).toBe(
                    "text/javascript; charset=utf-8",
                );
                expect(res.headers["content-length"]).toBe(
                    String(res.body.length),
                );
                let body = res.body;
                if (encoding === "br") body = brotliDecompressSync(body);
                if (encoding === "gzip") body = gunzipSync(body);
                expect(body.equals(readFileSync(basePaths[path]))).toBeTrue();
            }
        });
    }

    it("gives each encoding its own ETag", async () => {
        const etags = new Set<string | undefined>();
        for (const encoding of ["br", "gzip", "identity"]) {
            const headers = { "accept-encoding": encoding };
            const { etag } = (await request(scripts[0], headers)).headers;
            etags.add(etag);

            const cached = await request(scripts[0], {
                ...headers,
                "if-none-match": etag,
            });
            expect(cached.status).toBe(304);
            expect(cached.headers.vary).toBe("Accept-Encoding");
            expect(cached.headers.etag).toBe(etag as string);
            expect(cached.body.length).toBe(0);
        }
        expect(etags.size).toBe(3);
    });

    it("answers HEAD like GET, without the body", async () => {
        const headers = { "accept-encoding": "br" };
        const got = await request(scripts[0], headers);
        const head = await request(scripts[0], headers, "HEAD");
        expect(head.status).toBe(200);
        expect(head.body.length).toBe(0);
        for (const name of [
            "content-encoding",
            "content-length",
            "content-type",
            "etag",
            "vary",
        ]) {
            expect(head.headers[name]).toBe(got.headers[name]);
        }
    });

    it("serves ranges of the encoded file", async () => {
        const file = readFileSync(`${basePaths[scripts[0]]}.br`);
        const headers = { "accept-encoding": "br" };
        const part = await request(scripts[0], {
            ...headers,
            range: "bytes=10-19",
        });
        expect(part.status).toBe(206);
        expect(part.headers["content-encoding"]).toBe("br");
        expect(part.headers["content-range"]).toBe(
            `bytes 10-19/${file.length}`,
        );
        expect(part.body.equals(file.subarray(10, 20))).toBeTrue();

        // The error page is not compressed, so it must not say it is.
        const beyond = await request(scripts[0], {
            ...headers,
            range: `bytes=${file.length}-`,
        });
        expect(beyond.status).toBe(416);
        expect(beyond.headers["content-encoding"]).toBeUndefined();
    });

    it("links only to source maps it serves", async () => {
        const links: Array<string> = [];
        for (const path of scripts) {
            const { body } = await request(path);
            const link = /\/\/# sourceMappingURL=(\S+)/.exec(body.toString());
            if (link) links.push(link[1]);
        }
        // Only the client is minified. Its map must be there.
        expect(links).toEqual(["sockethub-client.min.js.map"]);
        const map = await request(`/${links[0]}`);
        expect(map.status).toBe(200);
        expect(map.headers["content-type"]).toContain("application/json");
        const { sources, sourcesContent } = JSON.parse(map.body.toString());
        expect(sources.length).toBeGreaterThan(0);
        expect(sourcesContent.length).toBe(sources.length);
    });
});
