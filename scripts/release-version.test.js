import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import {
    bundledLibraries,
    EMBEDS,
    commitLevel,
    findProblems,
    planRelease,
    summarize,
} from "./release-version.js";

/** A small workspace shaped like the real one, on stable versions. */
function workspace(versions = {}) {
    const version = (name, fallback) => versions[name] ?? fallback;
    return [
        {
            name: "sockethub",
            version: version("sockethub", "5.0.1"),
            dependencies: {
                "@sockethub/client": "5.0.0",
                "@sockethub/examples": "1.0.0",
                "@sockethub/platform-irc": "4.1.0",
                "@sockethub/schemas": "3.0.0",
                "@sockethub/server": "5.0.0",
                "@sockethub/util": "2.2.0",
            },
        },
        {
            name: "@sockethub/server",
            version: version("@sockethub/server", "5.0.0"),
            dependencies: {
                "@sockethub/client": "^5.0.0",
                "@sockethub/schemas": "^3.0.0",
                "@sockethub/util": "^2.2.0",
            },
            optionalDependencies: { "@sockethub/platform-irc": "^4.1.0" },
        },
        {
            name: "@sockethub/client",
            version: version("@sockethub/client", "5.0.0"),
            dependencies: { "@sockethub/schemas": "^3.0.0" },
        },
        {
            name: "@sockethub/examples",
            version: version("@sockethub/examples", "1.0.0"),
            dependencies: { "@sockethub/schemas": "^3.0.0" },
            devDependencies: { "@sockethub/client": "^5.0.0" },
        },
        {
            name: "@sockethub/platform-irc",
            version: version("@sockethub/platform-irc", "4.1.0"),
            dependencies: {
                "@sockethub/util": "^2.2.0",
                "irc-socket": "^1.0.0",
            },
            peerDependencies: { "@sockethub/server": "^5.0.0" },
            devDependencies: { "@sockethub/schemas": "^3.0.0" },
        },
        {
            name: "@sockethub/schemas",
            version: version("@sockethub/schemas", "3.0.0"),
        },
        {
            name: "@sockethub/util",
            version: version("@sockethub/util", "2.2.0"),
        },
    ];
}

const versions = (manifests) =>
    Object.fromEntries(manifests.map(({ name, version }) => [name, version]));
const find = (manifests, name) => manifests.find((m) => m.name === name);

describe("commitLevel", () => {
    it("reads the bump from a Conventional Commits message", () => {
        expect(commitLevel("fix(util): handle empty host")).toBe("patch");
        expect(commitLevel("chore(deps): bump undici")).toBe("patch");
        expect(commitLevel("feat(client): add reconnect")).toBe("minor");
        expect(commitLevel("feat: add an article platform (#1434)")).toBe(
            "minor",
        );
        expect(commitLevel("feat(client)!: remove connect()")).toBe("major");
        expect(commitLevel("refactor!: drop Node 18")).toBe("major");
        expect(
            commitLevel(
                "fix: rename field",
                "BREAKING CHANGE: `id` is now `uid`",
            ),
        ).toBe("major");
    });
});

