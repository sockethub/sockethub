# Sockethub Architecture

A 30,000-foot view of how Sockethub translates web applications to internet protocols.

## System Overview

Sockethub is a protocol gateway that runs as four coordinated components:

```
┌─────────────────┐    ┌─────────────────┐    ┌─────────────────┐
│   Web Client    │    │   Web Client    │    │   Web Client    │
│  (Browser App)  │    │  (Browser App)  │    │  (Browser App)  │
└─────────┬───────┘    └─────────┬───────┘    └─────────┬───────┘
          │                      │                      │
          └──────────────────────┼──────────────────────┘
                                 │ WebSocket (Socket.IO)
                                 │
                    ┌────────────▼────────────┐
                    │   Sockethub Server      │
                    │ • Session Management    │
                    │ • Validation Pipeline   │
                    │ • Message Encryption    │
                    │ • Process Coordination  │
                    └────────────┬────────────┘
                                 │ Encrypted Job Queue
                                 │
                    ┌────────────▼────────────┐
                    │       Redis             │
                    │ • Encrypted Job Queue   │
                    │ • Encrypted Credentials │
                    │ • Session Isolation     │
                    └────────────┬────────────┘
                                 │ Encrypted Jobs
                                 │
        ┌────────────────────────┼────────────────────────┐
        │                        │                        │
┌───────▼────────┐     ┌──────────▼──────────┐    ┌────────▼────────┐
│ Platform       │     │  Platform           │    │ Platform        │
│ Worker (IRC)   │     │  Worker (XMPP)      │    │ Worker (Feeds)  │
│ • Child Process│     │  • Child Process    │    │ • Child Process │
│ • Protocol Impl│     │  • Protocol Impl    │    │ • Protocol Impl │
└────────────────┘     └─────────────────────┘    └─────────────────┘
```

**Data Flow**: Credentials, job payloads and job results are encrypted at rest in Redis and on the
server↔platform job queue. The browser↔server hop is plain Socket.IO — run it over HTTPS/WSS
for transport encryption. Each phase handles specific responsibilities:

- **Web App**: Sends standardized ActivityStreams messages
- **Sockethub Server**: Validates, encrypts, and routes messages  
- **Redis Queue**: Stores encrypted jobs and credentials with session isolation
- **Platform Worker**: Decrypts jobs and translates to external protocols

## Component Responsibilities

It helps to be precise about which component is responsible for what — especially
around validation, which is a common point of confusion.

| Concern | Client (`@sockethub/client`) | Server (`@sockethub/server`) | Platform (child process) |
|---|---|---|---|
| Authoritative validation | ❌ | ✅ **both directions** | ❌ (trusts server) |
| Inbound validation (app → platform) | ⚠️ advisory pre-check | ✅ authoritative | — |
| Outbound validation (platform → app) | ❌ (normalizes only) | ✅ authoritative | — |
| Normalization (expand `actor`/`target` refs) | ✅ | ✅ inbound | — |
| Holds the schemas | copy pushed from server | source of truth | — |
| `@context` composition | ✅ `contextFor()` | — | — |
| Outbound queue until ready | ✅ | — | — |
| Reconnect replay (creds/connect/join) | ✅ | — | — |
| Process isolation / spawning | — | ✅ `ProcessManager` | runs platform code |
| Talks to external networks | — | — | ✅ |
| Encrypted credential storage | — | ✅ writes (Redis) | ✅ reads (decrypts) |

The client is an **ergonomic SDK, not a trust boundary**. Anything it does for
safety, the server also does — authoritatively. You could bypass the SDK and
emit raw Socket.IO events; the server would still validate everything.

## Validation Model

> **Validation authority lives entirely on the server, in both directions.** The
> client *also* validates, but only what it is about to send, and only as a local
> fail-fast convenience. The server never relies on the client having validated
> anything.

Each platform defines **three** schema kinds, which map to message directions:

