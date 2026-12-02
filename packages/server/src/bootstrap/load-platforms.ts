/**
 * bootstrap/platforms.ts
 *
 * A Singleton responsible for finding and loading all valid Sockethub
 * platforms, and whitelisting or blacklisting (or neither) based on the
 * config.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { createLogger } from "@sockethub/logger";
import {
    type PlatformConfig,
    type PlatformInterface,
    type PlatformSession,
    validatePlatformSchema,
} from "@sockethub/schemas";
import { errorMessage } from "@sockethub/util/error";
import type { Schema } from "ajv";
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
    // Public compatibility number: the schema's `apiVersion`, or the major of
    // its `version` for platforms that do not declare one.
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

const dummySession: PlatformSession = {
    log: createLogger("platform:dummy"),
    sendToClient: () => {},
    updateActor: async () => {},
};

// if the platform schema lists valid types it implements (essentially methods/verbs for
// Sockethub to call) then add it to the supported types list.
function platformListsSupportedTypes(p: PlatformInterface): boolean {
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

async function loadPlatform(
    platformName: string,
    injectRequire?: InjectRequire,
) {
    log.debug(`loading ${platformName}`);
    let p: PlatformInterface;
    if (injectRequire) {
        const P = await injectRequire(platformName);
        p = new P();
    } else {
        const P = await import(platformName);
        p = new P.default(dummySession);
    }
    const err = validatePlatformSchema(p.schema);

    if (err) {
        throw new Error(`${platformName} ${err}`);
    }
    if (typeof p.config !== "object") {
        throw new Error(
            `${platformName} platform must have a config property that is an object.`,
        );
    }
    return p;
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

    for (const platformName of platformsList) {
        const p = await loadPlatform(platformName, injectRequire);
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
            apiVersion =
                p.schema.apiVersion ?? apiVersionFromSemver(p.schema.version);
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

    return platforms;
}
