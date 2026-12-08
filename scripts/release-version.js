#!/usr/bin/env bun

/**
 * Choose and write the package versions for a release.
 *
 * Usage:
 *   bun scripts/release-version.js <bump> [preid]
 *     Bump the packages this release has to publish, and print a Markdown
 *     table of them. <bump> is prerelease, prepatch, preminor, premajor,
 *     patch, minor or major.
 *   bun scripts/release-version.js --check
 *     Fail if the versions in the working tree cannot be released as they are.
 *
 * Only these packages get a new version; every other package keeps its version
 * and is not published again:
 *   - a package whose files changed since the last `vX.Y.Z` tag, apart from
 *     Markdown and tests,
 *   - a package that contains an npm library which `bun.lock` has moved to
 *     another version since then,
 *   - a package that contains the build output of a bumped package (EMBEDS),
 *   - a package whose range on a bumped package no longer matches,
 *   - a package still on a prerelease version, when the release is stable,
 *   - `sockethub`, whose version names the release.
 *
 * `sockethub` takes the requested bump. Every other package takes its own from
 * the commits that touched it: a breaking change is a major, `feat` a minor,
 * anything else a patch.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import semver from "semver";

export const RELEASE_PACKAGE = "sockethub";

// The client's browser bundles inline the schemas, the server ships a copy of
// the client bundle in `res/`, and the examples site is built with both. None
// picks up a new version of the other through npm, so each is published again
// when the other is.
export const EMBEDS = {
    "@sockethub/client": ["@sockethub/schemas"],
    "@sockethub/examples": ["@sockethub/client", "@sockethub/schemas"],
    "@sockethub/server": ["@sockethub/client"],
};

// The builds copy npm libraries into the published files, so a release ships
// the versions in bun.lock, which are the ones it was tested with. Left to
// npm, an install picks the newest version each range allows, and that has
// broken XMPP sign-in before (sasl-scram-sha-1 1.4.0). A package therefore
// has to be published again when bun.lock moves one of its libraries.

// The examples site is built from its devDependencies. These only test it.
const SITE = "@sockethub/examples";
const SITE_TOOLS = ["@playwright/test", "svelte-check", "vitest"];

// Libraries that load another one without declaring it, so bun.lock has no
// link between them. The test suite fails when a build copies in a library
// that is missing here.
const UNDECLARED = { debug: ["supports-color"] };

// Files that do not reach the published package
const IGNORED = ["**/*.md", "**/*.test.*", "**/test/**", "**/tests/**"];

const DEPENDENCY_TYPES = [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
];

const LEVELS = ["patch", "minor", "major"];
const REASONS = {
    patch: "changed",
    minor: "new feature",
    major: "breaking change",
};

const KINDS = {
    patch: "change",
    minor: "new feature",
    major: "breaking change",
};

const isPrerelease = (version) => semver.prerelease(version) !== null;

/** The bump a commit asks for, from its Conventional Commits subject and body. */
export function commitLevel(subject, body = "") {
    if (/^\w+(\([^)]*\))?!:/.test(subject)) return "major";
    if (/^BREAKING[ -]CHANGE:/m.test(body)) return "major";
    if (/^feat(\([^)]*\))?:/.test(subject)) return "minor";
    return "patch";
}

/**
 * The npm libraries a package's build copies in, read from bun.lock.
 * Workspace packages are left out; EMBEDS and the ranges cover those. So is a
 * library the build scripts keep out with `--external`, which npm installs
 * instead.
 *
 * @param lock     bun.lock, parsed
 * @param dir      the package's directory, as bun.lock names its workspace
 * @param manifest the package.json
 * @returns `libraries`, each as `name@version`, and a `fingerprint`: every
 *          installed copy the build can reach, numbered in the order it is
 *          reached, with its version and the copies it loads. It changes when
 *          a version moves, when a library starts loading another copy, and
 *          when a copy is added or dropped. It stays the same when bun.lock
 *          only keeps the same copies in other places.
 */
