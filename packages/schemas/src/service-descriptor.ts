import Ajv, { type ValidateFunction } from "ajv";
import {
    isCodegenAvailable,
    warnCodegenUnavailable,
} from "./helpers/codegen.js";
import {
    type ServiceDescriptor,
    ServiceDescriptorSchema,
    type ServiceEndpoints,
} from "./schemas/service-descriptor.js";

let ajv: Ajv | undefined;
let validator: ValidateFunction<ServiceDescriptor> | undefined;

/**
 * Type guard for a server's service descriptor. Validates with Ajv when code
 * generation is available and falls back to a structural check when a Content
 * Security Policy blocks it.
 */
export function validateServiceDescriptor(
    descriptor: unknown,
): descriptor is ServiceDescriptor {
    if (!isCodegenAvailable()) {
        warnCodegenUnavailable();
        return isServiceDescriptorShape(descriptor);
    }
    if (!ajv) {
        ajv = new Ajv({ strictTypes: false, allErrors: true });
    }
    validator ??= ajv.compile<ServiceDescriptor>(ServiceDescriptorSchema);
    return validator(descriptor);
}

/**
 * Structural fallback used when code generation (and therefore Ajv) is
 * unavailable. Accepts and rejects the same descriptors as
 * ServiceDescriptorSchema, including its optional members.
 */
function isServiceDescriptorShape(
    descriptor: unknown,
): descriptor is ServiceDescriptor {
    if (!isPlainObject(descriptor)) {
        return false;
    }
    if (descriptor.name !== "sockethub") {
        return false;
    }
    if (!isApiVersion(descriptor.apiVersion)) {
        return false;
    }
    if (!Array.isArray(descriptor.platforms)) {
        return false;
    }
    for (const platform of descriptor.platforms) {
        if (!isPlainObject(platform)) {
            return false;
        }
        if (!isNonEmptyString(platform.id)) {
            return false;
        }
        if (!isApiVersion(platform.apiVersion)) {
            return false;
        }
    }
    if (descriptor.endpoints !== undefined) {
        if (!isPlainObject(descriptor.endpoints)) {
            return false;
        }
        if (!isAbsolutePath(descriptor.endpoints.socketIO)) {
            return false;
        }
        if (
            descriptor.endpoints.httpActions !== undefined &&
            !isAbsolutePath(descriptor.endpoints.httpActions)
        ) {
            return false;
        }
    }
    if (descriptor.webpush !== undefined) {
        if (!isPlainObject(descriptor.webpush)) {
            return false;
        }
        if (!isNonEmptyString(descriptor.webpush.publicKey)) {
            return false;
        }
        if (typeof descriptor.webpush.scheduling !== "boolean") {
            return false;
        }
    }
    return true;
}

/** A non-array, non-null object (matches the schema's `type: "object"`). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A string of at least one character (matches the schema's `nonEmptyString`). */
function isNonEmptyString(value: unknown): value is string {
    return typeof value === "string" && value.length > 0;
}

/** Whether `value` is a Sockethub API version: a non-negative integer. */
function isApiVersion(value: unknown): boolean {
    return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

/**
 * A server-absolute path: a single leading "/" with no whitespace or backslash
 * (matches ServiceDescriptorSchema's `absolutePath`).
 */
function isAbsolutePath(value: unknown): boolean {
    return typeof value === "string" && /^\/(?![/\\])[^\s\\]*$/.test(value);
}

export { ServiceDescriptorSchema };
export type { ServiceDescriptor, ServiceEndpoints };