| Schema | Describes | Server uses it | Pushed to client | Client uses it |
|---|---|---|---|---|
| `credentials` | app→server (set creds) | ✅ inbound (auth) | ✅ yes | ⚠️ advisory |
| `messages` | app→server (commands) | ✅ inbound (auth) | ✅ yes | ⚠️ advisory + `contextFor` |
| `responses` | platform→app (replies) | ✅ outbound (auth) | ❌ no | — |

This is why the server publishes schemas yet validation remains a server
responsibility: it publishes **only the two inbound schemas** (`credentials` +
`messages`) — exactly what the client needs to (a) sanity-check what *it* is
about to send and (b) build `@context` arrays. The `responses` schema stays
**server-side only**, because validating platform replies is the server's job;
the client simply trusts (and normalizes) what arrives.

Both the client pre-check and the server's inbound check run the **same schema
rules** — the client just received a copy of those rules over the wire during the
schema handshake.

## Client ⇄ Server Coordination

### Connect & schema handshake

On connect (and every reconnect) the client fetches the platform schema registry,
then caches it along with a server-supplied fingerprint. On a later request it
echoes the fingerprint so the server can skip re-sending an unchanged registry.

```mermaid
sequenceDiagram
    participant C as SockethubClient
    participant S as Server

    C->>S: connect
    C->>S: emit("schemas", lastFingerprint?)
    alt first connect (no fingerprint) or registry changed
        S-->>C: full registry {contexts, per-platform credentials+messages, fingerprint}
        C->>C: cache registry + fingerprint, register validators
    else reconnect, fingerprint matches
        S-->>C: {unchanged: true}  (tiny)
        C->>C: reuse cached registry
    end
    C->>C: ready() resolves — contextFor()/validateActivity usable
```

Until `ready()` resolves, outbound events from your app are **queued in memory**
and flushed automatically once the registry is applied.

### Sending a command (outbound)

```mermaid
sequenceDiagram
    participant A as Your app
    participant C as SockethubClient
    participant S as Server
    participant Q as Redis queue
    participant P as Platform child

    A->>C: emit("message", activity)
    C->>C: normalize (expand actor/target)
    C->>C: validateActivity ⚠️ advisory
    alt invalid locally
        C-->>A: client error (never leaves the process)
    else valid
        C->>S: socket.emit("message", activity)
        S->>S: normalize → validate ✅ authoritative
        alt invalid
            S-->>A: error ack (rejected, never queued)
        else valid
            S->>Q: enqueue job
            Q->>P: deliver job
            P->>P: decrypt creds, act on external network
            P-->>S: result / error
            S->>S: validate response ✅ (responses schema)
            S-->>A: ack (job result)
        end
    end
```

The client check and the server check enforce the **same** `messages` rules; the
client one just saves a round-trip when the activity is obviously malformed.

### Receiving an event (inbound)

Incoming events flow from the platform outward to every client session attached
to that platform instance. The client validates what it **sends** but not what it
**receives**, because the server already validated the outbound side.

```mermaid
sequenceDiagram
    participant P as Platform child
    participant S as Server (PlatformInstance)
    participant C as SockethubClient
    participant A as Your app

    P-->>S: activity (incoming event)
    S->>S: toExternalPayload + validateActivityStreamResponse ✅
    alt malformed
        S->>S: drop + log (never reaches any client)
    else ok
        S->>C: socket.emit("message", activity)
        C->>C: normalize (no validation)
        C->>A: "message" handler
    end
```

## Reconnection & Replay

Networks drop. The client makes reconnection transparent by remembering the
*state-establishing* activities you sent and replaying them — in dependency
order — once the new connection is ready. This is one of the main reasons to use
the SDK rather than a raw socket.

### What the client remembers

The client keeps three in-memory maps, updated as you emit:

| Map | Filled by | Cleared by |
|---|---|---|
| `credentials` | `credentials` activity (by actor id) | newer `credentials`; `clearCredentials()` |
| `connect` | a `connect` message | a `disconnect` message, sent or received |
| `join` | a `join` message | a `leave` message |