export function bundledLibraries(lock, dir, manifest) {
    const workspace = lock.workspaces?.[dir] ?? {};
    const site = manifest.name === SITE;
    const external = new Set(
        Object.values(manifest.scripts ?? {}).flatMap((script) =>
            [...script.matchAll(/--external[ =]'?([^'\s]+)/g)].map(
                ([, name]) => name,
            ),
        ),
    );
    const libraries = new Set();
    // bun.lock key of each copy, to the number it was given
    const numbers = new Map();
    const copies = [];

    /** `[name, number]` for the copy that `name` resolves to from `path`. */
    function load(path, name) {
        if (external.has(name)) return undefined;
        // bun.lock keys a nested copy by the packages that lead to it, so
        // look beside the dependent first and then further out
        let at = path;
        while (at.length > 0 && !lock.packages[[...at, name].join("/")]) {
            at = at.slice(0, -1);
        }
        const key = [...at, name].join("/");
        const entry = lock.packages[key];
        if (!entry || entry[0].includes("@workspace:")) return undefined;
        if (!numbers.has(key)) {
            const number = numbers.size;
            numbers.set(key, number);
            libraries.add(entry[0]);
            const info = entry.find((part) => typeof part === "object") ?? {};
            const loads = [
                ...Object.keys({
                    ...info.dependencies,
                    ...info.optionalDependencies,
                    ...info.peerDependencies,
                }),
                ...(UNDECLARED[name] ?? []),
            ]
                .sort()
                .map((dependency) => load([...at, name], dependency))
                .filter(Boolean);
            copies[number] = [entry[0], loads];
        }
        return [name, numbers.get(key)];
    }

    const fingerprint = Object.keys(
        workspace[site ? "devDependencies" : "dependencies"] ?? {},
    )
        .filter((name) => !(site && SITE_TOOLS.includes(name)))
        .sort()
        .map((name) => load([workspace.name], name))
        .filter(Boolean);

    // The server's `build:res` copies the browser file out of the root's
    // socket.io-client into `res/`. That file is built already, so what the
    // client loads does not reach it.
    const [client] = lock.packages["socket.io-client"] ?? [];
    if (manifest.name === "@sockethub/server" && client) {
        libraries.add(client);
        fingerprint.push(["res", client]);
    }

    return {
        libraries: [...libraries].sort(),
        // JSON keeps a name or version with a space in it from reading as two
        fingerprint: JSON.stringify([fingerprint, copies]),
    };
}

/**
 * The version a package moves to for a change of the given level.
 *
 * @param prerelease whether the release is a prerelease
 * @param preid      prerelease identifier, for a prerelease
 */
function nextVersion(version, level, prerelease, preid) {
    // On a prerelease this ends it: 1.2.0-beta.3 becomes 1.2.0, or 2.0.0
    // when the commits since then ask for a major
    if (!prerelease) return semver.inc(version, level);
    // A prerelease that already leads to a big enough release moves to its
    // next number: 1.2.0-beta.3 covers a patch or a minor, not a major
    const { minor, patch } = semver.parse(version);
    const covered =
        isPrerelease(version) &&
        (level === "patch" ||
            (patch === 0 && (level === "minor" || minor === 0)));
    return semver.inc(version, covered ? "prerelease" : `pre${level}`, preid);
}

/**
 * Work out the release and apply it to the manifests.
 *
 * @param manifests the package.json of every published package; edited in place
 * @param changes   Map of package name to the level its commits ask for, for
 *                  each package whose files changed since the last release
 * @param libraries names of the packages that contain an npm library whose
 *                  version moved since the last release
 * @param bump      the bump requested for the release
 * @param preid     prerelease identifier, for the `pre*` bumps
 * @returns Map of package name to { from, to, reason } for each bumped package
 */
