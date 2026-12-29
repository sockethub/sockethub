import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createLogger } from "@sockethub/logger";
import {
    type PlatformConfig,
    type PlatformInterface,
    validatePlatformSchema,
} from "@sockethub/schemas";
import { errorMessage } from "@sockethub/util/error";
import type { Schema } from "ajv";
import type { DiscoveryReply } from "../platform-discovery.js";
import { apiVersionFromSemver } from "../version.js";

const log = createLogger("server:bootstrap:platforms");

export type PlatformStruct = {
    id: string;
    moduleName: string;
    modulePath?: string;
    config: PlatformConfig;
    schemas: PlatformSchemaRegistry;
    // Exact package version: for logs and diagnostics only, never published.
    version: string;
    // Public compatibility number, the package's SemVer major.
    apiVersion: number;
    contextUrl: string;
    contextVersion: string;
    schemaVersion: string;
    types: Array<string>;
};

export type PlatformMap = Map<string, PlatformStruct>;

export type PlatformSchemaRegistry = {
    name: string;
    version: string;
    contextUrl: string;
    contextVersion: string;
    schemaVersion: string;
    credentials?: Schema | boolean;
    messages?: Schema | boolean;
    responses?: Schema | boolean;
};

// if the platform schema lists valid types it implements (essentially methods/verbs for
// Sockethub to call) then add it to the supported types list.
function platformListsSupportedTypes(p: PlatformMetadata): boolean {
    return (
        p.schema.messages.properties?.type?.enum &&
        p.schema.messages.properties.type.enum.length > 0
    );
}

// Resolve the absolute filesystem path to a platform module
function resolveModulePath(platformName: string): string | undefined {
    try {
        // Resolve to file:// URL
        const resolved = import.meta.resolve(platformName);

        // Convert to absolute path
        const filePath = fileURLToPath(resolved);

        // Walk up to find package.json (package root)
        let dir = dirname(filePath);
        for (let i = 0; i < 5; i++) {
            const pkgPath = join(dir, "package.json");
            if (existsSync(pkgPath)) {
                return dir;
            }
            dir = dirname(dir);
        }

        // Fallback: return directory of entry point
        return dirname(filePath);
    } catch (err) {
        log.warn(
            `failed to resolve module path for ${platformName}: ${errorMessage(
                err,
            )}`,
        );
        return undefined;
    }
}

type PlatformConstructor = new (...args: unknown[]) => PlatformInterface;
type InjectRequire = (
    moduleName: string,
) => Promise<PlatformConstructor> | PlatformConstructor;

export type PlatformMetadata = Pick<PlatformInterface, "schema" | "config">;

/** Per platform, so a slow machine is not failed for having many of them. */
const DISCOVERY_TIMEOUT_MS = 15_000;

// Use one short-lived process for the entire list. Importing even once here
// would keep every protocol implementation in Node's module cache for life.
async function discoverPlatforms(
    names: string[],
    register: (name: string, metadata: PlatformMetadata) => void,
) {
    const entry = new URL(
        import.meta.url.endsWith(".ts")
            ? "../platform-discovery.ts"
            : "./platform-discovery.js",
        import.meta.url,
    );
    const child = fork(entry, [], {
        env: {},
        execArgv: [],
        serialization: "json",
    });
    let index = 0;
    let url: string;
    let timer: NodeJS.Timeout | undefined;
    try {
        await new Promise<void>((resolve, reject) => {
            const next = () => {
                const name = names[index];
                log.debug(`loading ${name}`);
                clearTimeout(timer);
                timer = setTimeout(
                    () =>
                        reject(
                            new Error(
                                `Platform discovery timed out loading ${name}`,
                            ),
                        ),
                    DISCOVERY_TIMEOUT_MS,
                );
                // Resolve here to preserve the server's package search path and diagnostics.
                url = import.meta.resolve(name);
                child.send(url);
            };
            child.once("error", reject);
            child.once("exit", (code, signal) =>
                reject(
                    new Error(
                        `Platform discovery exited unexpectedly (${signal ?? code}) loading ${names[index]}`,
                    ),
                ),
            );
            child.on("message", (result: DiscoveryReply | null) => {
                if (result?.discovered !== url) return;
                try {
                    if ("error" in result) throw new Error(result.error);
                    register(names[index], result);
                    if (++index === names.length) resolve();
                    else next();
                } catch (err) {
                    reject(err);
                }
            });
            next();
        });
    } finally {
        clearTimeout(timer);
        child.kill("SIGKILL");
    }
}

function validatePlatform(platformName: string, p: PlatformMetadata) {
    const err = validatePlatformSchema(p.schema);

    if (err) {
        throw new Error(`${platformName} ${err}`);
    }
    if (typeof p.config !== "object") {
        throw new Error(
            `${platformName} platform must have a config property that is an object.`,
        );
    }
}

export default async function loadPlatforms(
    platformsList: Array<string>,
    injectRequire?: InjectRequire,
): Promise<PlatformMap> {
    log.debug(`platforms to load: ${platformsList}`);
    // load platforms from config.platforms
    const platforms = new Map<string, PlatformStruct>();

    if (platformsList.length <= 0) {
        throw new Error(
            "No platforms defined. Please check your sockethub.config.json",
        );
    }

    function register(platformName: string, p: PlatformMetadata) {
        validatePlatform(platformName, p);
        let types: Array<string> = [];

        if (p.schema.credentials) {
            // register the platforms credentials schema
            types.push("credentials");
        } else {
            p.config.requireCredentials = [];
        }

        if (platformListsSupportedTypes(p)) {
            types = [...types, ...p.schema.messages.properties.type.enum];
        }

        // Resolve module path (skip in test mode with injectRequire)
        const modulePath = injectRequire
            ? undefined
            : resolveModulePath(platformName);

        let apiVersion: number;
        try {
            apiVersion = apiVersionFromSemver(p.schema.version);
        } catch (err) {
            throw new Error(`${platformName} ${errorMessage(err)}`);
        }

        platforms.set(p.schema.name, {
            id: p.schema.name,
            moduleName: p.schema.name,
            modulePath: modulePath,
            config: p.config,
            schemas: {
                name: p.schema.name,
                version: p.schema.version,
                contextUrl: p.schema.contextUrl,
                contextVersion: p.schema.contextVersion,
                schemaVersion: p.schema.schemaVersion,
                credentials: p.schema.credentials || {},
                messages: p.schema.messages || {},
                // Server-side only (not sent to clients): outbound validation.
                responses: p.schema.responses,
            },
            version: p.schema.version,
            apiVersion,
            contextUrl: p.schema.contextUrl,
            contextVersion: p.schema.contextVersion,
            schemaVersion: p.schema.schemaVersion,
            types: types,
        });
        log.info(`loaded platform ${p.schema.name} v${p.schema.version}`);
    }

    if (injectRequire) {
        for (const name of platformsList) {
            const P = await injectRequire(name);
            register(name, new P());
        }
    } else {
        await discoverPlatforms(platformsList, register);
    }
    return platforms;
}