`leave`/`disconnect` are treated as the inverse of `join`/`connect`, so the
remembered set always reflects your *current intended* state, not raw history.

### What happens on reconnect

```mermaid
sequenceDiagram
    participant C as SockethubClient
    participant S as Server
    participant P as Platform

    Note over C: socket drops, then reconnects
    C->>S: connect (new socket) + schema handshake
    C->>C: ready() resolves
    Note over C: replay in dependency order
    C->>S: replay credentials  (re-auth first)
    S-->>C: credentials answered
    C->>S: replay connect      (re-establish platform sessions)
    C->>S: replay join         (re-join rooms/channels)
    C->>S: flush queued outbound messages
    S->>P: re-run as normal validated jobs
    S-->>C: connect and join answered
    Note over C: replay_complete
```

Replay order matters — **credentials → connect → join → queued messages** — so
the platform is authenticated before it's asked to connect, and connected before
it's asked to join a room. The client waits for the credentials to be answered
before it sends the rest, and skips the `connect` and `join` of an account whose
credentials failed. Each failure is reported to the app as `replay_error`.

### Important properties

- **In memory only.** Nothing is persisted to localStorage, cookies, IndexedDB,
  or disk. State survives a brief network blip but is cleared on page refresh /
  tab close, and is not shared between tabs.
- **The server still validates replays.** Replayed credentials may have expired
  or been revoked; the server re-validates each replayed activity like any other
  inbound message, and persistent-platform session sharing is re-checked.
- **Opt out** by calling `sc.clearCredentials()` (e.g. on `disconnect`) if you
  don't want automatic credential replay.

See the [Client Guide](client-guide.md) for the app-facing API.

## Core Architectural Decisions

### Process Isolation

Think of Sockethub as a manager supervising multiple specialized workers, where each worker
is completely independent:

