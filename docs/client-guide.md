# Client Guide

Practical guide to using the Sockethub client library in web applications.

## Quick Start

### Installation

You can load the client directly from a running Sockethub server or install it
from npm/bun for bundling in your app.

**From Sockethub Server** (recommended):

The client library is automatically served by the Sockethub server:

```html
<script src="http://localhost:10550/socket.io.js"></script>
<script src="http://localhost:10550/sockethub-client.js"></script>
```

These scripts set `io` and `SockethubClient` as globals.

**From npm**: `npm install @sockethub/client socket.io-client`

### Basic Setup

Give the client the server's base URL. It discovers the Socket.IO endpoint
from there and connects:

```javascript
// Browser, using the io and SockethubClient globals from the script tags
const sc = await SockethubClient.connect('http://localhost:10550');
```

```javascript
// Node.js / bundler
import SockethubClient from '@sockethub/client';

const sc = await SockethubClient.connect('http://localhost:10550');
```

`connect()` rejects with a `DiscoveryError` that says what went wrong when the
server cannot be reached or is not a Sockethub server. Options such as
`initTimeoutMs`, or Socket.IO settings under `socketOptions`, go in a second
argument. The server's descriptor (API version, platforms, endpoints) is kept
as `sc.descriptor`; see [Bringing your own socket](#bringing-your-own-socket)
if you need to construct the Socket.IO connection yourself.

**Handling events**:

```javascript
// Handle messages
sc.socket.on('message', (msg) => console.log('Received:', msg));

sc.socket.on('ready', (info) => {
  console.log('Sockethub ready:', info.reason, `API v${info.apiVersion}`,
    info.platforms.map((p) => ({ id: p.id, apiVersion: p.apiVersion })));
});

sc.socket.on('init_error', (e) => {
  console.warn('Sockethub init issue:', e.error);
});
```

### First Message

```javascript
// Wait for schema registry before using contextFor()
try {
  await sc.ready();
} catch (err) {
  console.error('Sockethub failed to initialize:', err);
  return;
}

sc.socket.emit('message', {
  type: 'echo',
  '@context': sc.contextFor('dummy'),
  actor: { id: 'test', type: 'person' },
  object: { type: 'message', content: 'Hello!' }
}, (response) => {
  if (response?.error) {
    console.error('Send failed:', response.error);
    return;
  }
  console.log('Ack:', response);
});
```

**Important:** `contextFor()` requires the schema registry, so it can only be
called after `ready()` resolves. If you need to emit before `ready()`, provide
the `@context` array directly instead of using `contextFor()`. SockethubClient
queues outbound events and flushes them once initialization completes.

## Checking Results (Success/Failure)

### 1. Check the emit callback for request outcome

For client-initiated operations, pass a callback to `emit`. Treat any payload
with `error` as failure.

```javascript
sc.socket.emit('message', {
    type: 'send',
    '@context': sc.contextFor('irc'),
    actor: { id: 'mynick@irc.libera.chat', type: 'person', name: 'mynick' },
    target: { id: '#sockethub@irc.libera.chat', type: 'room', name: '#sockethub' },
    object: { type: 'message', content: 'Hello channel' }
}, (result) => {
    if (result?.error) {
        console.error('Send failed:', result.error);
        return;
    }

    console.log('Send succeeded:', result);
});
```

This same pattern applies to `credentials` events.

### 2. Listen for incoming platform events on `message`

Not all messages are direct responses to your last request. Platforms can also
push messages/events asynchronously.

```javascript
sc.socket.on('message', (msg) => {
    if (msg?.error) {
        console.warn('Incoming platform error:', msg.error, msg);
        return;
    }

    console.log('Incoming platform event:', msg);
});
```

### 3. Handle transport-level connection failures

```javascript
sc.socket.on('connect', () => console.log('Connected'));
sc.socket.on('disconnect', () => console.log('Disconnected'));
sc.socket.on('connect_error', (err) => console.error('Socket error:', err));
```

Use these to represent WebSocket health in your UI, separate from platform job
success/failure.

## Core Patterns

### ActivityStreams Format

```javascript
{
  "type": "send",            // Action: send, connect, join, fetch
  "@context": sc.contextFor("irc"),  // Canonical contexts for this platform
  "actor": { "id": "user@irc.libera.chat", "type": "person", "name": "user" },  // Who
  "target": { "id": "#room@irc.libera.chat", "type": "room", "name": "#room" },  // Where (optional)
  "object": { "type": "message", "content": "Hi!" }   // What
}
```

The `actor` object must have an `id` and `type` field, and if `name` does not exist,
the `id` will be used for display purposes.

For IRC, room targets use `<prefix>channel@server` in `target.id` (for
example `#sockethub@irc.libera.chat` or `&local@irc.libera.chat`). The
channel prefix must be one of the server's `CHANTYPES` (commonly `#` and `&`,
and servers may also advertise `+` or `!`). Put the channel name as it
appears on IRC in `target.name` (for example `#sockethub` or `&local`).
Keeping the channel prefix in `target.id` preserves the IRC channel name and
distinguishes room ids from person ids (`nick@server`); additional sigils are
preserved as well (for example `##private@irc.libera.chat`).

