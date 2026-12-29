/**
 * Copies the browser scripts the server serves into `res/`, each with a brotli
 * and a gzip copy, so that no request has to compress them.
 */
import {
    copyFileSync,
    mkdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";

const root = join(import.meta.dir, "../../..");
const res = join(import.meta.dir, "../res");
const client = join(root, "node_modules/@sockethub/client/dist");
const socketIo = join(root, "node_modules/socket.io-client/dist");

function writeScript(name: string, contents: string) {
    const file = join(res, name);
    writeFileSync(file, contents);
    writeFileSync(`${file}.br`, brotliCompressSync(contents));
    writeFileSync(`${file}.gz`, gzipSync(contents, { level: 9 }));
}

rmSync(res, { recursive: true, force: true });
mkdirSync(res);

writeScript(
    "sockethub-client.js",
    readFileSync(join(client, "sockethub-client.min.js"), "utf8"),
);
// The script links to its map under this name.
copyFileSync(
    join(client, "sockethub-client.min.js.map"),
    join(res, "sockethub-client.min.js.map"),
);
// Not minified, so it needs no map. Drop the link, which would return 404.
writeScript(
    "socket.io.js",
    readFileSync(join(socketIo, "socket.io.js"), "utf8").replace(
        /\n\/\/# sourceMappingURL=.*\s*$/,
        "\n",
    ),
);
