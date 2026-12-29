import { fileURLToPath } from "node:url";
import { type RedisConfig, redisCheck } from "@sockethub/data-layer";
import { createLogger } from "@sockethub/logger";
import {
    addPlatformContext,
    addPlatformSchema,
    InternalObjectTypesList,
    setValidationErrorOptions,
} from "@sockethub/schemas";
import chalk from "chalk";
import config from "../config.js";
import { EXAMPLES_PATH } from "../server-info.js";
import { SOCKETHUB_VERSION } from "../version.js";
import loadPlatforms, {
    type PlatformMap,
    type PlatformSchemaRegistry,
    type PlatformStruct,
} from "./load-platforms.js";

const log = createLogger("server:bootstrap:init");

export interface IInitObject {
    version: string;
    platforms: PlatformMap;
}

interface PrintSettingsInfoOptions {
    log?: (message?: unknown, ...optionalParams: Array<unknown>) => void;
    exit?: (code?: number) => unknown;
}

function getExecutablePath(): string {
    // Primary: use the actual invoked script path
    if (process.argv[1]) {
        return process.argv[1];
    }
    // Fallback: resolve from import.meta.url
    return fileURLToPath(import.meta.url);
}

export function printSettingsInfo(
    version: string,
    platforms: Map<string, PlatformStruct>,
    options: PrintSettingsInfoOptions = {},
) {
    const logFn = options.log ?? console.log;
    const exitFn = options.exit ?? process.exit;
    const execPath = getExecutablePath();

    logFn(`${chalk.cyan("sockethub")} ${version}`);
    logFn(`${chalk.cyan("executable:")} ${execPath}`);

    const wsUrl = `ws://${config.get("sockethub:host")}:${config.get("sockethub:port")}${config.get("sockethub:path")}`;
    logFn(`${chalk.cyan("websocket:")} ${chalk.blue(wsUrl)}`);

    const examplesUrl = `${config.get("public:protocol")}://${config.get(
        "public:host",
    )}:${config.get("public:port")}${EXAMPLES_PATH}`;
    logFn(
        `${chalk.cyan("examples:")} ${config.get("examples") ? chalk.blue(examplesUrl) : "disabled"}`,
    );

    logFn(`${chalk.cyan("redis URL:")} ${chalk.blue(config.get("redis:url"))}`);

    logFn(
        `${chalk.cyan("platforms:")} ${Array.from(platforms.keys()).join(", ")}`,
    );

    if (platforms.size > 0) {
        for (const platform of platforms.values()) {
            logFn();
            logFn(chalk.green(`- ${platform.moduleName}`));
            logFn(` ${chalk.dim("version:")} ${platform.version}`);
            logFn(
                ` ${chalk.dim("AS types:")} ${platform.types.map((t) => chalk.yellow(t)).join(", ")}`,
            );
            if (platform.modulePath) {
                logFn(` ${chalk.dim("path:")} ${platform.modulePath}`);
            }
        }
    }
    logFn();
    exitFn();
}

// All callers await the same initialization, including any discovery failure.
let initialization: Promise<IInitObject> | undefined;

export default function getInitObject(
    initFunc: () => Promise<IInitObject> = __loadInit,
): Promise<IInitObject> {
    if (!initialization) {
        setValidationErrorOptions({ excludeTypes: InternalObjectTypesList });
        initialization = initFunc().then(async (init) => {
            await registerPlatforms(init);
            return init;
        });
    }
    return initialization;
}

export async function registerPlatforms(initObj: IInitObject): Promise<void> {
    for (const [_platformId, platform] of initObj.platforms) {
        const schemas: PlatformSchemaRegistry = platform.schemas;
        addPlatformContext(platform.id, schemas.contextUrl);
        if (schemas.credentials !== undefined) {
            addPlatformSchema(
                schemas.credentials,
                `${platform.id}/credentials`,
            );
        }
        if (schemas.messages !== undefined) {
            addPlatformSchema(schemas.messages, `${platform.id}/messages`);
        }
        if (schemas.responses !== undefined) {
            addPlatformSchema(schemas.responses, `${platform.id}/responses`);
        }
    }
}

async function __loadInit(): Promise<IInitObject> {
    log.debug("running init routines");
    const version = SOCKETHUB_VERSION;
    const platforms = await loadPlatforms(
        config.get("platforms") as Array<string>,
    );

    await redisCheck(config.get("redis") as RedisConfig);

    // --info is a one-shot command-line action, not a config setting, so it
    // is read from argv rather than the config schema.
    if (process.argv.includes("--info")) {
        printSettingsInfo(version, platforms);
    }
    log.debug("finished init routines");
    return {
        version: version,
        platforms: platforms,
    };
}

export function __clearInit() {
    initialization = undefined;
}