export function planRelease({
    manifests,
    changes,
    libraries = [],
    bump,
    preid,
}) {
    const byName = new Map(
        manifests.map((manifest) => [manifest.name, manifest]),
    );
    const prerelease = bump.startsWith("pre");
    const plan = new Map();

    function add(name, level, reason) {
        if (plan.has(name)) return false;
        const manifest = byName.get(name);
        const to =
            name === RELEASE_PACKAGE
                ? semver.inc(manifest.version, bump, preid)
                : nextVersion(manifest.version, level, prerelease, preid);
        if (!to) {
            throw new Error(
                `Cannot bump ${name}@${manifest.version} with "${bump}"`,
            );
        }
        plan.set(name, { from: manifest.version, to, reason });
        return true;
    }

    for (const [name, level] of changes) add(name, level, REASONS[level]);
    for (const name of libraries) add(name, "patch", "library updated");
    if (!prerelease) {
        for (const { name, version } of manifests) {
            if (isPrerelease(version))
                add(name, "patch", "first stable version");
        }
    }
    add(RELEASE_PACKAGE, "patch", "names the release");

    const workspaceRanges = (manifest) =>
        DEPENDENCY_TYPES.flatMap((type) =>
            Object.entries(manifest[type] ?? {}),
        ).filter(([name]) => byName.has(name));

    for (let grew = true; grew; ) {
        grew = false;
        for (const manifest of manifests) {
            if (plan.has(manifest.name)) continue;
            const embedded = (EMBEDS[manifest.name] ?? []).find((name) =>
                plan.has(name),
            );
            const unmatched = workspaceRanges(manifest).find(
                ([name, range]) =>
                    plan.has(name) &&
                    !semver.satisfies(plan.get(name).to, range),
            )?.[0];
            if (embedded) {
                grew = add(manifest.name, "patch", `contains ${embedded}`);
            } else if (unmatched) {
                grew = add(manifest.name, "patch", `depends on ${unmatched}`);
            }
        }
    }

    for (const [name, { to }] of plan) byName.get(name).version = to;

    // A bumped package asks for the new version of every package bumped with
    // it: that is what it was built and tested against, and its code may
    // already rely on it. A range on a package that was not bumped stays.
    for (const name of plan.keys()) {
        const manifest = byName.get(name);
        for (const type of DEPENDENCY_TYPES) {
            for (const [dependency, range] of Object.entries(
                manifest[type] ?? {},
            )) {
                // Only `1.2.3`, `^1.2.3` and `~1.2.3` are rewritten; any other
                // range is hand-written and --check reports it if it is wrong
                const [, operator, base] =
                    range.match(/^([\^~]?)(\d\S*)$/) ?? [];
                if (!byName.has(dependency) || !semver.valid(base)) continue;
                const { version } = byName.get(dependency);
                if (plan.has(dependency) || !semver.satisfies(version, range)) {
                    manifest[type][dependency] = operator + version;
                }
            }
        }
    }

    // `sockethub` lists every package at its exact version, so installing a
    // release installs that set, and its diff shows what the release moved
    const release = byName.get(RELEASE_PACKAGE);
    release.dependencies = Object.fromEntries(
        Object.entries({
            ...release.dependencies,
            ...Object.fromEntries(
                manifests
                    .filter(({ name }) => name !== RELEASE_PACKAGE)
                    .map(({ name, version }) => [name, version]),
            ),
        }).sort(([a], [b]) => a.localeCompare(b)),
    );

    return plan;
}

/**
 * Reasons the manifests cannot be released as they are.
 *
 * @param manifests       the package.json of every published package
 * @param changes         Map of package name to the level its commits ask
 *                        for, for each package changed since the last release
 * @param previousVersion function from package name to its version at the last
 *                        release, or undefined when it did not exist then
 */
