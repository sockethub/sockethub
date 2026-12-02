import {
    existsSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import {
    AS2_BASE_CONTEXT_URL,
    ERROR_PLATFORM_CONTEXT_URL,
    ERROR_PLATFORM_ID,
    INTERNAL_PLATFORM_CONTEXT_URL,
    INTERNAL_PLATFORM_ID,
    SOCKETHUB_BASE_CONTEXT_URL,
} from "../src/context.ts";

/**
 * Generates canonical Sockethub AS2 artifacts for publishing:
 * - platform JSON-LD contexts
 * - platform message/credentials schemas
 * - context-to-platform/schema map files
 *
 * Platform metadata is loaded dynamically from each platform package's
 * exported schema object to avoid hardcoding platform-specific definitions here.
 */

type PlatformSchemaShape = {
    name: string;
    version: string;
    apiVersion?: number;
    contextUrl: string;
    contextVersion: string;
    schemaVersion: string;
    messageConstraints?: object;
    credentials?: object;
    messages?: object;
};

type PlatformPackageJson = {
    name?: string;
};

type PlatformConstructor = new (
    session: Record<string, unknown>,
) => {
    schema: PlatformSchemaShape;
};

const contextsDir = resolve("./dist/contexts");
const schemasDir = resolve("./dist/schemas");
const mapsDir = resolve("./dist/maps");

// Stage 1: clear and recreate the subtrees THIS script generates. We wipe
// these specific roots rather than all of ./dist so we don't clobber the JSON
// schema artifacts written by export-json-schema.ts (dist/schemas/json/*),
// which runs before this script.
const outputRoots = [contextsDir, mapsDir, resolve(schemasDir, "platform")];
for (const root of outputRoots) {
    // These directories are fully generated artifacts and are intentionally rebuilt from scratch.
    if (existsSync(root)) {
        rmSync(root, { recursive: true, force: true });
    }
    mkdirSync(root, { recursive: true });
}

const packageJson = JSON.parse(readFileSync(resolve("./package.json"), "utf8"));
const packagesRootDir = resolve("../../packages");

mkdirSync(schemasDir, { recursive: true });

/**
 * Discover all workspace platform packages and read their schema metadata.
 */
async function loadPlatformSchemas(): Promise<Array<PlatformSchemaShape>> {
    const platformDirs = readdirSync(packagesRootDir, { withFileTypes: true })
        .filter(
            (entry) =>
                entry.isDirectory() && entry.name.startsWith("platform-"),
        )
        .map((entry) => entry.name)
        .sort((a, b) => a.localeCompare(b));

    const noop = () => {};
    const fakeSession = {
        log: {
            error: noop,
            warn: noop,
            info: noop,
            debug: noop,
        },
        sendToClient: noop,
        updateActor: async () => {},
    };

    const loadedSchemas: Array<PlatformSchemaShape> = [];

    for (const platformDir of platformDirs) {
        const packagePath = resolve(
            packagesRootDir,
            platformDir,
            "package.json",
        );
        if (!existsSync(packagePath)) {
            continue;
        }

        const pkg = JSON.parse(
            readFileSync(packagePath, "utf8"),
        ) as PlatformPackageJson;
        if (!pkg.name?.startsWith("@sockethub/platform-")) {
            continue;
        }

        const modulePath = resolve(
            packagesRootDir,
            platformDir,
            "src/index.ts",
        );
        const imported = await import(modulePath);
        if (typeof imported.default !== "function") {
            throw new Error(
                `platform package ${pkg.name ?? platformDir} does not export a default class`,
            );
        }

        const PlatformClass = imported.default as PlatformConstructor;
        const platform = new PlatformClass(fakeSession);
        if (!platform?.schema?.contextUrl) {
            throw new Error(
                `platform package ${pkg.name ?? platformDir} does not expose canonical schema context metadata`,
            );
        }

        // Workspace packages all carry the Sockethub release version, so its
        // major says nothing about one platform's API.
        if (!Number.isInteger(platform.schema.apiVersion)) {
            throw new Error(
                `platform package ${pkg.name ?? platformDir} does not declare an integer apiVersion in its schema`,
            );
        }

        loadedSchemas.push(platform.schema);
    }

    return loadedSchemas;
}

// Platform packages provided by workspace modules.
const platformSchemas = await loadPlatformSchemas();

/**
 * System pseudo-platform entries used for non-user messages produced by server internals.
 * These are generated alongside real platforms so resolvers can treat all contexts uniformly.
 */
// System pseudo-platforms used by server internals.
const systemSchemas: Array<PlatformSchemaShape> = [
    {
        name: ERROR_PLATFORM_ID,
        version: packageJson.version,
        contextUrl: ERROR_PLATFORM_CONTEXT_URL,
        contextVersion: "1",
        schemaVersion: "1",
        messages: {},
        credentials: {},
    },
    {
        name: INTERNAL_PLATFORM_ID,
        version: packageJson.version,
        contextUrl: INTERNAL_PLATFORM_CONTEXT_URL,
        contextVersion: "1",
        schemaVersion: "1",
        messages: {},
        credentials: {},
    },
];

const allSchemas = [...platformSchemas, ...systemSchemas].sort((a, b) =>
    a.name.localeCompare(b.name),
);

// Shared base JSON-LD terms for all generated platform contexts.
const baseContext = {
    "@context": {
        as: "https://www.w3.org/ns/activitystreams#",
        sh: "https://sockethub.org/ns#",
        platform: "sh:platform",
    },
};

const contextToPlatformId: Record<string, string> = {};
const contextToSchemaId: Record<string, string> = {};
const contextToCredentialsSchemaId: Record<string, string> = {};

function getPlatformPathSegment(platformName: string): string {
    return encodeURIComponent(platformName);
}

// Stage 2: emit per-platform JSON-LD contexts and message/credentials schemas.
// Emit per-platform context and schema artifacts, and capture lookup maps.
for (const platform of allSchemas) {
    const contextDoc = {
        "@context": {
            ...baseContext["@context"],
            [`${platform.name}Type`]: `sh:${platform.name}Type`,
        },
    };

    const platformPath = getPlatformPathSegment(platform.name);
    const contextRelativePath = `platform/${platformPath}/v${platform.contextVersion}.jsonld`;
    const schemaRelativePath = `platform/${platformPath}/v${platform.schemaVersion}/messages.schema.json`;
    const credentialsSchemaRelativePath = `platform/${platformPath}/v${platform.schemaVersion}/credentials.schema.json`;

    contextToPlatformId[platform.contextUrl] = platform.name;
    contextToSchemaId[platform.contextUrl] =
        `https://sockethub.org/schemas/as2/${schemaRelativePath}`;
    contextToCredentialsSchemaId[platform.contextUrl] =
        `https://sockethub.org/schemas/as2/${credentialsSchemaRelativePath}`;

    const distContextPath = resolve(contextsDir, contextRelativePath);
    mkdirSync(dirname(distContextPath), { recursive: true });
    writeFileSync(distContextPath, JSON.stringify(contextDoc, null, 2));

    const distSchemaPath = resolve(schemasDir, schemaRelativePath);
    mkdirSync(dirname(distSchemaPath), { recursive: true });
    writeFileSync(
        distSchemaPath,
        JSON.stringify(platform.messages ?? {}, null, 2),
    );

    const distCredsSchemaPath = resolve(
        schemasDir,
        credentialsSchemaRelativePath,
    );
    mkdirSync(dirname(distCredsSchemaPath), { recursive: true });
    writeFileSync(
        distCredsSchemaPath,
        JSON.stringify(platform.credentials ?? {}, null, 2),
    );
}

const baseContextRelativePath = "v1.jsonld";
writeFileSync(
    resolve(contextsDir, baseContextRelativePath),
    JSON.stringify(baseContext, null, 2),
);

// Stage 3: emit canonical lookup maps used by runtime resolution.
// Emit canonical context lookup maps consumed by runtime validators/resolvers.
const contextMapDoc = {
    schemaVersion: packageJson.version,
    generatedAt: new Date().toISOString(),
    contextToPlatformId,
    contextToSchemaId,
    contextToCredentialsSchemaId,
    constants: {
        as2: AS2_BASE_CONTEXT_URL,
        sockethub: SOCKETHUB_BASE_CONTEXT_URL,
    },
};

writeFileSync(
    resolve(mapsDir, "context-map.json"),
    JSON.stringify(contextMapDoc, null, 2),
);
