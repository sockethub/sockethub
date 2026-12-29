/**
 * Builds the package.
 *
 * `./crypto` uses only `SecretValidator` from secure-store-redis, but that
 * package has a single entry point, which also imports a Redis client. The
 * client is replaced with a stub here: every platform process loads
 * `./crypto`, and would otherwise hold a second copy of ioredis that is never
 * used. `src/crypto/bundle.test.ts` fails if the bundle ever needs it.
 */
import type { BunPlugin } from "bun";

const stubRedisClient: BunPlugin = {
    name: "stub-redis-client",
    setup(build) {
        build.onResolve({ filter: /^(ioredis|debug)$/ }, ({ path }) => ({
            path,
            namespace: "stub",
        }));
        build.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({
            contents:
                path === "debug"
                    ? "export default () => () => {};"
                    : "export const Redis = undefined;",
            loader: "js",
        }));
    },
};

const result = await Bun.build({
    entrypoints: [
        "src/index.ts",
        "src/net/index.ts",
        "src/error/index.ts",
        "src/crypto/index.ts",
    ],
    outdir: "dist",
    target: "node",
    format: "esm",
    external: ["@sockethub/*", "undici"],
    // The TypeScript source of secure-store-redis. Its built file already
    // contains a Redis client.
    conditions: ["bun"],
    sourcemap: "external",
    minify: { whitespace: true, syntax: true },
    plugins: [stubRedisClient],
});

for (const { path, size, kind } of result.outputs) {
    if (kind !== "sourcemap") {
        console.log(`${path} ${(size / 1024).toFixed(1)} KB`);
    }
}