export function findProblems({ manifests, changes, previousVersion }) {
    const byName = new Map(
        manifests.map((manifest) => [manifest.name, manifest]),
    );
    const problems = [];
    const again =
        "This happens when a pull request merges while a release PR is open: run Prepare Release again.";

    /** Whether a package that was in the last release has a new version. */
    const bumped = (name) => {
        const previous = previousVersion(name);
        return (
            byName.has(name) &&
            previous !== undefined &&
            !semver.eq(previous, byName.get(name).version)
        );
    };

    // Whether or not anything changed: `prerelease alpha` on a beta does this
    for (const { name, version } of manifests) {
        const previous = previousVersion(name);
        if (previous && semver.lt(version, previous)) {
            problems.push(
                `${name} went back from ${previous} to ${version}. A new prerelease label has to sort after the current one, as rc does after beta.`,
            );
        }
    }

    for (const [name, level] of changes) {
        const { version } = byName.get(name);
        const previous = previousVersion(name);
        if (previous === undefined || semver.lt(version, previous)) continue;
        // Not `===`: build metadata after a `+` does not make a new version
        if (semver.eq(previous, version)) {
            problems.push(
                `${name} changed since the last release but is still ${version}. Publishing now would leave the change unreleased. ${again}`,
            );
            continue;
        }
        // `sockethub` takes the bump chosen for the release, not its commits'
        if (name === RELEASE_PACKAGE) continue;
        // Compare the releases the two versions lead to, so that the
        // prerelease label and number do not matter: 2.3.0-beta.0 leads to
        // 2.3.0, which is what a new feature since 2.2.1-beta.3 needs
        const needed = semver.inc(previous, level);
        const { major, minor, patch } = semver.parse(version);
        if (semver.lt(`${major}.${minor}.${patch}`, needed)) {
            problems.push(
                `${name} has a ${KINDS[level]} since ${previous}, which needs ${needed} or higher, or a prerelease of that, but it is ${version}. ${again}`,
            );
        }
    }

    for (const [name, embedded] of Object.entries(EMBEDS)) {
        // A package new in this release is published whole
        if (!byName.has(name) || previousVersion(name) === undefined) continue;
        if (bumped(name)) continue;
        for (const inner of embedded.filter(bumped)) {
            problems.push(
                `${name} contains ${inner}, which is now ${byName.get(inner).version}, but ${name} is still ${byName.get(name).version}. Bump it too, or it keeps shipping the old ${inner}.`,
            );
        }
    }

    const pins = byName.get(RELEASE_PACKAGE).dependencies ?? {};
    for (const { name, version } of manifests) {
        if (name !== RELEASE_PACKAGE && pins[name] !== version) {
            problems.push(
                `${RELEASE_PACKAGE} pins ${name} at ${pins[name] ?? "nothing"}, but that package is ${version}.`,
            );
        }
    }
    for (const name of Object.keys(pins)) {
        if (!byName.has(name) && previousVersion(name) !== undefined) {
            problems.push(
                `${RELEASE_PACKAGE} still pins ${name}, which is no longer a package here. Remove it from the dependencies of ${RELEASE_PACKAGE}.`,
            );
        }
    }

    for (const manifest of manifests) {
        if (manifest.name === RELEASE_PACKAGE) continue;
        for (const type of DEPENDENCY_TYPES) {
            for (const [dependency, range] of Object.entries(
                manifest[type] ?? {},
            )) {
                const actual = byName.get(dependency)?.version;
                if (!actual || range.startsWith("workspace:")) continue;
                const [, operator, base] =
                    range.match(/^([\^~]?)(\d\S*)$/) ?? [];
                if (!semver.satisfies(actual, range)) {
                    problems.push(
                        `${manifest.name} asks for ${dependency}@${range}, which ${actual} does not match.`,
                    );
                } else if (
                    semver.valid(base) &&
                    !semver.eq(base, actual) &&
                    bumped(manifest.name) &&
                    bumped(dependency)
                ) {
                    // What planRelease writes: built against it, so ask for it
                    problems.push(
                        `${manifest.name} and ${dependency} are both in this release, so ${manifest.name} has to ask for ${dependency}@${operator}${actual}, not ${range}.`,
                    );
                }
            }
        }
    }

    return problems;
}

/** The Markdown table of what a release bumps. */
export function summarize(plan) {
    const rows = [...plan]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(
            ([name, { from, to, reason }]) =>
                `| \`${name}\` | ${from} | ${to} | ${reason} |`,
        );
    return [
        "| Package | From | To | Why |",
        "| --- | --- | --- | --- |",
        ...rows,
    ].join("\n");
}

const git = (...args) =>
    execFileSync("git", args, {
        encoding: "utf8",
        // bun.lock at a tag is larger than the default buffer
        maxBuffer: 64 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
    }).trim();

function loadPackages() {
    return readdirSync("packages")
        .map((dir) => `packages/${dir}`)
        .filter((dir) => existsSync(`${dir}/package.json`))
        .map((dir) => ({
            dir,
            manifest: JSON.parse(readFileSync(`${dir}/package.json`, "utf8")),
        }))
        .filter(({ manifest }) => !manifest.private);
}

/** The last release tag before HEAD, leaving out the one being released. */
function previousTag(exclude) {
    try {
        return git(
            "describe",
            "--tags",
            "--abbrev=0",
            "--match",
            "v[0-9]*",
            ...(exclude ? ["--exclude", exclude] : []),
        );
    } catch {
        return "";
    }
}

