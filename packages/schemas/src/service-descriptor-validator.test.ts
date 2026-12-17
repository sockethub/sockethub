import { afterEach, describe, expect, it } from "bun:test";
import { setCodegenAvailableForTesting } from "./helpers/codegen.js";
import {
    ServiceDescriptorSchema,
    validateServiceDescriptor,
} from "./service-descriptor.js";

const validDescriptor = {
    name: "sockethub",
    apiVersion: 5,
    platforms: [
        { id: "metadata", apiVersion: 1 },
        { id: "caldav", apiVersion: 0 },
    ],
};

describe("validateServiceDescriptor", () => {
    it("accepts a valid descriptor", () => {
        expect(validateServiceDescriptor(validDescriptor)).toBeTrue();
    });

    it("accepts a descriptor with no platforms", () => {
        expect(
            validateServiceDescriptor({ ...validDescriptor, platforms: [] }),
        ).toBeTrue();
    });

    it("accepts members added by a later server", () => {
        expect(
            validateServiceDescriptor({
                ...validDescriptor,
                documentation: "https://sockethub.org",
                platforms: [{ id: "metadata", apiVersion: 1, label: "Metadata" }],
            }),
        ).toBeTrue();
    });

    for (const apiVersion of [-1, 1.5, "5", null, undefined]) {
        it(`rejects global apiVersion ${String(apiVersion)}`, () => {
            expect(
                validateServiceDescriptor({ ...validDescriptor, apiVersion }),
            ).toBeFalse();
        });

        it(`rejects platform apiVersion ${String(apiVersion)}`, () => {
            expect(
                validateServiceDescriptor({
                    ...validDescriptor,
                    platforms: [{ id: "metadata", apiVersion }],
                }),
            ).toBeFalse();
        });
    }

    it("rejects a descriptor for another service", () => {
        expect(
            validateServiceDescriptor({ ...validDescriptor, name: "other" }),
        ).toBeFalse();
    });

    it("rejects a platform without an id", () => {
        expect(
            validateServiceDescriptor({
                ...validDescriptor,
                platforms: [{ apiVersion: 1 }, { id: "", apiVersion: 1 }],
            }),
        ).toBeFalse();
    });

    it("rejects non-objects and missing members", () => {
        for (const bad of [null, "sockethub", [], {}, { name: "sockethub" }]) {
            expect(validateServiceDescriptor(bad)).toBeFalse();
        }
    });
});

describe("validateServiceDescriptor endpoints", () => {
    const endpoints = { socketIO: "/sockethub", httpActions: "/sockethub-http" };

    it("accepts a descriptor with Socket.IO and HTTP actions paths", () => {
        expect(
            validateServiceDescriptor({ ...validDescriptor, endpoints }),
        ).toBeTrue();
    });

    it("accepts endpoints without HTTP actions", () => {
        expect(
            validateServiceDescriptor({
                ...validDescriptor,
                endpoints: { socketIO: "/sockethub" },
            }),
        ).toBeTrue();
    });

    it("accepts a descriptor without endpoints, as written by older servers", () => {
        expect(validateServiceDescriptor(validDescriptor)).toBeTrue();
    });

    it("accepts endpoint members added by a later server", () => {
        expect(
            validateServiceDescriptor({
                ...validDescriptor,
                endpoints: { ...endpoints, webhooks: "/hooks" },
            }),
        ).toBeTrue();
    });

    it("rejects endpoints without a Socket.IO path", () => {
        expect(
            validateServiceDescriptor({
                ...validDescriptor,
                endpoints: { httpActions: "/sockethub-http" },
            }),
        ).toBeFalse();
    });

    for (const socketIO of [
        "",
        "sockethub",
        "//other.example/sockethub",
        "/\\other.example/sockethub",
        "/\t/other.example/sockethub",
        "/\r\n/other.example/sockethub",
        "/sockethub\t",
        "/socket hub",
        "/sockethub\\x",
        "https://sh.example.org/sockethub",
        { origin: "https://sh.example.org", path: "/sockethub" },
        42,
    ]) {
        it(`rejects Socket.IO endpoint ${JSON.stringify(socketIO)}`, () => {
            expect(
                validateServiceDescriptor({
                    ...validDescriptor,
                    endpoints: { socketIO },
                }),
            ).toBeFalse();
        });
    }

    for (const httpActions of [
        "",
        "sockethub-http",
        "//other.example/sockethub-http",
        "/\\other.example/sockethub-http",
        "/\t/other.example/sockethub-http",
        "/\n\\other.example/sockethub-http",
        "/sockethub http",
        "https://sh.example.org/sockethub-http",
        42,
    ]) {
        it(`rejects HTTP actions endpoint ${JSON.stringify(httpActions)}`, () => {
            expect(
                validateServiceDescriptor({
                    ...validDescriptor,
                    endpoints: { socketIO: "/sockethub", httpActions },
                }),
            ).toBeFalse();
        });
    }
});