describe("planRelease", () => {
    it("bumps only sockethub and the package that was fixed", () => {
        const manifests = workspace();
        const plan = planRelease({
            manifests,
            changes: new Map([["@sockethub/util", "patch"]]),
            bump: "patch",
        });

        expect([...plan.keys()].sort()).toEqual([
            "@sockethub/util",
            "sockethub",
        ]);
        expect(versions(manifests)).toEqual({
            sockethub: "5.0.2",
            "@sockethub/server": "5.0.0",
            "@sockethub/client": "5.0.0",
            "@sockethub/examples": "1.0.0",
            "@sockethub/platform-irc": "4.1.0",
            "@sockethub/schemas": "3.0.0",
            "@sockethub/util": "2.2.1",
        });
    });

    it("pins every package at its exact version in sockethub", () => {
        const manifests = workspace();
        delete find(manifests, "sockethub").dependencies["@sockethub/util"];
        planRelease({
            manifests,
            changes: new Map([["@sockethub/util", "patch"]]),
            bump: "patch",
        });

        expect(find(manifests, "sockethub").dependencies).toEqual({
            "@sockethub/client": "5.0.0",
            "@sockethub/examples": "1.0.0",
            "@sockethub/platform-irc": "4.1.0",
            "@sockethub/schemas": "3.0.0",
            "@sockethub/server": "5.0.0",
            "@sockethub/util": "2.2.1",
        });
    });

    it("gives each changed package the bump its own commits ask for", () => {
        const manifests = workspace();
        find(manifests, "@sockethub/platform-irc").devDependencies[
            "@sockethub/schemas"
        ] = "3.0.0 - 3.9.0";
        planRelease({
            manifests,
            changes: new Map([
                ["@sockethub/util", "minor"],
                ["@sockethub/platform-irc", "patch"],
                ["@sockethub/server", "minor"],
            ]),
            bump: "minor",
        });

        expect(versions(manifests)).toMatchObject({
            sockethub: "5.1.0",
            "@sockethub/util": "2.3.0",
            "@sockethub/platform-irc": "4.1.1",
            "@sockethub/server": "5.1.0",
        });
        // The platform was built against the server and util bumped with it,
        // so it asks for those. Its other ranges stay as they are.
        const irc = find(manifests, "@sockethub/platform-irc");
        expect(irc.devDependencies["@sockethub/schemas"]).toBe("3.0.0 - 3.9.0");
        expect(irc.peerDependencies["@sockethub/server"]).toBe("^5.1.0");
        expect(irc.dependencies).toEqual({
            "@sockethub/util": "^2.3.0",
            "irc-socket": "^1.0.0",
        });
        // The client was not bumped, so the server's range on it stays
        const server = find(manifests, "@sockethub/server");
        expect(server.dependencies["@sockethub/client"]).toBe("^5.0.0");
        expect(server.dependencies["@sockethub/util"]).toBe("^2.3.0");
    });

    it("also bumps the packages that contain a changed package", () => {
        const manifests = workspace();
        const plan = planRelease({
            manifests,
            changes: new Map([["@sockethub/schemas", "minor"]]),
            bump: "minor",
        });

        // The client inlines the schemas, the server ships the client, and
        // the examples site is built with both
        expect(plan.get("@sockethub/client").reason).toBe(
            "contains @sockethub/schemas",
        );
        expect(plan.get("@sockethub/server").reason).toBe(
            "contains @sockethub/client",
        );
        expect(versions(manifests)).toMatchObject({
            "@sockethub/schemas": "3.1.0",
            "@sockethub/client": "5.0.1",
            "@sockethub/examples": "1.0.1",
            "@sockethub/server": "5.0.1",
            "@sockethub/platform-irc": "4.1.0",
        });
    });

    it("bumps a package whose library moved, and what contains it", () => {
        const manifests = workspace();
        const plan = planRelease({
            manifests,
            changes: new Map(),
            libraries: ["@sockethub/schemas"],
            bump: "patch",
        });

        expect(plan.get("@sockethub/schemas")).toEqual({
            from: "3.0.0",
            to: "3.0.1",
            reason: "library updated",
        });
        expect([...plan.keys()].sort()).toEqual([
            "@sockethub/client",
            "@sockethub/examples",
            "@sockethub/schemas",
            "@sockethub/server",
            "sockethub",
        ]);
    });

    it("also bumps the packages whose range a major leaves behind", () => {
        const manifests = workspace();
        const plan = planRelease({
            manifests,
            changes: new Map([["@sockethub/util", "major"]]),
            bump: "major",
        });

        expect(plan.get("@sockethub/server").reason).toBe(
            "depends on @sockethub/util",
        );
        expect(versions(manifests)).toMatchObject({
            sockethub: "6.0.0",
            "@sockethub/util": "3.0.0",
            "@sockethub/server": "5.0.1",
            "@sockethub/platform-irc": "4.1.1",
            "@sockethub/client": "5.0.0",
        });
        expect(
            find(manifests, "@sockethub/server").dependencies[
                "@sockethub/util"
            ],
        ).toBe("^3.0.0");
    });

    it("moves only the changed packages to the next prerelease", () => {
        const manifests = workspace({
            sockethub: "5.0.0-beta.7",
            "@sockethub/server": "5.0.0-beta.7",
            "@sockethub/util": "1.0.0-beta.7",
            "@sockethub/platform-irc": "4.0.1-beta.7",
        });
        const server = find(manifests, "@sockethub/server");
        const irc = find(manifests, "@sockethub/platform-irc");
        server.dependencies["@sockethub/util"] = "^1.0.0-beta.7";
        server.optionalDependencies["@sockethub/platform-irc"] =
            "^4.0.1-beta.7";
        irc.dependencies["@sockethub/util"] = "^1.0.0-beta.7";
        irc.peerDependencies["@sockethub/server"] = "^5.0.0-beta.7";

        planRelease({
            manifests,
            changes: new Map([
                // 1.0.0-beta.7 already leads to a release big enough for this
                ["@sockethub/util", "major"],
                // 4.0.1-beta.7 leads to a patch release, which a feature is not
                ["@sockethub/platform-irc", "minor"],
            ]),
            bump: "prerelease",
            preid: "beta",
        });

        expect(versions(manifests)).toMatchObject({
            sockethub: "5.0.0-beta.8",
            "@sockethub/util": "1.0.0-beta.8",
            "@sockethub/platform-irc": "4.1.0-beta.0",
            "@sockethub/server": "5.0.0-beta.8",
            "@sockethub/schemas": "3.0.0",
        });
        // The server follows only because 4.1.0-beta.0 left its range, and
        // then asks for what was bumped with it
        expect(server.optionalDependencies["@sockethub/platform-irc"]).toBe(
            "^4.1.0-beta.0",
        );
        expect(server.dependencies["@sockethub/util"]).toBe("^1.0.0-beta.8");
        expect(server.dependencies["@sockethub/schemas"]).toBe("^3.0.0");
    });

    it("starts a prerelease from a stable version with the package's own bump", () => {
        const manifests = workspace();
        planRelease({
            manifests,
            changes: new Map([["@sockethub/schemas", "minor"]]),
            bump: "preminor",
            preid: "beta",
        });

        expect(versions(manifests)).toMatchObject({
            sockethub: "5.1.0-beta.0",
            "@sockethub/schemas": "3.1.0-beta.0",
            // `^3.0.0` does not match a 3.1.0 prerelease, so these follow
            "@sockethub/client": "5.0.1-beta.0",
            "@sockethub/server": "5.0.1-beta.0",
            "@sockethub/platform-irc": "4.1.1-beta.0",
            "@sockethub/util": "2.2.0",
        });
    });

    it("ends every prerelease when the release is stable", () => {
        const manifests = workspace({
            sockethub: "5.0.0-beta.9",
            "@sockethub/util": "1.0.0-beta.8",
            "@sockethub/schemas": "3.1.0-beta.2",
            "@sockethub/platform-irc": "4.0.1-beta.7",
        });
        find(manifests, "@sockethub/platform-irc").dependencies[
            "@sockethub/util"
        ] = "^1.0.0-beta.7";
        const plan = planRelease({
            manifests,
            changes: new Map([
                ["@sockethub/util", "major"],
                // A breaking change after 3.1.0-beta.2 cannot ship as 3.1.0
                ["@sockethub/schemas", "major"],
            ]),
            bump: "major",
        });

        expect(plan.get("@sockethub/platform-irc").reason).toBe(
            "first stable version",
        );
        expect(versions(manifests)).toMatchObject({
            sockethub: "5.0.0",
            "@sockethub/util": "1.0.0",
            "@sockethub/schemas": "4.0.0",
            "@sockethub/platform-irc": "4.0.1",
        });
        // A stable package stops naming a prerelease of a stable package
        expect(
            find(manifests, "@sockethub/platform-irc").dependencies[
                "@sockethub/util"
            ],
        ).toBe("^1.0.0");
    });
});