### Platform-Specific Object Properties

The standard ActivityStreams fields cover common concepts like content and type,
but real protocols have richer ideas — threading, read receipts, delivery
options, and more. You can put those extra fields directly into the `object`
you're sending, and Sockethub passes them through to the platform without
rejecting them.

Once `ready()` resolves, the client knows what each platform accepts:

```javascript
await sc.ready();

sc.socket.emit('message', {
    type: 'send',
    '@context': sc.contextFor('irc'),
    actor: { id: 'me@irc.libera.chat', type: 'person', name: 'me' },
    target: { id: '#general@irc.libera.chat', type: 'room', name: '#general' },
    object: {
        type: 'message',
        content: 'Hello!',
        replyTo: 'msg-42'   // platform-specific field
    }
});
```

### Platforms Requiring Credentials

```javascript
await sc.ready();

// 1. Send credentials
sc.socket.emit('credentials', {
    '@context': sc.contextFor('irc'),
    type: 'credentials',
    actor: { id: 'mynick@irc.libera.chat', type: 'person', name: 'mynick' },
    object: {
        type: 'credentials',
        nick: 'mynick',
        server: 'irc.libera.chat',
        secure: true
        // password: 'secret'              // SASL PLAIN (traditional password)
        // token: 'my-access-token',      // SASL PLAIN with token (e.g. Libera PAT)
        // token: 'oauth-access-token',   // or for OAUTHBEARER (requires saslMechanism below)
        // saslMechanism: 'OAUTHBEARER'   // required for OAuth 2.0 bearer tokens (RFC 7628)
    }
});

// 2. Connect
sc.socket.emit('message', {
    type: 'connect',
    '@context': sc.contextFor('irc'),
    actor: { id: 'mynick@irc.libera.chat', type: 'person', name: 'mynick' }
});
```

