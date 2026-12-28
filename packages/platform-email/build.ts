import { relative, resolve } from "node:path";

// Large object literals otherwise occupy both the V8 script source and
// compiled code. Keep the exact installed tables in the bundle and inflate
// them inside the CommonJS module when its codec is first required.
function unpack(value: unknown): string {
    const bytes = Bun.gzipSync(JSON.stringify(value));
    const data = Buffer.from(bytes).toString("base64");
    return `JSON.parse(require("node:zlib").gunzipSync(Buffer.from("${data}", "base64")).toString())`;
}

const js = (contents: string) => ({ loader: "js" as const, contents });

const email: Bun.BunPlugin = {
    name: "email",
    setup(build) {
        // Use MailParser's CommonJS entry so it shares libmime with
        // mailsplit. Keep distinct releases separate, including ImapFlow's.
        build.onResolve({ filter: /^mailparser$/ }, ({ path, resolveDir }) => ({
            path: require.resolve(path, { paths: [resolveDir] }),
        }));
        const codecs = new Map<string, string>();
        build.onResolve({ filter: /^iconv-lite$/ }, ({ path, resolveDir }) => {
            const { version } = require(
                Bun.resolveSync("iconv-lite/package.json", resolveDir),
            );
            const entry =
                codecs.get(version) ?? Bun.resolveSync(path, resolveDir);
            codecs.set(version, entry);
            return { path: entry };
        });

        build.onLoad(
            {
                filter: /\/(encoding-japanese\/src\/utf8-to-jis[^/]*-table\.js|iconv-lite\/encodings\/tables\/[^/]+\.json)$/,
            },
            ({ path }) => js(`module.exports = ${unpack(require(path))};`),
        );
        // libmime imports both maps up front but only uses them when
        // inferring a MIME type from a filename or vice versa.
        build.onLoad(
            { filter: /\/libmime\/(lib|dist\/cjs)\/mimetypes\.js$/ },
            ({ path }) => {
                const { list, extensions } = require(path);
                return js(`let tables;
                function load() { return tables ??= ${unpack({ list, extensions })}; }
                module.exports = {
                    get list() { return load().list; },
                    get extensions() { return load().extensions; }
                };`);
            },
        );

        // Keep each dependency's own Japanese converter and HTML entity
        // encoder, initializing their tables only on the first call.
        build.onResolve(
            { filter: /^(encoding-japanese|he)$/ },
            ({ path, resolveDir }) => ({
                path: relative(
                    process.cwd(),
                    Bun.resolveSync(path, resolveDir),
                ),
                namespace: "codec",
            }),
        );
        build.onLoad({ filter: /.*/, namespace: "codec" }, ({ path }) => {
            const method = path.includes("/he/") ? "encode" : "convert";
            return js(`module.exports = { ${method}(...args) {
                return require(${JSON.stringify(path)}).${method}(...args);
            }};`);
        });
        build.onResolve({ filter: /.*/, namespace: "codec" }, ({ path }) => ({
            path: resolve(path),
            namespace: "file",
        }));

        // ImapFlow creates a child logger even with logger:false. We never
        // configure a proxy and always pass a checked, pinned address.
        build.onLoad({ filter: /\/imapflow\/lib\/logger\.js$/ }, () =>
            js("module.exports = { child() { return {}; } };"),
        );
        build.onResolve({ filter: /^socks$/ }, ({ path, importer }) => {
            if (importer.endsWith("/imapflow/lib/proxy-connection.js"))
                return { path, namespace: "disabled" };
        });

        // parseMail disables both rendering directions. MailParser still
        // configures linkify at import, so accept configuration only.
        build.onResolve(
            { filter: /^(html-to-text|linkify-it|\.\/tlds\.cjs)$/ },
            ({ path, importer }) => {
                if (importer.endsWith("/mailparser/dist/cjs/mail-parser.js"))
                    return { path, namespace: "disabled" };
            },
        );
        build.onLoad({ filter: /.*/, namespace: "disabled" }, ({ path }) => {
            switch (path) {
                case "linkify-it":
                    return js(`module.exports = () => ({
                    tlds() { return this; }, add() { return this; }, set() { return this; }
                });`);
                case "./tlds.cjs":
                    return js("module.exports = [];");
                case "html-to-text":
                    return js(
                        'exports.htmlToText = () => { throw Error("HTML conversion disabled"); };',
                    );
                case "socks":
                    return js(
                        'exports.SocksClient = { createConnection() { throw Error("SOCKS disabled"); } };',
                    );
            }
        });
    },
};

await Bun.build({
    entrypoints: ["src/index.ts"],
    outdir: "dist",
    target: "node",
    format: "esm",
    external: ["@sockethub/*"],
    splitting: true,
    sourcemap: "external",
    minify: {
        syntax: true,
        whitespace: true,
        identifiers: true,
        keepNames: true,
    },
    plugins: [email],
});