describe("bundledLibraries", () => {
    /** bun.lock for a client that bundles ajv, which brings its own helpers. */
    const lock = (ajv = "8.18.0", nested = "1.0.0") => ({
        workspaces: {
            "packages/client": {
                name: "@sockethub/client",
                dependencies: {
                    "@sockethub/schemas": "workspace:*",
                    ajv: "^8.0.0",
                },
                devDependencies: { sinon: "^21.0.0" },
            },
        },
        packages: {
            "@sockethub/schemas": [
                "@sockethub/schemas@workspace:packages/schemas",
            ],
            ajv: [
                `ajv@${ajv}`,
                "",
                { dependencies: { "fast-uri": "^3.0.0", traverse: "^1.0.0" } },
                "sha512-a",
            ],
            "fast-uri": [
                "fast-uri@3.1.0",
                "",
                { dependencies: { traverse: "^1.0.0 || ^2.0.0" } },
                "sha512-b",
            ],
            traverse: ["traverse@2.0.0", "", {}, "sha512-c"],
            "ajv/traverse": [`traverse@${nested}`, "", {}, "sha512-d"],
            sinon: ["sinon@21.0.0", "", {}, "sha512-e"],
            "socket.io-client": ["socket.io-client@4.8.1", "", {}, "sha512-f"],
        },
    });
    const client = { name: "@sockethub/client" };
    const bundled = (from, manifest = client) =>
        bundledLibraries(from, "packages/client", manifest);
    const fingerprint = (from, manifest) => bundled(from, manifest).fingerprint;

    it("lists what the dependencies install, nested copies included", () => {
        expect(bundled(lock()).libraries).toEqual([
            "ajv@8.18.0",
            "fast-uri@3.1.0",
            "traverse@1.0.0",
            "traverse@2.0.0",
        ]);
    });

    it("changes when bun.lock moves a library, however deep", () => {
        expect(fingerprint(lock("8.18.1"))).not.toBe(fingerprint(lock()));
        expect(fingerprint(lock("8.18.0", "1.0.1"))).not.toBe(
            fingerprint(lock()),
        );
    });

    it("changes when a library starts loading another copy it already had", () => {
        const moved = lock();
        moved.packages["fast-uri/traverse"] = moved.packages["ajv/traverse"];

        expect(fingerprint(moved)).not.toBe(fingerprint(lock()));
    });

    it("changes when two copies of a library swap what they load", () => {
        // left and right each have their own shared@1.0.0, loading leaf 1 and 2
        const tree = (left, right) => ({
            workspaces: {
                "packages/client": {
                    name: "@sockethub/client",
                    dependencies: { left: "^1.0.0", right: "^1.0.0" },
                },
            },
            packages: {
                left: ["left@1.0.0", "", { dependencies: { shared: "1" } }, ""],
                right: ["right@1.0.0", "", { dependencies: { shared: "1" } }, ""],
                "left/shared": [
                    "shared@1.0.0",
                    "",
                    { dependencies: { leaf: "*" } },
                    "",
                ],
                "right/shared": [
                    "shared@1.0.0",
                    "",
                    { dependencies: { leaf: "*" } },
                    "",
                ],
                "left/shared/leaf": [`leaf@${left}`, "", {}, ""],
                "right/shared/leaf": [`leaf@${right}`, "", {}, ""],
            },
        });

        expect(fingerprint(tree("2.0.0", "1.0.0"))).not.toBe(
            fingerprint(tree("1.0.0", "2.0.0")),
        );
    });

    it("stays the same when bun.lock only moves a copy to another place", () => {
        const hoisted = lock();
        const nested = lock();
        nested.packages["ajv/fast-uri"] = nested.packages["fast-uri"];
        delete nested.packages["fast-uri"];
        nested.packages["ajv/fast-uri/traverse"] = nested.packages.traverse;

        expect(fingerprint(nested)).toBe(fingerprint(hoisted));
    });

    it("changes when a loop of libraries closes on another copy", () => {
        // a loads b, which has its own copy of a that loads leaf 2, not 1
        const tree = () => ({
            workspaces: {
                "packages/client": {
                    name: "@sockethub/client",
                    dependencies: { a: "1", c: "1" },
                },
            },
            packages: {
                a: ["a@1.0.0", "", { dependencies: { b: "1", c: "1", leaf: "*" } }, ""],
                b: ["b@1.0.0", "", { dependencies: { a: "1" } }, ""],
                c: ["c@1.0.0", "", { dependencies: { a: "1" } }, ""],
                leaf: ["leaf@1.0.0", "", {}, ""],
                "b/a": ["a@1.0.0", "", { dependencies: { b: "1", c: "1", leaf: "*" } }, ""],
                "b/a/leaf": ["leaf@2.0.0", "", {}, ""],
                "b/a/c": ["c@1.0.0", "", { dependencies: { a: "1" } }, ""],
            },
        });
        // Without its own c, the inner a reaches the outer a through c
        const moved = tree();
        delete moved.packages["b/a/c"];

        expect(bundled(moved).libraries).toEqual(bundled(tree()).libraries);
        expect(fingerprint(moved)).not.toBe(fingerprint(tree()));
    });

    it("changes when a library is installed a second time", () => {
        // a and b load each other; then a gets its own copy of the same b
        const tree = () => ({
            workspaces: {
                "packages/client": {
                    name: "@sockethub/client",
                    dependencies: { a: "1", b: "1" },
                },
            },
            packages: {
                a: ["a@1.0.0", "", { dependencies: { b: "1" } }, ""],
                b: ["b@1.0.0", "", { dependencies: { a: "1" } }, ""],
            },
        });
        const twice = tree();
        twice.packages["a/b"] = twice.packages.b;

        expect(bundled(twice).libraries).toEqual(bundled(tree()).libraries);
        expect(fingerprint(twice)).not.toBe(fingerprint(tree()));
    });

    it("does not read a path with a space in it as a dependency", () => {
        // A local library whose folder name ends like a link to fast-uri
        const tree = (folder, dependencies) => {
            const local = lock();
            local.workspaces["packages/client"].dependencies = {
                "fast-uri": "^3.0.0",
                local: "*",
            };
            local.packages["fast-uri"] = ["fast-uri@3.1.0", "", {}, ""];
            local.packages.local = [`local@file:${folder}`, { dependencies }];
            return local;
        };

        expect(fingerprint(tree("vendor/local fast-uri=0", {}))).not.toBe(
            fingerprint(tree("vendor/local", { "fast-uri": "*" })),
        );
    });

    it("ends on libraries that load each other", () => {
        const circular = lock();
        circular.packages.traverse = [
            "traverse@2.0.0",
            "",
            { dependencies: { "fast-uri": "^3.0.0" } },
            "",
        ];

        expect(bundled(circular).libraries).toContain("traverse@2.0.0");
    });

    it("leaves out a library the build keeps external", () => {
        const build =
            "bun build src/index.ts --external '@sockethub/*' --external ajv";
        expect(
            bundled(lock(), { ...client, scripts: { build } }).libraries,
        ).toEqual([]);
    });

    it("counts the socket.io browser file the server ships, not what it loads", () => {
        const server = { name: "@sockethub/server" };
        const moved = lock();
        moved.packages["socket.io-client"] = ["socket.io-client@4.8.3", "", {}, ""];
        const deeper = lock();
        deeper.packages["socket.io-client"] = [
            "socket.io-client@4.8.1",
            "",
            { dependencies: { sinon: "*" } },
            "",
        ];

        expect(bundled(lock(), server).libraries).toContain(
            "socket.io-client@4.8.1",
        );
        expect(fingerprint(moved, server)).not.toBe(fingerprint(lock(), server));
        expect(fingerprint(deeper, server)).toBe(fingerprint(lock(), server));
    });

    it("counts what the examples site is built from, not what tests it", () => {
        const real = Bun.JSONC.parse(readFileSync("bun.lock", "utf8"));
        const manifest = JSON.parse(
            readFileSync("packages/examples/package.json", "utf8"),
        );
        const names = bundledLibraries(
            real,
            "packages/examples",
            manifest,
        ).libraries.map((id) => id.replace(/@[^@]*$/, ""));

        expect(names).toContain("socket.io-client");
        expect(names).toContain("highlight.js");
        expect(names).toContain("svelte");
        expect(names).not.toContain("@playwright/test");
        expect(names).not.toContain("playwright-core");
    });

    it("is empty for a package bun.lock does not know", () => {
        expect(
            bundledLibraries(lock(), "packages/new", client).libraries,
        ).toEqual([]);
    });

    // Bun marks each file it copies in with its path. This needs a build, as
    // the test job and the publish workflow have.
    it.skipIf(!existsSync("packages/server/dist"))(
        "tracks every library the builds copy in",
        () => {
            const real = Bun.JSONC.parse(readFileSync("bun.lock", "utf8"));
            const tracked = (name) => {
                const dir = `packages/${name.split("/").pop()}`;
                const manifest = JSON.parse(
                    readFileSync(`${dir}/package.json`, "utf8"),
                );
                return [
                    ...bundledLibraries(real, dir, manifest).libraries,
                    ...(EMBEDS[name] ?? []).flatMap(tracked),
                ];
            };
            const missed = [];

            for (const dir of readdirSync("packages")) {
                const dist = `packages/${dir}/dist`;
                if (!existsSync(dist)) continue;
                const { name } = JSON.parse(
                    readFileSync(`packages/${dir}/package.json`, "utf8"),
                );
                const names = new Set(
                    tracked(name).map((id) => id.replace(/@[^@]*$/, "")),
                );
                for (const file of readdirSync(dist, { recursive: true })) {
                    if (!file.endsWith(".js")) continue;
                    const built = readFileSync(`${dist}/${file}`, "utf8");
                    // The last node_modules in the path holds the library
                    for (const [, library] of built.matchAll(
                        /^\/\/ (?:\.\.\/)+node_modules\/(?:.*\/node_modules\/)?((?:@[^/\n]+\/)?[^/\n]+)/gm,
                    )) {
                        if (!names.has(library)) missed.push(`${name}: ${library}`);
                    }
                }
            }

            expect([...new Set(missed)]).toEqual([]);
        },
    );
});