The XMPP platform accepts a single `password` field. If your deployment expects
a pre-issued auth token in the SASL PLAIN password slot, pass that token
string as `password`. This is only compatible with deployments that explicitly
accept bearer-style tokens there.
See [packages/platform-xmpp/README.md](../packages/platform-xmpp/README.md#authentication)
for the full credential reference.

```javascript
// XMPP using a bearer-style token string in the password slot
sc.socket.emit('credentials', {
    '@context': sc.contextFor('xmpp'),
    type: 'credentials',
    actor: { id: 'user@jabber.net', type: 'person' },
    object: {
        type: 'credentials',
        userAddress: 'user@jabber.net',
        password: 'pre-issued-auth-token',
        resource: 'phone'
    }
});
```

### Anonymous IRC Username Collisions

If two sockets use the same IRC actor (same `context` + `actor.id`) without a
password, they do not share one running IRC session. Each gets its own
connection, and IRC decides what happens next — the second one normally fails
because the nick is already taken:

```json
{
  "context": "irc",
  "type": "connect",
  "actor": { "id": "mynick@irc.libera.chat", "type": "person", "name": "mynick" },
  "id": "1",
  "error": "unable to connect to server: nicknames unavailable"
}
```

The error comes from IRC rather than from Sockethub. Earlier versions rejected
this with `unable to attach session for this actor`; that message no longer
exists, because it also revealed whether someone else was connected as that
actor.

Client apps should treat any callback payload containing `error` as a failed
action and reset UI state accordingly (for example, re-enable a connect button).

Small exception: after a browser refresh, a reconnect from the same client IP
lands back on the original connection while the old stale socket is waiting for
janitor cleanup.

### IRC connection loss

If the IRC socket drops while the browser Socket.IO connection stays up,
the platform reconnects on its own and rejoins its channels. Commands sent
before the connection is back fail with `IRC connection lost, reconnecting`.
Details are in the
[IRC platform README](../packages/platform-irc/README.md#connection-loss).

### IRC nick changes

Send `update` with `object.type` `"address"`. `actor` is the current identity.
`target` is the new one: `id` is `newnick@server` and `name` is the nick.

When the acknowledgement has no `error`, switch to the new actor for later
commands. `@sockethub/client` does that for reconnect replay: it moves the
stored credentials, connect, and join entries to the new actor. It does not
rewrite the credential object. `nick`, `password`, and `token` stay as
submitted. The server selects the live connection by a fingerprint of that
object, so a reconnect that also changes `nick` opens a different session.

An acknowledgement that contains `error`, or that arrives as an `Error`
(timeout or a dropped socket), leaves replay state on the previous actor.
An incoming `update` that reports a rename of an actor this session holds
moves replay state the same way, unless that message includes `error`. A
rename of some other nick does not.

The IRC server's reason text is the `error` string when it rejects the nick.
A collision with credentials already stored for the new actor is refused
before `NICK` is sent. Details and the numeric replies that fail the command
are in the [IRC platform README](../packages/platform-irc/README.md#nick-changes).

### Message limits

Each Socket.IO message is capped by `sockethub:maxPayloadBytes` (256 KiB by
default, see [Configuration](configuration.md#server-settings)). Nesting is
capped separately: an object or array may sit at most 64 levels below the
message root. Strings, numbers, booleans, and null do not add a level. This
limit is fixed and applies to `message`, `credentials`, and each HTTP actions
message. A deeper payload is rejected with:

```json
{ "error": "activity stream nesting too deep." }
```

Any failure before a job is queued, such as a malformed payload, a schema
validation error, a refused persistent platform instance, or a platform that
is shutting down, comes back as a short acknowledgement rather than your
activity plus `error`. It carries `error` (at most 256 characters) and keeps
your `@context` and `type` only when they are short and well-formed (an array
of at most 8 strings of 256 characters, and a string of at most 64
characters). Actor, object, target, and credential fields are never echoed.
Correlate the failure with the emit callback, or with the HTTP request that
carried the activity. The instance-limit messages are listed under
[Rate limiting](configuration.md#rate-limiting).

A job that a platform ran and failed still comes back as the original
activity plus `error`.

### Interrupted jobs

A job whose worker dies before that result is ready comes back on the emit
callback as a short `type: "error"` object. `actor.id` is the connection's
actor, or the platform name for a platform that keeps no connection and
runs every job in one worker. `@context` is the
platform's usual three-URL context.

The `error` string always ends with:

<!-- markdownlint-disable MD013 -->

`pending operation interrupted; message submission may already have succeeded; do not automatically retry sends`

<!-- markdownlint-enable MD013 -->

The reason in front of that suffix is one of:

- `Error: session thread closed unexpectedly: <code>` when the process
  exits on its own. `<code>` is the exit code, or `null` when a signal such
  as `SIGKILL` ended the process.
- The platform's own fatal text, such as `out of memory`.
- `heartbeat timeout after <milliseconds>ms` when the process stops sending
  heartbeats. The default limit is 15 seconds. See
  [Platform heartbeats](configuration.md#platform-heartbeats).
- `credentials replaced` when this session submits new credentials for the
  same actor on a platform that does not share a worker (email).
- `platform worker stopped and could not be restarted` when the process is
  already dead, a request has started handing its jobs to a replacement,
  that replacement cannot be committed, and this callback is still waiting.
  The request that tried to start the worker receives the instance-cap error,
  the per-address start-rate error, or the error from starting the process.
  The queue is deleted. See
  [Rate limiting](configuration.md#rate-limiting).

Treat a send that was in flight as possibly delivered. A read or a connect
can be tried again after the client connects again. Match the failure to
the emit callback. That callback is where the request's object and target
remain available.

An unexpected exit or a fatal report from the platform is also pushed to
every socket attached to that worker, as a `message` event with
`type: "error"`. That copy is the reason text alone. A heartbeat timeout
answers waiting callbacks only.

A later message for that same connection, sent while callbacks are still
waiting and the old process is already dead, moves those callbacks to the
new worker. The job can still finish there. A callback the dead worker
already answered stays answered. A completion or failure the server was
already reading is delivered on its callback first, as a normal result, and
that callback is not moved. The replacement never reads that event. A late
credentials result from the dead worker does not pause or resume the queue
the replacement shares. Pausing it would make the next add fail with
`queue closed`. See
[When a worker stops](architecture.md#when-a-worker-stops).

## Platform Examples

### Dummy (Testing)

```javascript
sc.socket.emit('message', {
    type: 'echo',
    '@context': sc.contextFor('dummy'),
    actor: { id: 'test', type: 'person' },
    object: { type: 'message', content: 'test' }
});
```

### Feeds (RSS/Atom)

```javascript
sc.socket.emit('message', {
    type: 'fetch',
    '@context': sc.contextFor('feeds'),
    actor: { id: 'https://example.com/feed.xml', type: 'feed' },
    // optional filters: entries published at/after `since`, at most `limit`
    object: { since: '2024-01-01T00:00:00.000Z', limit: 10 }
});
```

### IRC (Chat)

```javascript
// Join channel
sc.socket.emit('message', {
    type: 'join',
    '@context': sc.contextFor('irc'),
    actor: { id: 'mynick@irc.libera.chat', type: 'person', name: 'mynick' },
    target: { id: '#channel@irc.libera.chat', type: 'room', name: '#channel' }
});
```

## Client Features

- **Endpoint discovery**: `SockethubClient.connect(baseUrl)` finds the Socket.IO
  endpoint from the server's service descriptor; `sc.descriptor` keeps it
- **Schema-driven init**: `ready()` resolves when the server's schema registry is loaded
- **API versions, not package versions**: the bootstrap reports `apiVersion` for
  Sockethub and for each platform — the SemVer major of the corresponding
  package. Use these for compatibility checks; exact package versions are not
  published to clients
- **Registry caching**: the registry is fetched once and cached; on reconnect the
  client echoes a fingerprint so the server skips re-sending an unchanged registry
- **Context composition**: `contextFor(platform)` builds canonical `@context` arrays
- **Outbound queueing**: Messages sent before `ready()` are queued and flushed automatically
- **Auto-replay**: Credentials and connections restored on reconnect. Listen for
  `replay_error` and `replay_complete` to learn the outcome; see
  [Replay Results](../packages/client/README.md#replay-results)
- **ActivityStream handling**: outbound messages are normalized and validated against
  the platform's schema (via `@sockethub/schemas`) before sending; incoming messages
  are normalized before delivery. Validation is skipped automatically where the
  environment blocks code generation (see
  [Browser extensions and CSP](#browser-extensions-and-csp))
- **Connection state**: Check `sc.socket.connected` for status

## Browser extensions and CSP

Browser-extension pages (Manifest V3) run under a Content Security Policy that
forbids `eval` and `new Function`, which Ajv needs to compile JSON schemas. In
such an environment the client detects that code generation is unavailable and
skips client-side activity validation instead of throwing while loading. No
configuration is required, and the Sockethub server still validates every
message.

Discovery still validates the service descriptor in that environment. It uses
a structural check with the same accept and reject rules as the JSON Schema,
including the optional `webpush` object: `publicKey` must be a non-empty
string and `scheduling` must be a boolean.

To skip client-side activity validation everywhere, pass `validation: "off"`:

```javascript
const sc = await SockethubClient.connect(baseUrl, { validation: "off" });
```

`validation: "off"` skips activity validation only. Discovery still checks
the service descriptor.

## HTTP Actions (no WebSocket)

For one-shot work such as fetching a feed, extracting page metadata, or a
CalDAV query, a client can skip the WebSocket and `POST` ActivityStreams
messages over plain HTTP. The messages go through the same validation,
credential handling, and platform pipeline as the Socket.IO transport. Only
the transport differs: a request carries a batch of messages, and the response
streams one result per message as NDJSON (newline-delimited JSON).

HTTP actions are off by default; the operator enables them with
`httpActions.enabled` (see [Configuration](configuration.md#http-actions)).
The service descriptor advertises the endpoint path when it is on, so a
client needs only the server's base URL. `sc.endpointUrl('httpActions')`
returns the absolute URL, or `undefined` when the server has it off. A client
that never opens a socket can fetch the descriptor itself:

```js
import { discoverSockethub, resolveEndpoint } from '@sockethub/client';

const base = 'http://localhost:10550';
const { endpoints, apiVersion, platforms } = await discoverSockethub(base);
// endpoints.httpActions: '/sockethub-http', or undefined when disabled
// platforms: [{ id: 'feeds', apiVersion: 4 }, ...]
const httpActionsUrl =
    endpoints.httpActions && resolveEndpoint(base, endpoints.httpActions);
```

`resolveEndpoint()` refuses a path that would resolve to another origin, so
requests carrying credentials cannot be redirected by a bad descriptor.

Without the client library, `GET` the base URL with
`Accept: application/json`, or the HTTP actions path with no request ID; both
return the same descriptor. The server info page at the root URL shows the
same endpoints to humans.

### Sending a request

`POST` a JSON array of messages (a single object also works) with a request ID
that is unique and unguessable, such as a UUID. The ID can travel in the
`X-Request-Id` header, the `X-Sockethub-Request-Id` header, or a `requestId`
field in the body. Anyone who knows the ID can replay the results until they
expire, so treat it like a secret: prefer the header over the path or query
string when replaying, since URLs are routinely written to proxy and access
logs, and keep server log files at least as protected as the results they
would unlock.

```js
const requestId = crypto.randomUUID();
const res = await fetch('http://localhost:10550/sockethub-http', {
    method: 'POST',
    headers: {
        'Content-Type': 'application/json',
        'X-Request-Id': requestId,
    },
    body: JSON.stringify([
        {
            '@context': [
                'https://www.w3.org/ns/activitystreams',
                'https://sockethub.org/ns/context/v1.jsonld',
                'https://sockethub.org/ns/context/platform/feeds/v1.jsonld',
            ],
            type: 'fetch',
            actor: { id: 'https://example.com/feed.xml', type: 'feed' },
        },
    ]),
});
```

Messages that need credentials send them the same way as over Socket.IO: put a
`credentials` message first in the array, then the messages that use them. The
response acknowledges the credentials with a minimal `credentials-ack` carrying
`actor.id`; a rejected `credentials` message uses the same shape plus `error`.
The credential object itself is never echoed back or cached.

### Reading the response

The body is `application/x-ndjson`, one complete JSON object per line, streamed
as results arrive. Read it incrementally rather than waiting for the whole
body:

```js
const reader = res.body.getReader();
const decoder = new TextDecoder();
let buffered = '';
while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    const lines = buffered.split('\n');
    buffered = lines.pop();
    for (const line of lines) {
        if (line.trim()) handle(JSON.parse(line));
    }
}
```

Each line is an ActivityStreams object. Errors raised by the server itself,
such as a request or idle timeout or a payload it cannot route to a handler,
arrive as a line with `type: 'error'` and an `error` string. A message rejected
before it is queued keeps the `type` you sent and adds `error`; see
[Message limits](#message-limits). A job that ran and failed is the original
activity plus `error`. In every case the HTTP status stays 200 once the request
was accepted, so a `200` does not mean every line succeeded.

### Replaying results

Results are cached under the request ID for the operator's `idempotencyTtlMs`
(five minutes by default). If the connection drops mid-stream, fetch them again
by path or query string:

```bash
curl -N http://localhost:10550/sockethub-http/<requestId>
curl -N "http://localhost:10550/sockethub-http?requestId=<requestId>"
```

Repeating the original `POST` with the same ID replays the cached results too.
If the request is still running you get `409` instead.

### Limits and CORS

The operator controls the maximum messages per request, payload size, total
request timeout, and idle timeout between streamed lines. Browser apps on a
different origin need that origin allowed in `sockethub.cors.origin`, the same
setting that governs Socket.IO connections. Details and defaults are in
[Configuration](configuration.md#http-actions).

## Bringing your own socket

`connect()` is the normal way in. Construct the Socket.IO connection yourself
only when discovery cannot work for you: the server is older than endpoint
discovery, a proxy exposes the Socket.IO path but not the server root, or you
need to share one Socket.IO `Manager` with other namespaces. Hand the socket
to the constructor. The Socket.IO path is an `io()` option; appended to the
URL it would select a namespace instead.

```javascript
import SockethubClient from '@sockethub/client';
import { io } from 'socket.io-client';

const sc = new SockethubClient(
    io('http://localhost:10550', { path: '/sockethub' }),
    { initTimeoutMs: 5000 },
);
```

A client built this way has no `descriptor`; fetch it with
`discoverSockethub()` if you need it.

## Reference

- **[Client Package](../packages/client/)** - Full API documentation
- **[Schemas Package](../packages/schemas/)** - Activity stream validation, normalization, and JSON schemas
- **[HTTP Actions configuration](configuration.md#http-actions)** - Operator settings,
  request/response reference, API discovery
- **[ActivityStreams Spec](https://www.w3.org/TR/activitystreams-core/)** - Message format specification
