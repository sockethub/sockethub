/** The running server's version, including an optional image build identifier. */

import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const packageJson = require("../package.json");

// The `sockethub` CLI sets SOCKETHUB_RELEASE_VERSION to its own version, which
// names the release. This package's version only moves when this package does.
export const SOCKETHUB_VERSION: string =
    packageJson.buildVersion ??
    process.env.SOCKETHUB_RELEASE_VERSION ??
    packageJson.version;

// major[.minor[.patch]] with optional prerelease and build metadata.
const SEMVER_MAJOR_PATTERN =
    /^v?(\d+)(?:\.\d+){0,2}(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

/**
 * Derive a public API version from a package SemVer string: the major version.
 * Breaking API changes always require a major bump (prereleases included), so
 * the major is the compatibility number clients check, and the exact release
 * never has to be published. `5.2.1` and `5.0.0-alpha.24` both report `5`.
 *
 * The whole string must be well formed, so malformed metadata (`1.invalid`,
 * `1.`, `1+`) is rejected instead of being published as an API version. Minor
 * and patch may be omitted: the platform schema only requires `version` to be
 * a string, and third-party platforms do declare versions such as `1.0`.
 */
export function apiVersionFromSemver(version: string): number {
    const match = SEMVER_MAJOR_PATTERN.exec(version.trim());
    const major = match ? Number(match[1]) : Number.NaN;
    if (!Number.isSafeInteger(major)) {
        throw new Error(`cannot derive API version from "${version}"`);
    }
    return major;
}

/** The global Sockethub API version published to clients. */
export const SOCKETHUB_API_VERSION: number = apiVersionFromSemver(
    packageJson.version,
);

/**
 * The Sentry release identifier to report when the deployment has not set one
 * explicitly. Derived from the running package version so a deployment does
 * not have to be told, out of band, which version it is running.
 */
export function defaultSentryRelease(): string {
    return `sockethub@${SOCKETHUB_VERSION}`;
}