describe("validateServiceDescriptor Ajv / CSP fallback parity", () => {
    afterEach(() => {
        setCodegenAvailableForTesting(undefined);
    });

    const validWebPush = { publicKey: "BEl62iUYgUivxIkv69yViEuiBIa", scheduling: true };

    // Each entry names the top-level schema property it exercises (or "root"
    // for non-object / whole-descriptor shapes) so we can verify every property
    // declared in ServiceDescriptorSchema.properties is covered.
    const parityCases: Array<{
        field: string;
        label: string;
        descriptor: unknown;
        expected: boolean;
    }> = [
        // root
        { field: "root", label: "minimal valid descriptor", descriptor: validDescriptor, expected: true },
        { field: "root", label: "null", descriptor: null, expected: false },
        { field: "root", label: "array", descriptor: [], expected: false },
        { field: "root", label: "empty object", descriptor: {}, expected: false },
        { field: "root", label: "unknown top-level member", descriptor: { ...validDescriptor, futureField: { any: "thing" } }, expected: true },

        // name
        { field: "name", label: "valid name", descriptor: { ...validDescriptor, name: "sockethub" }, expected: true },
        { field: "name", label: "wrong name", descriptor: { ...validDescriptor, name: "other" }, expected: false },
        { field: "name", label: "missing name", descriptor: { apiVersion: 5, platforms: [] }, expected: false },

        // apiVersion
        { field: "apiVersion", label: "zero apiVersion", descriptor: { ...validDescriptor, apiVersion: 0 }, expected: true },
        { field: "apiVersion", label: "negative apiVersion", descriptor: { ...validDescriptor, apiVersion: -1 }, expected: false },
        { field: "apiVersion", label: "float apiVersion", descriptor: { ...validDescriptor, apiVersion: 1.5 }, expected: false },
        { field: "apiVersion", label: "string apiVersion", descriptor: { ...validDescriptor, apiVersion: "5" }, expected: false },
        { field: "apiVersion", label: "missing apiVersion", descriptor: { name: "sockethub", platforms: [] }, expected: false },

        // platforms
        { field: "platforms", label: "empty platforms", descriptor: { ...validDescriptor, platforms: [] }, expected: true },
        { field: "platforms", label: "platform with extra member", descriptor: { ...validDescriptor, platforms: [{ id: "irc", apiVersion: 1, label: "IRC" }] }, expected: true },
        { field: "platforms", label: "missing platforms", descriptor: { name: "sockethub", apiVersion: 5 }, expected: false },
        { field: "platforms", label: "non-array platforms", descriptor: { ...validDescriptor, platforms: {} }, expected: false },
        { field: "platforms", label: "platform array item", descriptor: { ...validDescriptor, platforms: [[]] }, expected: false },
        { field: "platforms", label: "platform missing id", descriptor: { ...validDescriptor, platforms: [{ apiVersion: 1 }] }, expected: false },
        { field: "platforms", label: "platform empty id", descriptor: { ...validDescriptor, platforms: [{ id: "", apiVersion: 1 }] }, expected: false },
        { field: "platforms", label: "platform bad apiVersion", descriptor: { ...validDescriptor, platforms: [{ id: "irc", apiVersion: -1 }] }, expected: false },

        // endpoints
        { field: "endpoints", label: "endpoints absent", descriptor: validDescriptor, expected: true },
        { field: "endpoints", label: "endpoints valid with httpActions and extra", descriptor: { ...validDescriptor, endpoints: { socketIO: "/sockethub", httpActions: "/http", extra: true } }, expected: true },
        { field: "endpoints", label: "endpoints null", descriptor: { ...validDescriptor, endpoints: null }, expected: false },
        { field: "endpoints", label: "endpoints array", descriptor: { ...validDescriptor, endpoints: [] }, expected: false },
        { field: "endpoints", label: "endpoints missing socketIO", descriptor: { ...validDescriptor, endpoints: { httpActions: "/http" } }, expected: false },
        { field: "endpoints", label: "endpoints protocol-relative socketIO", descriptor: { ...validDescriptor, endpoints: { socketIO: "//evil.example/x" } }, expected: false },
        { field: "endpoints", label: "endpoints bad httpActions", descriptor: { ...validDescriptor, endpoints: { socketIO: "/sockethub", httpActions: "relative" } }, expected: false },

        // webpush
        { field: "webpush", label: "webpush absent", descriptor: validDescriptor, expected: true },
        { field: "webpush", label: "webpush valid (scheduling true)", descriptor: { ...validDescriptor, webpush: validWebPush }, expected: true },
        { field: "webpush", label: "webpush valid (scheduling false)", descriptor: { ...validDescriptor, webpush: { publicKey: "k", scheduling: false } }, expected: true },
        { field: "webpush", label: "webpush with extra members", descriptor: { ...validDescriptor, webpush: { ...validWebPush, extra: "allowed" } }, expected: true },
        { field: "webpush", label: "webpush empty object", descriptor: { ...validDescriptor, webpush: {} }, expected: false },
        { field: "webpush", label: "webpush null", descriptor: { ...validDescriptor, webpush: null }, expected: false },
        { field: "webpush", label: "webpush array", descriptor: { ...validDescriptor, webpush: [] }, expected: false },
        { field: "webpush", label: "webpush missing publicKey", descriptor: { ...validDescriptor, webpush: { scheduling: true } }, expected: false },
        { field: "webpush", label: "webpush empty publicKey", descriptor: { ...validDescriptor, webpush: { publicKey: "", scheduling: true } }, expected: false },
        { field: "webpush", label: "webpush non-string publicKey", descriptor: { ...validDescriptor, webpush: { publicKey: 123, scheduling: true } }, expected: false },
        { field: "webpush", label: "webpush missing scheduling", descriptor: { ...validDescriptor, webpush: { publicKey: "k" } }, expected: false },
        { field: "webpush", label: "webpush non-boolean scheduling (string)", descriptor: { ...validDescriptor, webpush: { publicKey: "k", scheduling: "true" } }, expected: false },
        { field: "webpush", label: "webpush non-boolean scheduling (number)", descriptor: { ...validDescriptor, webpush: { publicKey: "k", scheduling: 1 } }, expected: false },
    ];

    it("has a rejecting case for every top-level property declared in ServiceDescriptorSchema", () => {
        const schemaProps = Object.keys(ServiceDescriptorSchema.properties).sort();
        const rejectedProps = [
            ...new Set(
                parityCases
                    .filter((c) => !c.expected && c.field !== "root")
                    .map((c) => c.field),
            ),
        ].sort();
        expect(rejectedProps).toEqual(schemaProps);
    });

    for (const { label, descriptor, expected } of parityCases) {
        it(`matches between Ajv and fallback: ${label}`, () => {
            setCodegenAvailableForTesting(true);
            const ajvResult = validateServiceDescriptor(descriptor);
            setCodegenAvailableForTesting(false);
            const fallbackResult = validateServiceDescriptor(descriptor);

            expect(ajvResult).toBe(expected);
            expect(fallbackResult).toBe(ajvResult);
        });
    }
});
