# Sockethub

[![Sockethub](https://sockethub.org/res/img/sockethub-logo.svg)](https://sockethub.org)

A protocol gateway for the web.

[![Compliance](https://github.com/sockethub/sockethub/actions/workflows/compliance.yml/badge.svg)](https://github.com/sockethub/sockethub/actions/workflows/compliance.yml)
[![CodeQL](https://github.com/sockethub/sockethub/actions/workflows/codeql-analysis.yml/badge.svg)](https://github.com/sockethub/sockethub/actions/workflows/codeql-analysis.yml)
[![Release](https://img.shields.io/npm/v/sockethub.svg?style=flat)](https://github.com/sockethub/sockethub/releases)
[![Next](https://img.shields.io/npm/v/sockethub/next.svg?style=flat&label=next)](https://www.npmjs.com/package/sockethub/v/next)

Sockethub lets browser apps talk to IRC, XMPP, feeds, and other protocols using
one ActivityStreams JSON format. Your app sends a single message shape, and
Sockethub handles connections, credentials, and protocol translation.

## What You Can Do

* Send and receive chat messages (IRC, XMPP)
* Fetch and parse feeds (RSS, Atom)
* Generate link previews and metadata
* Add new protocols as custom platforms

## ActivityStreams In/Out

Sockethub uses ActivityStreams JSON for all platforms. Your app sends the same
shape for IRC, XMPP, feeds, and more, and receives the same shape back. Only
the `@context` changes.

### Side-by-side Examples

<picture>
  <source
    media="(prefers-color-scheme: dark)"
    srcset="docs/img/activitystreams-send-receive.dark.svg"
  />
  <source
    media="(prefers-color-scheme: light)"
    srcset="docs/img/activitystreams-send-receive.svg"
  />
  <img
    alt="ActivityStreams send/receive examples"
    src="docs/img/activitystreams-send-receive.svg"
  />
</picture>

The `@context` selects a platform; the rest stays consistent.

## About

Sockethub is a translation layer for web applications to communicate with
protocols and services that are impractical to use from in-browser JavaScript.
It runs server-side, keeps long-lived connections, and exposes everything as
ActivityStreams JSON.

Built with modern TypeScript and running on Node.js, Sockethub is organized as a
monorepo with packages for the server, client, schemas, and platforms.
(Development uses [Bun](https://bun.sh) as the toolchain; see
[Contributing](docs/CONTRIBUTING.md).)

Originally inspired as a sister project to
[RemoteStorage](https://remotestorage.io), and assisting in the development of
[unhosted](http://unhosted.org) and [noBackend](http://nobackend.org),
Sockethub also fits into traditional stacks by removing protocol-specific code
from the application layer.

## Architecture

Sockethub runs each protocol in its own process and moves messages through
Redis so browsers can talk to long-lived connections safely.

* **Main Server** (`packages/server/`) - Socket.IO, validation, routing
* **Platform Processes** - One process per protocol
* **Job Queue** - Redis-backed BullMQ between server and platforms
* **Data Layer** - Encrypted credentials and session state in Redis

**Request Flow:**

1. Client connects via Socket.IO
2. Message validated and routed
3. Credentials are encrypted and stored per session in Redis
4. Message queued to platform
5. Platform responds via Socket.IO

For detailed architecture documentation, see [Architecture](docs/architecture.md).

## Documentation

* **[Documentation Hub](docs/README.md)** - Complete documentation index and guides
* **[Getting Started](docs/getting-started.md)** - Installation and quick start
* **[Client Guide](docs/client-guide.md)** - Browser client library usage
* **[Platform Development](docs/platform-development.md)** - Creating custom platforms
* **[Architecture](docs/architecture.md)** - Technical architecture overview
* **[Configuration](docs/configuration.md)** - Server configuration options
* **[Contributing](docs/CONTRIBUTING.md)** - Developer workflow and commands
* **[Performance Testing](stress-tests/README.md)** - Load testing and benchmarking

## Capabilities

Sockethub standardizes platform actions as ActivityStreams `type` values. For
example, an XMPP friend request can be modeled as `request-friend`,
`remove-friend`, and `make-friend` in a consistent format.

### Included Platforms

* **[Email](packages/platform-email)** - Filtered IMAP receiving and SMTP sending
* **[CardDAV](packages/platform-carddav)** - Address-book and contact synchronization
* **[CalDAV](packages/platform-caldav)** - Calendar and task synchronization
* **[Messenger](packages/platform-messenger)** - Outgoing Facebook Page text messages
* **[Instagram](packages/platform-instagram)** - Outgoing professional-account text messages
* **[WhatsApp](packages/platform-whatsapp)** - Outgoing WhatsApp Business text messages
* **[Feeds](packages/platform-feeds)** - RSS and Atom feed processing
* **[IRC](packages/platform-irc)** - Internet Relay Chat protocol support
* **[XMPP](packages/platform-xmpp)** - Extensible Messaging and Presence Protocol
* **[Metadata](packages/platform-metadata)** - Link preview and metadata extraction
* **[Media](packages/platform-media)** - Image downloads for browser clients blocked by CORS
* **[Article](packages/platform-article)** - A page's readable text as markdown, for read-later clients
* **[Web Push](packages/platform-webpush)** - Notifications for closed web apps, now or scheduled

### Build Your Own

Create a platform module that defines a schema and maps ActivityStreams verbs.
Enable or disable platforms in `config.json`.

* **[Dummy](packages/platform-dummy)** - Example platform for developers
* **[Platform Development docs](docs/platform-development.md)** - Full guide

## Quick Start

### Requirements

* **Node.js** v20.19+ (Sockethub runs on Node.js)
* **Redis** (data layer and job queue)

### Install & Run

```bash
# Start Redis (required for data layer)
# - Docker: docker run -d -p 6379:6379 redis:alpine
# - Homebrew: brew install redis && brew services start redis

# Install and run the server (Node.js)
npm install -g sockethub
sockethub --help
sockethub --host 0.0.0.0
```

Or run the published Docker image, pointing it at your Redis (replace
`redis.example.com`):

```bash
docker run -p 10550:10550 -e REDIS_URL="redis://redis.example.com:6379" \
  ghcr.io/sockethub/sockethub:next
```

`docker-compose.yml` is the dev/CI harness. Its config turns off the SSRF
guard, so do not use it to deploy.

### Develop from source

Contributors use Bun as the toolchain. See [Contributing](docs/CONTRIBUTING.md)
for the full workflow.

```bash
bun install        # install workspace dependencies
bun run dev        # dev server with examples, HTTP actions, and hot reload
```

Open `http://localhost:10550/examples` for the interactive examples. The root
URL serves a server info page.

### Environment Variables

For debugging and configuration options, see the [Server package documentation](packages/server/README.md#environment-variables).

## Packages

### Core Infrastructure

* **[sockethub](packages/sockethub)** - Main meta-package for installing Sockethub
* **[@sockethub/client](packages/client)** - Browser client library for connecting to Sockethub
* **[@sockethub/data-layer](packages/data-layer)** - Redis-based job queue and credential storage
* **[@sockethub/schemas](packages/schemas)** - ActivityStreams validation and TypeScript types
* **[@sockethub/server](packages/server)** - Core server implementation with Socket.IO interface

### Libraries

* **[@sockethub/irc2as](packages/irc2as)** - IRC to ActivityStreams translation
* **[@sockethub/logger](packages/logger)** - Winston-based logger with global configuration
* **[@sockethub/util](packages/util)** - Shared utilities (crypto, networking/SSRF, error helpers)

### Platform Implementations

* **[@sockethub/platform-dummy](packages/platform-dummy)** - Example platform for development reference
* **[@sockethub/platform-email](packages/platform-email)** - IMAP receiving and SMTP sending
* **[@sockethub/platform-carddav](packages/platform-carddav)** - Address-book and contact synchronization
* **[@sockethub/platform-caldav](packages/platform-caldav)** - Calendar and task synchronization
* **[@sockethub/platform-messenger](packages/platform-messenger)** - Outgoing Facebook Page messages
* **[@sockethub/platform-instagram](packages/platform-instagram)** - Outgoing Instagram messages
* **[@sockethub/platform-whatsapp](packages/platform-whatsapp)** - Outgoing WhatsApp Business messages
* **[@sockethub/platform-article](packages/platform-article)** - Readable article text as markdown
* **[@sockethub/platform-feeds](packages/platform-feeds)** - RSS and Atom feed processing
* **[@sockethub/platform-irc](packages/platform-irc)** - IRC protocol support
* **[@sockethub/platform-metadata](packages/platform-metadata)** - Link preview and metadata extraction
* **[@sockethub/platform-media](packages/platform-media)** - Image downloads for CORS-blocked clients
* **[@sockethub/platform-webpush](packages/platform-webpush)** - Web Push, now or scheduled
* **[@sockethub/platform-xmpp](packages/platform-xmpp)** - XMPP protocol support

### Example Package

* **[@sockethub/examples](packages/examples)** - Example client app (served with `sockethub --examples`)

## Credits

Project created and maintained by [Nick Jennings](https://github.com/silverbucket)

Logo design by [Jan-Christoph Borchardt](https://jancborchardt.net)

Sponsored by [NLNET](https://nlnet.nl)

[![NLNET Logo](https://sockethub.org/res/img/nlnet-logo.svg)](https://nlnet.nl)
