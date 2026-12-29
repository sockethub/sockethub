# Contributing to Sockethub

## Commit Message Format

Sockethub follows the [Conventional Commits](https://www.conventionalcommits.org/)
specification for all commit messages and branch names.

### Commit Structure

```
<type>(<scope>): <description>

[optional body]

[optional footer]
```

### Types

| Type | Purpose | Version Bump | Example |
| --- | --- | --- | --- |
| `feat` | New feature | Minor (0.x.0) | `feat(client): add reconnection logic` |
| `fix` | Bug fix | Patch (0.0.x) | `fix(server): handle null credentials` |
| `docs` | Documentation only | None | `docs: update installation guide` |
| `style` | Code style/formatting (no logic change) | Patch | `style: fix indentation in server.ts` |
| `refactor` | Code restructuring (no behavior change) | Patch | `refactor(irc): simplify` |
| `perf` | Performance improvement | Patch | `perf(data-layer): reduce Redis queries` |
| `test` | Add or update tests | None | `test(client): add reconnection tests` |
| `build` | Build system or dependencies | Patch | `build: upgrade to Bun 1.2` |
| `ci` | CI/CD, automation, infrastructure | None | `ci: add automated release workflow` |
| `chore` | Maintenance tasks | Patch | `chore(deps): update bullmq to v5` |
| `revert` | Revert previous commit | Patch | `revert: "feat(client): add reconnection"` |

### Breaking Changes

Add `!` after the type/scope to indicate a breaking change:

```
feat(client)!: remove deprecated connect() method

BREAKING CHANGE: The connect() method has been removed. Use connectAsync() instead.
```

Breaking changes trigger a **major version bump** (x.0.0).

### Scopes

Scopes indicate which part of the codebase is affected:

**Package names:**

- `client` - @sockethub/client package
- `server` - @sockethub/server package
- `data-layer` - @sockethub/data-layer package
- `schemas` - @sockethub/schemas package
- `platform-irc` - @sockethub/platform-irc package
- `platform-xmpp` - @sockethub/platform-xmpp package
- (any other package name)

**Components:**

- `job-queue` - BullMQ job queue system
- `credentials` - Credential storage/encryption
- `session` - Session management
- `middleware` - Express/Socket.IO middleware
- `config` - Configuration handling

**No scope:**

- Use when change affects multiple packages
- Use for root-level changes (CI, docs, etc.)

### Commit Message Examples

```bash
# Feature with scope
feat(client): add automatic reconnection with exponential backoff

# Bug fix with scope
fix(platform-irc): prevent duplicate message handling

# Documentation without scope
docs: add troubleshooting section to README

# Breaking change
feat(schemas)!: change ActivityStream interface signature

BREAKING CHANGE: ActivityStream now requires 'published' timestamp field

# Chore with scope
chore(deps): bump @types/node from 20.0.0 to 20.1.0

# CI/CD and infrastructure
ci: configure automated npm publishing workflow
ci: add docker compose for local development

# Test addition
test(server): add integration tests for credential encryption

# Refactoring
refactor(data-layer): extract Redis connection to separate module
```

## Branch Naming

Branch names should follow the same conventional format:

```
<type>/<description>
```

### Branch Naming Examples

```bash
feat/add-matrix-platform
fix/irc-reconnection-loop
docs/update-platform-guide
refactor/simplify-job-queue
test/add-integration-tests
ci/automated-releases
chore/update-dependencies
```

### Branch Name Validation

All PRs must have branch names that start with a valid type prefix. The CI will reject
PRs with invalid branch names.

**Valid prefixes:**

- `feat/`, `fix/`, `docs/`, `style/`, `refactor/`, `perf/`, `test/`, `build/`, `ci/`,
  `chore/`, `revert/`, `infra/`

**Invalid examples:**

- `my-feature` ❌
- `update-docs` ❌
- `bugfix/connection-issue` ❌ (use `fix/` not `bugfix/`)
- `feature/new-platform` ❌ (use `feat/` not `feature/`)

## Pull Request Title

PR titles should also follow conventional format:

```
<type>(<scope>): <description>
```

The PR title will be used for the squash commit message, so it should be clear and
descriptive.

### Pull Request Title Examples

```
feat(client): add automatic reconnection logic
fix(server): handle platform crash during job execution
docs: add comprehensive release documentation
infra: implement automated release workflow
```

## Workflow

### 1. Create Branch

```bash
# Pick appropriate type prefix
git checkout -b feat/add-reconnection
```

### 2. Make Changes

Write code, tests, and documentation.

### 3. Commit with Conventional Format

```bash
git commit -m "feat(client): add automatic reconnection

Implements exponential backoff with configurable retry limits.
Closes #123"
```

### 4. Pre-Commit Checks

Before committing, always run:

```bash
bun install
bun run lint
bun run build
bun test
```

See [CLAUDE.md](../CLAUDE.md) for AI-specific pre-commit workflow.

### 5. Push and Create PR

```bash
git push -u origin feat/add-reconnection
gh pr create --base master --title "feat(client): add automatic reconnection"
```

### 6. PR Review

- CI runs lint, build, and tests
- Branch name is validated
- Reviewers check code quality
- All checks must pass before merge

### 7. Memory Budget

[`memory-budget.json`](../memory-budget.json) caps how much private memory, in MiB, the idle server
(`main`) and each idle platform process may use. The `memory` check measures them and fails when one
is over its budget.

Try to use less memory first. Common causes are a dependency that every process now loads, an import
from a package's index when a smaller entry point exists, and a library bundled twice.

```bash
bun run build
node scripts/memory-check.mjs            # everything, needs Redis
node scripts/memory-check.mjs irc main   # only these
```

If the increase is worth it, raise the value in `memory-budget.json` and explain why in the PR. The
`Memory approval` check then fails until a maintainer adds the `memory-increase-approved` label. A new
platform needs a budget, and so the label too, as does a change to the check itself. The label covers
the whole PR, so check the final values before merging.

Budgets are for Linux and the Node.js version set in the workflow. Take the numbers from the check's
log, because other systems give different ones.

### 8. Merge

Use **squash and merge** to maintain clean commit history. The PR title becomes the commit message.

## Version Bumps

Version bumps are **automatic** based on commit types. Each package is bumped on its own,
and only when a commit changed its files (Markdown and tests do not count):

| Commit Type | Version Bump | Example |
| --- | --- | --- |
| `feat` | Minor (0.x.0) | 5.0.0 → 5.1.0 |
| `BREAKING CHANGE` | Major (x.0.0) | 5.0.0 → 6.0.0 |
| Other types | Patch (0.0.x) | 5.0.0 → 5.0.1 |

A package no commit touched keeps its version, unless it contains or depends on a package
that moved. The `sockethub` package always takes the bump chosen for the release. See
[Independent Versioning](RELEASING.md#independent-versioning).

### Breaking API changes always bump the major

The public API version clients see is derived from package SemVer: the server
package's major is the global `apiVersion`, and each platform package's major
is that platform's `apiVersion` (published by the Socket.IO bootstrap and the
HTTP actions descriptor). There is no separately maintained compatibility
number, so a breaking API change **must** bump the major version of the package
it breaks — **including during prereleases** (`5.0.0-alpha.24` → `6.0.0-alpha.0`,
not `5.0.0-alpha.25`). Describe the break in the release notes as well, but
package SemVer remains the source of truth.

See [docs/RELEASING.md](RELEASING.md) for release process details.

## Tips

### Quick Reference

Save this for commit messages:

```bash
# Most common types
feat     - New feature
fix      - Bug fix
docs     - Documentation
test     - Tests
chore    - Dependencies, maintenance
ci       - CI/CD, automation, infrastructure

# Remember: type(scope): description
```

### Commit Message Template

Create a git commit template:

```bash
cat > ~/.gitmessage << 'EOF'
type(scope): description

# type: feat, fix, docs, style, refactor, perf, test, build, ci, chore, revert, infra
# scope: package name or component (optional)
# description: short summary in present tense

# Body (optional): explain WHAT and WHY, not HOW
# Use imperative mood: "add feature" not "added feature"

# Footer (optional):
# Closes #123
# BREAKING CHANGE: description of breaking change
EOF

git config --global commit.template ~/.gitmessage
```

### Commit Message Impact on Changelogs

Only `feat` and `fix` types appear in user-facing changelogs. Other types may appear in
detailed logs but won't trigger version bumps.

Choose `feat` vs `fix` based on user impact:

- **feat**: User gets new capability
- **fix**: User's existing workflow now works correctly

## Development Commands

These are common commands used during development. See `package.json` for the
full, up-to-date list.

```bash
# Testing
bun test                    # Run unit tests across all packages
bun run integration         # Run both Redis and browser integration tests
bun run integration:redis   # Run Redis integration tests with Docker
bun run integration:browser # Run browser integration tests with Docker
bun run docker:start:caldav # Start the Radicale and Baikal compatibility servers
bun run integration:caldav # Run the CalDAV lifecycle against Basic and Digest auth

# Performance & Stress Testing
bun run stress:baseline     # Generate system performance baseline (first time)
bun run stress:performance  # Run performance tests (~10 min)
bun run stress:stress       # Run stress tests (~15 min)
bun run stress:soak         # Run soak test (30 min)
bun run stress:all          # Run all tests (~60 min)
bun run stress:ci           # CI smoke test (1-2 min)
bun run stress:report --latest  # View latest test results

# Code Quality
bun run lint                # Run Biome linter and markdown lint
bun run lint:fix           # Auto-fix linting issues

# Maintenance
bun run clean              # Clean build artifacts
bun run clean:deps         # Clean dependencies and node_modules

# Docker
bun run docker:start       # Start Prosody and Sockethub services
bun run docker:start:redis # Start only Redis service
bun run docker:stop        # Stop all Docker services
```

`bun run docker:start:xmpp` generates an ignored, disposable TLS certificate for
the Prosody fixture. Docker Compose configures Sockethub to trust that certificate.
When running Sockethub or the process integration tests on the host, pass the trust
file explicitly:

```bash
NODE_EXTRA_CA_CERTS="$PWD/integration/prosody/certs/test.crt" bun run integration:process
```

Use `bash scripts/setup-xmpp-test-tls.sh` before starting Compose services directly.
The fixture certificate is for local integration tests only.

To publish a development image without a release, open **Actions → Publish Master
Docker Image → Run workflow** in GitHub. It always builds the latest `master`
source and publishes `ghcr.io/sockethub/sockethub:master` for amd64 and arm64 after
a startup smoke test. The image reports `master-YYYYMMDDHHMMSS` (UTC build
time) at startup and with `--version`, without changing checked-in versions.
Each run replaces the `master` tag; pull it again before
recreating your deployment. This workflow does not publish npm packages or create
a release.

## Key Files to Understand

- `sockethub.config.json` (repo root; create with `bun run start -- --write-config`) -
  Main configuration file
- `packages/server/src/sockethub.ts` - Main server class handling Socket.IO connections
- `packages/server/src/platform-instance.ts` - Platform process management
- `packages/server/src/platform-ipc.ts` - Message types exchanged between the server and
  a platform child process
- `packages/server/src/middleware/` - Request processing pipeline
- `packages/data-layer/src/job-queue.ts` - Redis-based job queue (BullMQ)
- `packages/data-layer/src/credentials-store.ts` - Encrypted credential storage
- `packages/platform-*/` - Individual protocol implementations

## Creating a New Platform

Each platform must:

1. Implement the `PlatformInterface` from `@sockethub/schemas`
2. Define a schema with supported message types and credential requirements
3. Run as an isolated child process (managed by the server)
4. Translate between protocol-specific messages and ActivityStreams objects

See the [Platform Development documentation](platform-development.md) and
[Dummy platform](../packages/platform-dummy) for a complete reference
implementation.

## Architectural Patterns to Follow

- **Process Isolation**: Platforms run as separate child processes for stability
- **Job Queue**: All platform communication goes through Redis-backed BullMQ
- **Middleware Pipeline**: Requests flow through validation, credential storage, and routing
- **Session Management**: Credentials are encrypted per-session and isolated per connection
- **ActivityStreams**: Use ActivityStreams objects as the uniform message format

## Questions?

- See [RELEASING.md](RELEASING.md) for release workflow
- See [CLAUDE.md](../CLAUDE.md) for AI assistant guidelines
- See <https://www.conventionalcommits.org/> for full specification