/** Package name to commit level, for each package changed since the tag. */
function changesSince(tag, packages) {
    const changes = new Map();
    for (const { dir, manifest } of packages) {
        // Without an earlier release everything is new
        if (!tag) {
            changes.set(manifest.name, "patch");
            continue;
        }
        const paths = [
            dir,
            ...IGNORED.map((pattern) => `:(exclude,glob)${dir}/${pattern}`),
        ];
        if (!git("diff", "--name-only", tag, "HEAD", "--", ...paths)) continue;
        const commits = git(
            "log",
            "--format=%s%x00%b%x1e",
            `${tag}..HEAD`,
            "--",
            ...paths,
        )
            .split("\x1e")
            .map((commit) => commit.trim().split("\x00"))
            .filter(([subject]) => subject);
        const level = Math.max(
            0,
            ...commits.map(([subject, body]) =>
                LEVELS.indexOf(commitLevel(subject, body)),
            ),
        );
        changes.set(manifest.name, LEVELS[level]);
    }
    return changes;
}

/** Names of the packages that contain an npm library moved since the tag. */
function librariesMovedSince(tag, packages) {
    if (!tag) return [];
    const now = Bun.JSONC.parse(readFileSync("bun.lock", "utf8"));
    let then = { packages: {} };
    try {
        then = Bun.JSONC.parse(git("show", `${tag}:bun.lock`));
    } catch {
        // No readable lockfile at the tag: every library counts as moved
    }
    return packages
        .filter(({ dir, manifest }) => {
            const fingerprint = (lock) =>
                bundledLibraries(lock, dir, manifest).fingerprint;
            return fingerprint(now) !== fingerprint(then);
        })
        .map(({ manifest }) => manifest.name);
}

function check() {
    const packages = loadPackages();
    const manifests = packages.map(({ manifest }) => manifest);
    const release = manifests.find(({ name }) => name === RELEASE_PACKAGE);
    const tag = previousTag(`v${release.version}`);
    // By name, not by directory: a package may have moved since, or another
    // one may have lived where it is now
    const previous = new Map();
    for (const dir of tag
        ? git("ls-tree", "--name-only", tag, "packages/").split("\n")
        : []) {
        try {
            const { name, version } = JSON.parse(
                git("show", `${tag}:${dir}/package.json`),
            );
            previous.set(name, version);
        } catch {
            // Not a package
        }
    }

    const problems = findProblems({
        manifests,
        changes: new Map(
            tag
                ? [
                      ...librariesMovedSince(tag, packages).map((name) => [
                          name,
                          "patch",
                      ]),
                      ...changesSince(tag, packages),
                  ]
                : [],
        ),
        previousVersion: (name) => previous.get(name),
    });

    if (problems.length > 0) {
        console.error(
            `Not ready to release (compared with ${tag || "no tag"}):\n`,
        );
        for (const problem of problems) console.error(`  - ${problem}`);
        process.exit(1);
    }
    console.error(
        `✅ Package versions are ready to release (since ${tag || "no tag"})`,
    );
}

function bumpVersions(bump, preid) {
    const packages = loadPackages();
    const tag = previousTag();
    const plan = planRelease({
        manifests: packages.map(({ manifest }) => manifest),
        changes: changesSince(tag, packages),
        libraries: librariesMovedSince(tag, packages),
        bump,
        preid: preid || undefined,
    });

    for (const { dir, manifest } of packages) {
        if (!plan.has(manifest.name)) continue;
        writeFileSync(
            `${dir}/package.json`,
            `${JSON.stringify(manifest, null, 2)}\n`,
        );
    }

    console.error(`Previous release: ${tag || "none"}`);
    console.log(summarize(plan));
}

if (import.meta.main) {
    const [bump, preid] = process.argv.slice(2);
    if (bump === "--check") {
        check();
    } else if (semver.RELEASE_TYPES.includes(bump)) {
        // semver cannot count on from a label with a dot in it, like beta.7
        if (preid && !/^[a-z][0-9a-z-]*$/i.test(preid)) {
            console.error(
                `"${preid}" cannot be a prerelease label: use letters, digits and hyphens, starting with a letter, as in alpha, beta or rc.`,
            );
            process.exit(1);
        }
        bumpVersions(bump, preid);
    } else {
        console.error(
            "Usage: bun scripts/release-version.js <bump> [preid] | --check",
        );
        process.exit(1);
    }
}