describe("findProblems", () => {
    const released = () => {
        const manifests = workspace();
        planRelease({
            manifests,
            changes: new Map([["@sockethub/util", "patch"]]),
            bump: "patch",
        });
        return manifests;
    };
    const before = versions(workspace());

    it("accepts the versions planRelease writes", () => {
        expect(
            findProblems({
                manifests: released(),
                changes: new Map([
                    ["@sockethub/util", "patch"],
                    ["sockethub", "minor"],
                ]),
                previousVersion: (name) => before[name],
            }),
        ).toEqual([]);
    });

    it("reports a changed package that was not bumped", () => {
        const problems = findProblems({
            manifests: released(),
            changes: new Map([
                ["@sockethub/util", "patch"],
                ["@sockethub/platform-irc", "patch"],
            ]),
            previousVersion: (name) => before[name],
        });

        expect(problems).toHaveLength(1);
        expect(problems[0]).toStartWith(
            "@sockethub/platform-irc changed since the last release but is still 4.1.0.",
        );
    });

    it("reports a bump too small for a change that came in later", () => {
        const problems = findProblems({
            manifests: released(),
            changes: new Map([["@sockethub/util", "major"]]),
            previousVersion: (name) => before[name],
        });

        expect(problems).toHaveLength(1);
        expect(problems[0]).toStartWith(
            "@sockethub/util has a breaking change since 2.2.0, which needs 3.0.0 or higher, or a prerelease of that, but it is 2.2.1.",
        );
    });

    it("judges a prerelease bump by what that prerelease leads to", () => {
        const check = (version, level) =>
            findProblems({
                manifests: released().map((manifest) =>
                    manifest.name === "@sockethub/util"
                        ? { ...manifest, version }
                        : manifest.name === "sockethub"
                          ? {
                                ...manifest,
                                dependencies: {
                                    ...manifest.dependencies,
                                    "@sockethub/util": version,
                                },
                            }
                          : manifest,
                ),
                changes: new Map([["@sockethub/util", level]]),
                previousVersion: () => "2.2.1-beta.3",
            }).filter((problem) => problem.startsWith("@sockethub/util has"));

        // 2.2.1-beta.4 leads to a patch release: enough for a fix only
        expect(check("2.2.1-beta.4", "patch")).toEqual([]);
        expect(check("2.2.1-beta.4", "minor")).toHaveLength(1);
        expect(check("2.3.0-beta.0", "minor")).toEqual([]);
        // A version raised by hand is more than enough
        expect(check("3.0.0-beta.0", "minor")).toEqual([]);
        // Whatever the label and number, as long as the version moved on
        expect(check("2.2.1-rc.0", "patch")).toEqual([]);
    });

    it("does not take build metadata for a new version", () => {
        const manifests = released();
        find(manifests, "@sockethub/util").version = "2.2.0+rebuild.1";
        find(manifests, "sockethub").dependencies["@sockethub/util"] =
            "2.2.0+rebuild.1";

        expect(
            findProblems({
                manifests,
                changes: new Map([["@sockethub/util", "patch"]]),
                previousVersion: (name) => before[name],
            })[0],
        ).toStartWith(
            "@sockethub/util changed since the last release but is still 2.2.0+rebuild.1.",
        );
    });

    it("reports a version that went back, as a label before the current one does", () => {
        // What `prerelease alpha` makes of a beta
        const manifests = workspace({ "@sockethub/util": "2.2.1-alpha.0" });
        find(manifests, "sockethub").dependencies["@sockethub/util"] =
            "2.2.1-alpha.0";
        for (const manifest of manifests) {
            for (const type of ["dependencies", "devDependencies"]) {
                if (manifest.name !== "sockethub" && manifest[type]?.["@sockethub/util"]) {
                    manifest[type]["@sockethub/util"] = "^2.2.1-alpha.0";
                }
            }
        }

        expect(
            findProblems({
                manifests,
                changes: new Map([["@sockethub/util", "patch"]]),
                previousVersion: (name) =>
                    name === "@sockethub/util" ? "2.2.1-beta.3" : before[name],
            }),
        ).toEqual([
            "@sockethub/util went back from 2.2.1-beta.3 to 2.2.1-alpha.0. A new prerelease label has to sort after the current one, as rc does after beta.",
        ]);
    });

    it("accepts a changed package that did not exist at the last release", () => {
        expect(
            findProblems({
                manifests: released(),
                changes: new Map([["@sockethub/platform-irc", "patch"]]),
                previousVersion: () => undefined,
            }),
        ).toEqual([]);
    });

    it("reports a package left behind by one it contains", () => {
        // Bumped by hand: the client and its pin, but not what contains it
        const manifests = workspace();
        find(manifests, "@sockethub/client").version = "5.0.1";
        find(manifests, "sockethub").dependencies["@sockethub/client"] = "5.0.1";

        expect(
            findProblems({
                manifests,
                changes: new Map(),
                previousVersion: (name) => before[name],
            }),
        ).toEqual([
            "@sockethub/examples contains @sockethub/client, which is now 5.0.1, but @sockethub/examples is still 1.0.0. Bump it too, or it keeps shipping the old @sockethub/client.",
            "@sockethub/server contains @sockethub/client, which is now 5.0.1, but @sockethub/server is still 5.0.0. Bump it too, or it keeps shipping the old @sockethub/client.",
        ]);
    });

    it("passes over a containing package that was removed", () => {
        const manifests = workspace().filter(
            ({ name }) => name !== "@sockethub/examples",
        );
        delete find(manifests, "sockethub").dependencies["@sockethub/examples"];
        find(manifests, "@sockethub/client").version = "5.0.1";
        find(manifests, "@sockethub/server").version = "5.0.1";
        const pins = find(manifests, "sockethub").dependencies;
        pins["@sockethub/client"] = "5.0.1";
        pins["@sockethub/server"] = "5.0.1";
        find(manifests, "@sockethub/server").dependencies["@sockethub/client"] =
            "^5.0.1";

        expect(
            findProblems({
                manifests,
                changes: new Map(),
                previousVersion: (name) => before[name],
            }),
        ).toEqual([]);
    });

    it("reports a version that went back even when nothing changed", () => {
        const manifests = workspace({ sockethub: "5.0.1-alpha.0" });

        expect(
            findProblems({
                manifests,
                changes: new Map(),
                previousVersion: (name) =>
                    name === "sockethub" ? "5.0.1-beta.7" : before[name],
            }),
        ).toEqual([
            "sockethub went back from 5.0.1-beta.7 to 5.0.1-alpha.0. A new prerelease label has to sort after the current one, as rc does after beta.",
        ]);
    });

    it("reports a pin on a package that was removed", () => {
        const manifests = released();
        find(manifests, "sockethub").dependencies["@sockethub/platform-old"] =
            "1.0.0";

        expect(
            findProblems({
                manifests,
                changes: new Map(),
                previousVersion: (name) =>
                    name === "@sockethub/platform-old" ? "1.0.0" : before[name],
            }),
        ).toEqual([
            "sockethub still pins @sockethub/platform-old, which is no longer a package here. Remove it from the dependencies of sockethub.",
        ]);
    });

    it("reports a range left behind by two packages released together", () => {
        // Raised by hand: util and the platform that uses it, but not its range
        const manifests = workspace({
            "@sockethub/util": "2.2.1",
            "@sockethub/platform-irc": "4.1.1",
        });
        const pins = find(manifests, "sockethub").dependencies;
        pins["@sockethub/util"] = "2.2.1";
        pins["@sockethub/platform-irc"] = "4.1.1";

        expect(
            findProblems({
                manifests,
                changes: new Map(),
                previousVersion: (name) => before[name],
            }),
        ).toEqual([
            "@sockethub/platform-irc and @sockethub/util are both in this release, so @sockethub/platform-irc has to ask for @sockethub/util@^2.2.1, not ^2.2.0.",
        ]);
    });

    it("reports a pin that is stale or missing, and a range that does not match", () => {
        const manifests = released();
        const pins = find(manifests, "sockethub").dependencies;
        pins["@sockethub/util"] = "2.2.0";
        delete pins["@sockethub/schemas"];
        find(manifests, "@sockethub/client").dependencies[
            "@sockethub/schemas"
        ] = "^4.0.0";

        expect(
            findProblems({
                manifests,
                changes: new Map(),
                previousVersion: () => undefined,
            }),
        ).toEqual([
            "sockethub pins @sockethub/schemas at nothing, but that package is 3.0.0.",
            "sockethub pins @sockethub/util at 2.2.0, but that package is 2.2.1.",
            "@sockethub/client asks for @sockethub/schemas@^4.0.0, which 3.0.0 does not match.",
        ]);
    });
});