**Each Platform = Separate Process**: Every protocol (IRC, XMPP, Feeds) runs as its own child
process spawned by the main server. If the IRC platform crashes while processing a message, it
doesn't affect XMPP or the main server. The caller of the in-flight message is still answered.
See [When a worker stops](#when-a-worker-stops).

**Per-Login Isolation for Persistent Platforms**: For platforms that maintain connections (like
IRC or XMPP), each user login gets its own dedicated process. So if Alice connects to IRC as
"alice" and Bob connects as "bob", they each get separate IRC processes. This means:

- Alice's IRC connection problems don't affect Bob's
- Memory leaks from one user's connection are contained
- Each user's IRC session can be managed independently

**Why This Matters**: In traditional architectures, one bad connection or memory leak can bring
down the entire service. Sockethub's isolation means problems are contained to individual users
and platforms.

### When a worker stops

The parent answers every callback still waiting on a worker when that worker
exits unexpectedly, reports a fatal error over IPC, or misses its heartbeat.
The callback is `type: "error"` and tells the client to treat an in-flight
send as possibly delivered. The exact strings are in
[Interrupted jobs](client-guide.md#interrupted-jobs). Heartbeat timing is
[configurable](configuration.md#platform-heartbeats).

A later request that routes to that same connection can find the process
already dead. The server waits until any teardown already in progress has
finished, then starts a replacement on the same Redis queue. The dead worker
keeps its slot through that handoff, so another start cannot pass the same
cap before the replacement is recorded. A completion or failure the server
was already reading is delivered on its callback before any callbacks move.
The replacement's event stream starts at the end of the Redis stream, so
the replacement would not see that result. Callbacks still waiting then
move onto the replacement, and the job can still finish once. The old
queue connection closes after the replacement is recorded and leaves the
shared queue in place. It does not pause or resume that queue. A late
credentials result from the dead worker would otherwise pause it, and the
next add fails with `queue closed`, or resume a queue the replacement had
paused because its own credentials had failed.

If the request passes the first cap and start-rate checks and the
replacement is then refused during the handoff, or the new process fails to
start, those callbacks are answered instead and the queue is deleted. The reason begins
`platform worker stopped and could not be restarted`, and nothing retries
the handoff. The request that asked for the worker still receives the
refusal. See [Interrupted jobs](client-guide.md#interrupted-jobs). Shutdown
of a worker that has no replacement also deletes the queue.

After the server has handed a completed result to the caller, it deletes
that job and its completion event from Redis. If the delete fails, the job
is removed when a later job on that queue completes and it is more than
five minutes old. A failed job stays until a later job on that queue fails
and it is more than five minutes old. Shutting the worker down deletes the
queue with whatever is left. Queue names include a random server id, so a new boot uses
new queues. A previous boot's queues stay until the sweep in
[Redis configuration](configuration.md#redis-configuration).

### Session Isolation

Every client WebSocket connection gets its own completely isolated environment:

- **Unique Session ID**: Generated per connection for complete isolation
- **Dedicated Encryption**: 32-character secret key per session
- **Redis Namespace**: keys scoped per session (parent + session id) prevent cross-session access
- **Automatic Cleanup**: All session data cleared on disconnect

### Job Queue Coordination

Redis and BullMQ provide reliable, encrypted communication between server and platforms:

- **Async Processing**: Server doesn't block waiting for platform responses
- **Message Encryption**: Messages, results and failure reasons are encrypted
  before they are stored
- **Completed results**: Deleted from Redis once delivered to the caller. A
  restart does not resume another boot's queues. See
  [When a worker stops](#when-a-worker-stops).
- **Platform Routing**: Each platform has dedicated queues per session

## Message Flow

### Client to Platform

```
1. Client sends ActivityStreams message via WebSocket
2. Server validates message through middleware pipeline
3. Server encrypts message and adds to platform's job queue
4. Platform worker receives encrypted job from queue
5. Platform worker decrypts job and calls appropriate method
6. Platform translates to external protocol (IRC, XMPP, HTTP, etc.)
7. Platform sends response back through queue to client
```

### Platform to Client

```
1. External service sends data to platform (incoming IRC message, etc.)
2. Platform converts to ActivityStreams format
3. Platform sends message directly to server via IPC
4. Server routes message to appropriate WebSocket client(s)
```

### Example Flow (IRC Message)

```javascript
// 1. Client sends ActivityStreams
{
  "type": "send",
  "@context": [
    "https://www.w3.org/ns/activitystreams",
    "https://sockethub.org/ns/context/v1.jsonld",
    "https://sockethub.org/ns/context/platform/irc/v1.jsonld"
  ],
  "actor": { "id": "mynick@irc.libera.chat", "type": "person", "name": "mynick" },
  "target": { "id": "#javascript@irc.libera.chat", "type": "room", "name": "#javascript" },
  "object": { "type": "message", "content": "Hello!" }
}

// 2. Server queues encrypted job for IRC platform
// 3. IRC platform worker receives job
// 4. IRC platform sends: "PRIVMSG #javascript :Hello!"
// 5. IRC platform reports success back to client
```

## Security Model

### Encryption Everywhere

- **Session Keys**: Unique 32-character encryption key per client session
- **Encrypted at rest**: credentials, job payloads, job results and platform failure reasons
  are encrypted before being stored in Redis
- **Encrypted on the queue**: job messages are encrypted between the server and platform workers
- **Transport**: the browser↔server Socket.IO hop is not app-encrypted — serve over HTTPS/WSS

### Multi-Level Isolation

- **Process Level**: Platforms run in separate memory spaces
- **Session Level**: Each client session has isolated Redis namespace
- **Network Level**: Platforms can be sandboxed or run on separate machines
- **Credential Scoping**: Each platform only accesses its own credentials per session

### Validation Pipeline

The per-session middleware chain runs on each inbound event; the validated job is
then handed to the job-queue layer, which encrypts the payload as it enqueues:

```
middleware:  normalize (shape and nesting) → schema validation → credential handling
job queue:   queue.add() → encrypt payload → enqueue (Redis/BullMQ)
```

Normalization rejects a message that is not an object, or that nests objects
more than 64 levels deep, before schema validation runs. Failures anywhere in
this chain return a short acknowledgement that omits the submitted activity;
see [Message limits](client-guide.md#message-limits) in the client guide.

Encryption is not a middleware step — it happens inside `@sockethub/data-layer`
(`JobQueue.createJob` → `encryptActivityStream`) when `platformInstance.queue.add()`
is called; the worker decrypts via `decryptJobData` before running the platform
handler. It encrypts the handler's result or error message with the same secret,
and `JobQueue` decrypts that before emitting `completed` or `failed`.

## Platform Types

Platforms are configured to operate in two different modes based on their protocol requirements:

### Stateless Platforms

These do not keep a connection between jobs. One shared worker serves every
session. Article, CalDAV, CardDAV, feeds, media, metadata, Web Push, and the outgoing
Messenger, Instagram, and WhatsApp platforms work this way, as does dummy.

### Persistent Platforms

These keep a long-running connection for an actor. IRC and XMPP share a worker
across sockets that submitted the same credentials. Email is persistent too,
but each client session has its own worker and IMAP connection, including when
the credentials match. See
[Credential sharing](configuration.md#credential-sharing-and-anonymous-reconnects).

The platform configuration determines which mode a platform operates in, affecting how many
processes are spawned and how credentials are handled.

## Scalability Characteristics

### Horizontal Scaling

- **Multiple Server Instances**: Load balance WebSocket connections across servers
- **Redis Clustering**: Distribute job queue and credential storage
- **Platform Distribution**: Run platform workers on dedicated machines
- **Geographic Distribution**: Platforms can be closer to target services

### Resource Management

- **Connection Pooling**: Platforms reuse connections where possible
- **Process Lifecycle**: Platform processes automatically cleaned up on session end
- **Memory Limits**: Platform crashes contained to individual processes
- **Job Persistence**: Queued jobs belong to one server run and do not
  survive a restart. Scheduled Web Push messages are stored separately, so
  they survive a restart

## ActivityStreams Translation

The core value of Sockethub is translating between web-friendly ActivityStreams and traditional
internet protocols:

### Incoming Translation

```
IRC: ":alice!user@host PRIVMSG #room :hello world"
  ↓
ActivityStreams: {
  "type": "send",
  "@context": ["...as2", "...sockethub", "...irc"],
  "actor": { "id": "alice@irc.libera.chat", "type": "person", "name": "alice" },
  "target": { "id": "#room@irc.libera.chat", "type": "room", "name": "#room" },
  "object": { "type": "message", "content": "hello world" }
}
```

### Outgoing Translation  

```
ActivityStreams: {
  "type": "join",
  "@context": ["...as2", "...sockethub", "...irc"],
  "actor": { "id": "mynick@irc.libera.chat", "type": "person", "name": "mynick" },
  "target": { "id": "#room@irc.libera.chat", "type": "room", "name": "#room" }
}
  ↓
IRC: "JOIN #room"
```

### Unified Interface

Web applications send the same ActivityStreams format regardless of target protocol:

```javascript
// Same message format works for IRC, XMPP, or any messaging platform
// Only the @context array changes to select the platform
{
  "type": "send",
  "@context": [
    "https://www.w3.org/ns/activitystreams",
    "https://sockethub.org/ns/context/v1.jsonld",
    "https://sockethub.org/ns/context/platform/irc/v1.jsonld"
  ],
  "actor": { "id": "user@irc.libera.chat", "type": "person", "name": "user" },
  "target": { "id": "#room@irc.libera.chat", "type": "room", "name": "#room" },
  "object": { "type": "message", "content": "Hello!" }
}
```

## Extension Points

### Custom Platforms

Create new platforms by implementing the standard interface and packaging as npm modules
following the `@sockethub/platform-*` naming convention. Add to the platform configuration
array to enable.

### Middleware Pipeline

Extend server functionality through middleware for custom validation, message transformation,
authentication integration, or monitoring.

This architecture provides a robust, secure, and scalable foundation for bridging web
applications with any internet protocol while maintaining strong isolation and reliability
guarantees.
