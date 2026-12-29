import path from "node:path";
import { createLogger } from "@sockethub/logger";
import type { Express, Request, Response } from "express";
import { __dirname } from "./util.js";

const logger = createLogger("server:routes");

export interface IRoutePaths {
    [key: string]: string;
}

export const basePaths: IRoutePaths = {
    "/sockethub-client.js": path.resolve(
        __dirname,
        "..",
        "res",
        "sockethub-client.js",
    ),
    // Keep the legacy minified URL without publishing a duplicate bundle.
    "/sockethub-client.min.js": path.resolve(
        __dirname,
        "..",
        "res",
        "sockethub-client.js",
    ),
    // Both client URLs link to this source map.
    "/sockethub-client.min.js.map": path.resolve(
        __dirname,
        "..",
        "res",
        "sockethub-client.min.js.map",
    ),
    "/socket.io.js": path.resolve(__dirname, "..", "res", "socket.io.js"),
    // Branding assets, used by the server info page and the examples app.
    "/favicon.ico": path.resolve(__dirname, "..", "static", "favicon.ico"),
    "/favicon.svg": path.resolve(__dirname, "..", "static", "favicon.svg"),
    "/sockethub-logo.svg": path.resolve(
        __dirname,
        "..",
        "static",
        "sockethub-logo.svg",
    ),
};

/** Files that `build:res` also writes as `.br` and `.gz`. */
const compressedFiles = new Set([
    basePaths["/sockethub-client.js"],
    basePaths["/socket.io.js"],
]);

/** Send the smallest copy of `file` that the client accepts. */
function sendResource(req: Request, res: Response, file: string) {
    let served = file;
    if (compressedFiles.has(file)) {
        res.vary("Accept-Encoding");
        // Asked one at a time: browsers list gzip first, which wins a tie.
        if (req.acceptsEncodings("br")) {
            res.setHeader("Content-Encoding", "br");
            served = `${file}.br`;
        } else if (req.acceptsEncodings("gzip")) {
            res.setHeader("Content-Encoding", "gzip");
            served = `${file}.gz`;
        }
        // Otherwise the type would come from the `.br` or `.gz` extension.
        res.type("js");
    }
    // The install location is not user input, so dot-segments in
    // it (~/.bun, ~/.nvm, ...) must not make `send` 404 the file.
    res.sendFile(served, { dotfiles: "allow" });
}

type RouteDefinition = {
    meta: {
        method: "GET";
        path: string;
    };
    route: (req: Request, res: Response) => void;
};

function prepFileRoutes(pathMap: IRoutePaths): Array<RouteDefinition> {
    const _routes: Array<RouteDefinition> = [];
    for (const key of Object.keys(pathMap)) {
        _routes.push({
            meta: {
                method: "GET",
                path: key,
            },
            route: (req: Request, res: Response) => {
                logger.debug(`serving resource ${req.url}`);
                res.setHeader("Access-Control-Allow-Origin", "*");
                sendResource(req, res, pathMap[key]);
            },
        });
    }
    return _routes;
}
const baseRoutes = prepFileRoutes(basePaths);

function addRoute(app: Express) {
    return (route: RouteDefinition) => {
        app.get(route.meta.path, route.route);
    };
}

/**
 * Setup
 */
const routes = {
    setup: (app: Express) => {
        baseRoutes.forEach(addRoute(app));
    },
};
export default routes;