describe("planRelease and findProblems together", () => {
    const BUMPS = [
        ["prerelease", "beta"],
        ["prepatch", "rc"],
        ["preminor", "beta"],
        ["premajor", "rc"],
        ["patch"],
        ["minor"],
        ["major"],
    ];
    const STARTS = {
        stable: {},
        prerelease: {
            sockethub: "5.0.0-beta.7",
            "@sockethub/server": "5.0.0-beta.7",
            "@sockethub/client": "5.0.0-beta.7",
            "@sockethub/examples": "1.0.0-beta.7",
            "@sockethub/platform-irc": "4.0.1-beta.7",
            "@sockethub/schemas": "3.1.0-beta.7",
            "@sockethub/util": "1.0.0-beta.7",
        },
    };

    for (const [start, startVersions] of Object.entries(STARTS)) {
        for (const [bump, preid] of BUMPS) {
            it(`accepts a ${bump} ${preid ?? ""} release from ${start} versions`, () => {
                for (const level of ["patch", "minor", "major"]) {
                    const manifests = workspace(startVersions);
                    // Make every range match the starting versions
                    for (const manifest of manifests) {
                        for (const type of [
                            "dependencies",
                            "devDependencies",
                            "peerDependencies",
                            "optionalDependencies",
                        ]) {
                            for (const name of Object.keys(manifest[type] ?? {})) {
                                const target = find(manifests, name);
                                if (!target) continue;
                                manifest[type][name] =
                                    manifest.name === "sockethub"
                                        ? target.version
                                        : `^${target.version}`;
                            }
                        }
                    }
                    const before = versions(manifests);
                    const changes = new Map([
                        ["@sockethub/util", level],
                        ["@sockethub/schemas", "patch"],
                    ]);
                    planRelease({ manifests, changes, bump, preid });

                    expect(
                        findProblems({
                            manifests,
                            changes,
                            previousVersion: (name) => before[name],
                        }),
                    ).toEqual([]);
                }
            });
        }
    }
});

describe("summarize", () => {
    it("lists each bumped package with its reason", () => {
        const plan = planRelease({
            manifests: workspace(),
            changes: new Map([["@sockethub/util", "patch"]]),
            bump: "patch",
        });

        expect(summarize(plan)).toBe(
            [
                "| Package | From | To | Why |",
                "| --- | --- | --- | --- |",
                "| `@sockethub/util` | 2.2.0 | 2.2.1 | changed |",
                "| `sockethub` | 5.0.1 | 5.0.2 | names the release |",
            ].join("\n"),
        );
    });
});
