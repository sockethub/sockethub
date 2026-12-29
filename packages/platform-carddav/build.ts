import standaloneCode from "ajv/dist/standalone/index.js";
import { ajv } from "./src/validators";

await Bun.build({
    entrypoints: ["src/index.ts"],
    outdir: "dist",
    target: "node",
    format: "esm",
    external: ["@sockethub/*"],
    sourcemap: "external",
    plugins: [
        {
            name: "standalone-validators",
            setup(build) {
                build.onLoad({ filter: /\/validators\.ts$/ }, () => ({
                    contents: standaloneCode(ajv),
                    loader: "js",
                }));
            },
        },
    ],
});
