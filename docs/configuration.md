# Configuration

Sockethub configuration options for different deployment scenarios.

## Configuration File

Sockethub uses a JSON configuration file:

- Development: `sockethub.config.json` in current working directory
- Production: Specify via `--config` flag or `SOCKETHUB_CONFIG` environment variable

### Generating a Config File

`sockethub --write-config` writes a config file populated with every option
set to its default value, including a `$schema` reference for editor
validation and autocomplete:

```bash
sockethub --write-config                 # writes ./sockethub.config.json
sockethub --write-config my-config.json  # writes to the given path
sockethub --write-config -               # prints to stdout
```

It refuses to overwrite an existing file, and exits after writing (the server
does not start).

`sockethub --write-config-webpush-enabled` does the same with
[Web Push](../packages/platform-webpush/README.md) set up: the platform added
to `platforms`, a new key pair, and a
[scheduled delivery](#scheduled-delivery) secret. It takes the same path
argument:

```bash
sockethub --write-config-webpush-enabled --webpush-subject mailto:ops@example.org
```

Unlike `--write-config`, it also works on an existing file, adding only what
that file is missing. A key pair or secret already in the file is never
replaced. `--webpush-subject` is a contact URI for the operator, as `mailto:`
or `https:`, sent to push services so they can reach whoever runs the server.
It is stored as `vapid.subject`, the name the Web Push standard gives it, and
is needed whenever a key pair is created.

The generated file lists the schema's default platforms, minus `dummy`. Web
Push is bundled but not a default; `--write-config-webpush-enabled` adds it. That platform
exists for tests and the examples and should not be enabled in production;
add `@sockethub/platform-dummy` to `platforms` yourself if you want it.

### Unknown flags

Flags are checked before a config file is loaded and before a port is bound.
The first flag Sockethub does not recognize is printed, and the process exits
with status 2 instead of starting:

```text
unknown option: --write-confg (run sockethub --help for the list)
```

Anything after `=` is left off that line, so a mistyped URL or secret is not
echoed. A flag that takes no value is rejected the same way when written as
`--flag=value`. Those flags are `--help`, `-h`, `--version`, `-v`, `--info`,
`--sentry-test`, and `--sentry-test-crash`. `-c` takes the next argument;
`-c=path` is not accepted (`--config=path` is). Arguments that do not start
with `-` are not checked. A lone `-` is the stdout target for `--write-config`.

### Default Configuration Structure

```json
{
  "$schema": "https://sockethub.org/schemas/3.0.0-alpha.4/sockethub-config.json",
  "examples": true,
  "about": {
    "name": "",
    "description": "",
    "contact": "",
    "links": [],
    "showVersion": false,
    "showUptime": false
  },
  "logging": {
    "level": "info",
    "fileLevel": "debug",
    "file": "sockethub.log"
  },
  "platforms": [
    "@sockethub/platform-article",
    "@sockethub/platform-carddav",
    "@sockethub/platform-caldav",
    "@sockethub/platform-email",
    "@sockethub/platform-dummy",
    "@sockethub/platform-feeds",
    "@sockethub/platform-media",
    "@sockethub/platform-irc", 
    "@sockethub/platform-metadata",
    "@sockethub/platform-messenger",
    "@sockethub/platform-instagram",
    "@sockethub/platform-whatsapp",
    "@sockethub/platform-xmpp"
  ],
  "public": {
    "protocol": "http",
    "host": "localhost",
    "port": 10550,
    "path": "/"
  },
  "rateLimiter": {
    "windowMs": 1000,
    "maxRequests": 100,
    "blockDurationMs": 5000,
    "maxConnectionsPerIp": 20
  },
  "limits": {
    "maxPlatformInstances": 100,
    "maxInstancesPerSession": 10,
    "maxInstancesPerIp": 20,
    "maxStartsPerIpPerMinute": 60
  },
  "credentialCheck": {
    "reconnectIpSource": "socket",
    "proxyHeader": "x-forwarded-for"
  },
  "redis": {
    "url": "redis://127.0.0.1:6379"
  },
  "sentry": {
    "dsn": "",
    "environment": "production",
    "release": "",
    "enableLogs": false,
    "logLevels": ["warn", "error"],
    "enableMetrics": true,
    "tracesSampleRate": 0.1,
    "profileSessionSampleRate": 0,
    "sendDefaultPii": false
  },
  "sockethub": {
    "port": 10550,
    "host": "localhost", 
    "path": "/sockethub",
    "maxPayloadBytes": 262144
  },
  "httpActions": {
    "enabled": false,
    "path": "/sockethub-http",
    "requireRequestId": true,
    "maxMessagesPerRequest": 20,
    "maxPayloadBytes": 262144,
    "idempotencyTtlMs": 300000,
    "idempotencyMaxBytes": 1048576,
    "requestTimeoutMs": 30000,
    "idleTimeoutMs": 15000
  }
}
```

## Configuration Sections

### Server Settings

```json
{
  "sockethub": {
    "port": 10550,          // Port Sockethub listens on
    "host": "localhost",    // Bind address
    "path": "/sockethub",   // WebSocket endpoint path
    "maxPayloadBytes": 262144, // Maximum Socket.IO message size
    "cors": {
      "origin": "https://app.example.com, https://admin.example.com"
    }
  }
}
```

`sockethub:cors:origin` (default `"*"`) controls which web origins may connect
— it governs both socket.io connections and the HTTP actions endpoint. It
accepts `"*"`, a single origin, or a comma-separated list of origins; when a
list is configured, the matching request origin is echoed back in
`Access-Control-Allow-Origin`. See [CORS](#cors) for details. It can also be
set with the `SOCKETHUB_CORS_ORIGIN` environment variable or the
`--cors.origin` command-line flag.

`sockethub:maxPayloadBytes` (default `262144`, or 256 KiB) limits each
Socket.IO message before it enters validation or the Redis-backed job queue.
It can be overridden with `SOCKETHUB_MAX_PAYLOAD_BYTES`.

Nesting depth is a separate fixed limit of 64 levels and is not configurable.
See [Message limits](client-guide.md#message-limits).

### Platform heartbeats

Each platform child sends a heartbeat over IPC. When none arrives within
`timeoutMs`, the parent shuts that worker down and answers jobs that were
still waiting. The callback text is described in
[Interrupted jobs](client-guide.md#interrupted-jobs).

```json
{
  "platformHeartbeat": {
    "intervalMs": 5000,
    "timeoutMs": 15000
  }
}
```

- `intervalMs` (default `5000`): how often the child sends a heartbeat, and
  how often the parent checks. Override with
  `SOCKETHUB_PLATFORM_HEARTBEAT_INTERVAL_MS`.
- `timeoutMs` (default `15000`): silence, in milliseconds, after which the
  worker is shut down. The error includes how long the parent actually
  waited. Override with `SOCKETHUB_PLATFORM_HEARTBEAT_TIMEOUT_MS`.
- Set either value to `0` to disable the check. A disabled check leaves a
  wedged child in place until the process exits.

### Public Settings

For client connections and reverse proxy setups:

```json
{
  "public": {
    "protocol": "https",              // http or https
    "host": "sockethub.example.com",  // Public hostname
    "port": 443,                      // Public port
    "path": "/"                       // Public path prefix
  }
}
```

### Platform Management

Platforms are specified as an array of package names:

CalDAV permits only public HTTPS targets by default. Its optional
`packageConfig.allowInsecureHttp` and `packageConfig.allowPrivateAddresses`
flags relax those checks for deployments whose administrator explicitly needs
them. They cannot be supplied by browser clients.

```json
{
  "platforms": [
    "@sockethub/platform-article",
    "@sockethub/platform-carddav",
    "@sockethub/platform-caldav",
    "@sockethub/platform-email",
    "@sockethub/platform-dummy",
    "@sockethub/platform-feeds",
    "@sockethub/platform-media",
    "@sockethub/platform-irc",
    "@sockethub/platform-metadata",
    "@sockethub/platform-messenger",
    "@sockethub/platform-instagram",
    "@sockethub/platform-whatsapp",
    "@sockethub/platform-xmpp"
  ]
}
```

To disable a platform, remove it from the array.

`@sockethub/platform-webpush` is bundled but not loaded by default, because
it needs a key pair before it can send anything. Add it to the array and
configure it as described in its
[README](../packages/platform-webpush/README.md).

### Per-Platform Configuration (`packageConfig`)

Individual platforms can be configured under `packageConfig`, keyed by the
platform's full package name. These values are merged onto the platform's own
defaults when its child process starts (the file value wins; unset keys keep
the platform default):

```json
{
  "packageConfig": {
    "@sockethub/platform-article": {
      "archiveFallback": false
    },
    "@sockethub/platform-carddav": {
      "connectTimeoutMs": 15000,
      "concurrency": 10
    },
    "@sockethub/platform-caldav": {
      "connectTimeoutMs": 15000,
      "concurrency": 10,
      "discoveryCacheTtlMs": 300000
    },
    "@sockethub/platform-feeds": {
      "connectTimeoutMs": 5000
    }
  }
}
```

Each platform documents the keys it accepts in its own README. For platforms
with a declared config schema, the keys and value types of their `packageConfig`
entry are validated at startup — an unknown or mis-typed key is rejected (see
[Validation](#validation)). Entries for platforms without a declared schema are
passed through to the platform unvalidated.

#### Outbound URL guard

Feeds, metadata, media, article, Web Push, CalDAV, and CardDAV request client-supplied URLs through the
shared guarded dispatcher in `@sockethub/util`. XMPP and IRC apply the same address
check to the server they connect to. The check runs when the socket
connects, including every redirect hop. An address that does not parse is
refused. A connection is refused when the resolved address is any of:

- IPv4 loopback, private, link-local, carrier-grade NAT, or "this network":
  `0.0.0.0/8`, `10.0.0.0/8`, `127.0.0.0/8`, `169.254.0.0/16` (including the
  cloud metadata address `169.254.169.254`), `172.16.0.0/12`,
  `192.168.0.0/16`, `100.64.0.0/10`.
- IPv6 unique-local (`fc00::/7`) or link-local (`fe80::/10`).
- An IPv4 address embedded as IPv4-mapped (`::ffff:0:0/96`), IPv4-compatible
  (`::/96`), or well-known NAT64 (`64:ff9b::/96`). Those are judged with the
  IPv4 rules, so a public embedding such as `64:ff9b::8.8.8.8` is allowed.
- Any address under the local-use NAT64 prefix `64:ff9b:1::/48` (RFC 8215).
  The whole prefix is refused. Translation lengths inside it overlap, so
  decoding one length would treat a private target as public. The prefix is
  not globally routed; public IPv4 uses `64:ff9b::/96`.

When a hostname resolves to a blocked address, the error is
`blocked non-public address for <hostname>` and does not include the address
DNS returned. A client-supplied IP literal is named as given
(`blocked non-public address 10.0.0.1`), because that value was already in the
request.

`packageConfig.<platform>.allowPrivateAddresses: true` disables only this
address check. Scheme limits stay in effect. Feeds accept only `http:` and
`https:` URLs. Metadata rejects any other scheme. CalDAV and CardDAV require
`https:` unless `allowInsecureHttp` is set. XMPP accepts only a host name or
an `xmpp:` or `xmpps:` server URI. Do not enable
`allowPrivateAddresses` on a server that accepts untrusted clients.

### Rate Limiting

Protect against event flooding from individual clients:

```json
{
  "rateLimiter": {
    "windowMs": 1000,          // Time window in milliseconds
    "maxRequests": 100,        // Max events per window per client
    "blockDurationMs": 5000,   // Block duration after exceeding limit
    "maxConnectionsPerIp": 20  // Concurrent sockets per client IP
  },
  "limits": {
    "maxPlatformInstances": 100,
    "maxInstancesPerSession": 10,
    "maxInstancesPerIp": 20,       // Persistent instances per IP
    "maxStartsPerIpPerMinute": 60  // New persistent instances per IP per minute
  }
}
```

**Default limits:** 100 events per second per client, a 5 second block, 20
concurrent sockets per client IP, 100 persistent platform processes, 10 persistent
instances per socket session, 20 persistent instances per client IP, and 60
new persistent instances started per client IP per minute.

`maxPlatformInstances` limits persistent workers across the server. IRC, XMPP,
and email each use one process per actor and credential scope. IRC and XMPP can
share that process across sockets. Email does not, so two sessions on the same
mailbox consume two slots. Shared instances count against every attached
session and IP; reusing the same instance consumes no extra slot. An IP remains
charged until the worker shuts down, including for HTTP actions that have no
socket session. Clients behind a shared NAT share the IP quota.
`maxStartsPerIpPerMinute` bounds how fast one IP can churn workers, for example
by replacing credentials repeatedly. Reusing a running instance, such as after a
page refresh, does not count against it. A replacement that this rate would
reject is refused before the previous worker is shut down, so the existing
connection stays up.

Stateless platforms use one shared worker per enabled platform and are excluded
from these caps, so persistent connections cannot prevent their startup or
restart. In the schema default those platforms are article, CalDAV, CardDAV,
dummy, feeds, media, metadata, Messenger, Instagram, and WhatsApp.
`sockethub --write-config` omits dummy. With the other nine enabled, a full
persistent cap is at most `100 + 9 = 109` workers. Web Push is not in that
default; enabling it adds one more shared worker.

Each instance limit can independently be disabled by setting it to `0`.
Setting `maxConnectionsPerIp` to `0` removes the per-IP socket connection limit.

The rate limiter operates per WebSocket connection and blocks clients that exceed the configured
thresholds. Blocked clients are automatically unblocked after the `blockDurationMs` expires.

A new persistent instance that would exceed a cap fails in the message
acknowledgement, before a worker starts. `error` is one of these, with the
configured limit filled in:

- `platform instance limit reached (100); cannot start new irc instance`
- `per-session platform instance limit reached (10)`
- `per-address platform instance limit reached (20)`
- `per-address platform start rate limit reached (60 per minute)`

The acknowledgement is the short summary described in
[Message limits](client-guide.md#message-limits).

A persistent worker that has already exited keeps its slot through the
handoff, so another start cannot take it before the replacement is recorded.
If the replacement is refused during that handoff by one of the caps above
or by the start rate, or the new process fails to start, the slot is freed and the queue is
deleted. Jobs still waiting on the dead worker are answered with
`platform worker stopped and could not be restarted`. That is an
[interrupted job](client-guide.md#interrupted-jobs). The send may already
have gone out. The request that tried to start the worker gets the cap,
start-rate or process start error. A refusal by the first checks, before the
handoff begins, does not answer those jobs this way.

`maxConnectionsPerIp` counts open sockets from one address. At that cap the
server emits a socket `error` event with `type: "Error"` and the `summary`
`too many concurrent connections from this address`, then disconnects the
socket.

### Credential Sharing and Anonymous Reconnects

For persistent platforms (for example IRC), Sockethub can reuse an
already-running platform instance across sockets — but never because two
clients named the same `actor.id`.

A persistent instance is selected by the platform, the actor, and a
server-derived scope:

- Credentials carrying a non-empty `password` or `token` scope the instance by
  a fingerprint of the submitted credential object. The secret may sit on the
  object itself or on a nested `imap` or `smtp` object, which is how email
  credentials are shaped. Two sockets reach the same instance only when they
  submitted identical credentials and the platform shares connections.
- Anything else is scoped to the session, so anonymous connections stay private
  to the socket that opened them.

The fingerprint is derived from the credentials exactly as submitted, without
filling in defaults first. A client sending `secure: true` and one leaving it
off therefore get separate connections even though the resulting connection is
the same.

Email sets `shareConnections` to false. Its scope is a hash of that fingerprint
plus the session id, so identical passwords still do not share a worker.
After a session submits different credentials for the same actor, its next
action replaces that session's previous worker, which shuts down once no other
session is attached. The shutdown error is:

<!-- markdownlint-disable MD013 -->

`credentials replaced; pending operation interrupted; message submission may already have succeeded; do not automatically retry sends`

<!-- markdownlint-enable MD013 -->

Do not automatically retry a send that was in flight. Email also sets
`retryStalledJobs` to false, which sets BullMQ `maxStalledCount` to 0, so a job
whose worker disappears is not run again. Other platforms allow a stalled job
to be recovered up to three times.

Because the scope is part of the lookup, a client that guesses an `actor.id`
cannot reach — or detect — someone else's connection. It gets its own
connection attempt and whatever answer the remote service gives it.

A successful IRC nick change re-keys that instance under the new actor id
(`newnick@server`). The scope fingerprint stays the credential object
originally submitted; it is not recomputed from the new nick. A reconnect
finds the live connection only when it sends the new actor id together with
that original object. The client library does this on reconnect. See
[Nick changes](../packages/platform-irc/README.md#nick-changes).

Sockethub still allows a narrow reconnect case for anonymous sessions, so a
page refresh does not drop the connection:

- The prior session must be stale (disconnected socket, still waiting for janitor cleanup).
- The reconnecting client IP must match the stale session IP.

Client IP is weak identity, so this applies only to anonymous sessions, and
only for as long as the original worker is alive.

Configure how reconnect IP is read:

```json
{
  "credentialCheck": {
    "reconnectIpSource": "socket",
    "proxyHeader": "x-forwarded-for"
  }
}
```

- `reconnectIpSource`: `socket` (default) uses the socket peer address, resolved
  through `sockethub.trustProxy` when enabled, matching HTTP instance quota
  accounting.
- `reconnectIpSource: "proxy"` uses the header named by `proxyHeader`.
- `proxyHeader`: defaults to `x-forwarded-for`. That header is a chain and is
  read with the same hop count as `sockethub.trustProxy` (one hop when trust
  proxy is left unset). The address the nearest proxy added is the client;
  an address the client wrote ahead of it is ignored. Any other header is a
  single value, and its first address is used.

Use `proxy` only when Sockethub is behind a trusted reverse proxy that sets and
sanitizes forwarding headers.

### Trusting a reverse proxy for HTTP requests

`sockethub.trustProxy` is Express's [`trust proxy`][trust-proxy] setting, which
decides whether `x-forwarded-for` is believed when determining a client's IP
for HTTP rate limiting:

```json
{
  "sockethub": {
    "trustProxy": 1
  }
}
```

- `false` (default) trusts no proxy: `req.ip` is the connecting peer.
- a number trusts that many hops closest to Sockethub.
- a string takes an address, subnet, or preset such as `loopback`.
- `SOCKETHUB_TRUST_PROXY` sets it from the environment.

Setting `credentialCheck.reconnectIpSource` to `proxy` already declares that a
trusted proxy sets the forwarded header, so a `trustProxy` left at `false`
follows it and trusts one hop. Without this, every proxied request appears to
come from the proxy's own address and shares a single HTTP rate-limit bucket,
and `express-rate-limit` logs `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR`.

That inference applies only when `credentialCheck.proxyHeader` is
`x-forwarded-for`, the sole header Express consults. A deployment naming a
custom `proxyHeader` has vouched for that header alone — its proxy may leave
`x-forwarded-for` client-settable — so `trustProxy` stays `false` and must be
set explicitly.

Enable it only behind a proxy that records the connecting client. A hop count
trusts that many proxies closest to Sockethub and ignores addresses further
left, which is what an appending proxy produces. Trusting every hop (`true`)
lets a client put its own address in the header and spoof it.

[trust-proxy]: https://expressjs.com/en/guide/behind-proxies.html

### HTTP Actions

HTTP actions provide a one-shot HTTP interface for sending ActivityStreams
messages without opening a WebSocket connection.

This does **not** introduce a second platform execution path. After the HTTP
request is parsed, each message goes through the same core routing pipeline:

1. ActivityStreams validation middleware
2. credential storage middleware (when sending credentials)
3. Redis-backed job queue
4. platform child process execution
5. queue completion callback back to the caller

The only differences from WebSocket transport are:

- input/output transport (`POST` + streaming `NDJSON`)
- optional idempotent replay (`requestId` + `GET`)
- no long-lived socket session

Stateless platform session behavior is unchanged. Session lifecycle tracking is
only used for persistent platforms that need it.

```json
{
  "httpActions": {
    "enabled": true,
    "path": "/sockethub-http",
    "requireRequestId": true,
    "maxMessagesPerRequest": 20,
    "maxPayloadBytes": 262144,
    "idempotencyTtlMs": 300000,
    "idempotencyMaxBytes": 1048576,
    "requestTimeoutMs": 30000,
    "idleTimeoutMs": 15000
  }
}
```

Configuration behavior:

- `enabled`: turns HTTP actions on/off.
- `path`: route path for `POST` and `GET`.
- `requireRequestId`: if `true`, caller must provide a request id.
- `maxMessagesPerRequest`: maximum message count in one HTTP request.
- `maxPayloadBytes`: JSON body size limit enforced by Express body parser.
- `idempotencyTtlMs`: how long replay data is kept in Redis.
- `idempotencyMaxBytes`: largest response, in bytes, kept for replay (default
  1 MiB; `0` disables the cap). A larger response is still streamed in full, but
  is not cached: replaying its `requestId` returns `410`.
- `requestTimeoutMs`: maximum total request time.
- `idleTimeoutMs`: maximum time between streamed result lines.
- HTTP actions reuse the top-level `rateLimiter` settings (keyed by client IP).
  The limiter is backed by Redis, so a client's request budget is shared across
  all Sockethub instances behind a load balancer rather than counted per process.

### CORS

The HTTP actions endpoint is browser-facing and honors the same
`sockethub:cors:origin` setting that governs socket.io connections. A browser
app hosted on a different domain than Sockethub can call the endpoint only if
its origin is allowed:

- `"*"` (default) — any origin may call the endpoint.
- A single origin or comma-separated list — only those origins are allowed;
  the matching origin is echoed in `Access-Control-Allow-Origin` (with
  `Vary: Origin`), and the server rejects requests from other origins with 403.

The allow-list is enforced on every socket.io transport request, including
WebSocket upgrades that reuse an existing session, and on HTTP actions requests
before body parsing or dispatch. Requests
without an `Origin` header remain allowed for non-browser clients. HTTP actions
POST requests must use `Content-Type: application/json`; other media types return
415.

Configured origins are normalized to the serialization browsers send in the
`Origin` header (lowercase scheme/host, no trailing slash, default ports
stripped), so `https://App.example.com/` matches requests from
`https://app.example.com`. Entries that are not valid origins (missing scheme,
containing only a path, etc.) are dropped with a logged warning. If a
restrictive config yields no valid origins, all cross-origin requests are
blocked (it does not fall back to `"*"`).

Preflight `OPTIONS` requests are answered automatically, and the allowed request
headers include `Content-Type`, `X-Request-Id`, and `X-Sockethub-Request-Id`.
For a cross-origin deployment, set `sockethub:cors:origin` to your web app's
origin so both the socket.io and HTTP actions transports accept it.

Request id sources, in priority order:

1. `X-Request-Id` header
2. `X-Sockethub-Request-Id` header
3. `requestId` field in JSON body

> **Treat request ids as secrets.** A completed request's results can be
> replayed by anyone who presents its `requestId` (via `GET` or a repeat
> `POST`) for up to `idempotencyTtlMs` — there is no per-caller
> authentication on replay. Use unguessable ids (e.g. UUIDs); never sequential
> or otherwise predictable values, or one caller could read another's cached
> results. The `12345` id used in the examples below is illustrative only.
> Sockethub's own logs record only a short prefix of each id, but a reverse
> proxy or ingress in front of it will log full request URLs, so prefer the
> header form over path or query replay in production and treat access logs
> as sensitive.

Conflict behavior:

- same `requestId` + request still running: `409`
- same `requestId` + request complete: cached results are replayed
- same `requestId` + results were over `idempotencyMaxBytes`: `410`. The
  actions already ran; resending them with a new `requestId` repeats them, so
  resend only actions that are safe to repeat

Example request:

Messages use the same canonical `@context` ActivityStreams format as the
WebSocket transport:

```bash
curl -N \
  -H 'Content-Type: application/json' \
  -H 'X-Request-Id: 12345' \
  -d @- \
  http://localhost:10550/sockethub-http <<'JSON'
[
  {
    "@context": [
      "https://www.w3.org/ns/activitystreams",
      "https://sockethub.org/ns/context/v1.jsonld",
      "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld"
    ],
    "type": "credentials",
    "actor": { "id": "me@jabber.net", "type": "person" },
    "object": {
      "type": "credentials",
      "userAddress": "me@jabber.net",
      "password": "secret"
    }
  },
  {
    "@context": [
      "https://www.w3.org/ns/activitystreams",
      "https://sockethub.org/ns/context/v1.jsonld",
      "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld"
    ],
    "type": "connect",
    "actor": { "id": "me@jabber.net", "type": "person" }
  },
  {
    "@context": [
      "https://www.w3.org/ns/activitystreams",
      "https://sockethub.org/ns/context/v1.jsonld",
      "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld"
    ],
    "type": "join",
    "actor": { "id": "me@jabber.net", "type": "person" },
    "target": { "type": "room", "id": "room@muc.example.com" }
  },
  {
    "@context": [
      "https://www.w3.org/ns/activitystreams",
      "https://sockethub.org/ns/context/v1.jsonld",
      "https://sockethub.org/ns/context/platform/xmpp/v1.jsonld"
    ],
    "type": "send",
    "actor": { "id": "me@jabber.net", "type": "person" },
    "target": { "type": "room", "id": "room@muc.example.com" },
    "object": { "type": "message", "content": "hello" }
  }
]
JSON
```

Response format: NDJSON (newline-delimited JSON). The endpoint streams one
complete JSON object per line. If you send an array of actions, you receive one
line per action result. Successful credential submissions return a minimal
`credentials-ack` containing the submitted actor ID for correlation. A rejected
credentials message uses the same shape and adds `error`. The credential object
is never included in the response or cached idempotency results.

Example streamed response (`@context` arrays abbreviated):

```ndjson
{"@context":["https://www.w3.org/ns/activitystreams","https://sockethub.org/ns/context/v1.jsonld","https://sockethub.org/ns/context/platform/sockethub:internal/v1.jsonld"],"type":"credentials-ack","actor":{"id":"me@jabber.net","type":"person"}}
{"type":"echo","@context":["..."],"object":{"type":"message","content":"ok"}}
{"@context":["..."],"type":"credentials-ack","actor":{"id":"me","type":"person"},"error":"bad token"}
{"type":"error","@context":["..."],"actor":{"name":"sockethub-server"},"error":"request timeout"}
```

Replay results after an interrupted request:

```bash
curl -N http://localhost:10550/sockethub-http/12345
```

Replay using query parameter:

```bash
curl -N "http://localhost:10550/sockethub-http?requestId=12345"
```

#### API discovery

The server publishes a public service descriptor that tells clients which API
it speaks and where to connect. It is served in two places, with the same
content:

- `GET /` with an `Accept: application/json` header, always.
- A `GET` on the HTTP actions path with no request ID (no path segment, no
  `requestId` query parameter, no `X-Request-Id` / `X-Sockethub-Request-Id`
  header), when HTTP actions are enabled.

```bash
curl -H 'Accept: application/json' https://sh.example.org/
```

```json
{
  "name": "sockethub",
  "apiVersion": 5,
  "endpoints": {
    "socketIO": "/sockethub",
    "httpActions": "/sockethub-http"
  },
  "platforms": [
    { "id": "metadata", "apiVersion": 1 },
    { "id": "caldav", "apiVersion": 1 }
  ]
}
```

- `endpoints` are paths, not URLs. A client resolves them against the origin
  it fetched the descriptor from, so it always connects to the server that
  answered; the `public` settings play no part in it.
  `endpoints.socketIO` is `sockethub.path`, to be passed as the `path` option
  of `io()` (appended to the URL it would select a namespace instead).
  `SockethubClient.connect(baseUrl)` does this, so an app needs only the
  server's base URL and keeps working when the paths change.
- `endpoints.httpActions` is `httpActions.path`. It is present only when HTTP
  actions are enabled, so a client can tell "off" from "unknown" without
  probing.
- `apiVersion` is the SemVer **major** of the server package; each platform's
  `apiVersion` is the major of that platform's package (server `5.2.1` reports
  `5`, a platform at `1.0.1-alpha.19` reports `1`). The Socket.IO `schemas`
  bootstrap reports the same numbers.
- The descriptor's shape is published as a JSON Schema,
  `@sockethub/schemas/schemas/json/service-descriptor.json`, with a ready-made
  validator: `import { validateServiceDescriptor } from
  "@sockethub/schemas/service-descriptor"`. The schema allows additional
  members, so a client validating today keeps working when a later server adds
  fields.
- `webpush` appears when the Web Push platform is loaded and has a key pair:
  `{ "publicKey": "...", "scheduling": true }`. `publicKey` is what a web app
  passes to the browser as `applicationServerKey` when it subscribes.
  A subscription only works with the key it was created against, so an app
  that sees this value change must subscribe again. `scheduling` says whether
  the server accepts `schedule` (see
  [Scheduled Delivery](#scheduled-delivery)).
- Exact package versions are deliberately not published on either transport,
  to avoid making deployments easy to fingerprint. They remain available in
  the server logs and via `sockethub --version`.
- Both responses are `200 application/json` with `Cache-Control: no-store`
  and honour the `sockethub.cors.origin` policy, so a browser app on an
  allowed origin can run discovery. The HTTP actions variant is served at
  whatever `httpActions.path` is configured and is not registered when HTTP
  actions are disabled; the root variant is always available.
- A request that carries an invalid request ID still returns `400`, and a valid
  one still replays as NDJSON; neither returns the descriptor.

### Scheduled Delivery

The Web Push platform can hold messages and send each one at a later time,
with no client connected. It is off until a secret is set, in the platform's
`packageConfig` entry next to its key pair:

```json
{
  "packageConfig": {
    "@sockethub/platform-webpush": {
      "scheduledDelivery": {
        "secret": "a random string of at least 32 characters",
        "maxMessagesPerSubscription": 60,
        "maxSubscriptions": 10000,
        "maxDaysAhead": 60,
        "maxSchedulesPerMinute": 30
      }
    }
  }
}
```

The secret is for the server's own use: it encrypts the stored schedules.
Apps never send or see it, and there is nothing to hand to app developers. An
app learns whether it can use `schedule` from `webpush.scheduling` in the
[service descriptor](#api-discovery). The secret must stay the same across
restarts and on every server that shares the Redis, so it cannot be one of
the secrets Sockethub generates for itself at each start. It can also be set
as `SOCKETHUB_SCHEDULED_DELIVERY_SECRET`.

This is the one feature whose data has to outlive the server process, which
changes what the deployment needs:

- Redis must persist its data (turn on AOF). See
  [Redis Configuration](#redis-configuration).
- The secret and the Web Push key pair need to be backed up.

The limits, what is stored, and what happens when a secret is lost or
differs between servers, are covered in the
[Web Push README](../packages/platform-webpush/README.md#operating-scheduled-delivery).

### Redis Configuration

```json
{
  "redis": {
    "url": "redis://localhost:6379"
  }
}
```

For authentication:

```json
{
  "redis": {
    "url": "redis://username:password@hostname:port/database"
  }
}
```

Each server run gets a random id, and its job queues in Redis are named after
it. A clean shutdown removes them. A crash cannot, so every running server
keeps a `sockethub:<id>:alive` key with a 60 second TTL and lists its id in
`sockethub:servers`. At startup and every 15 minutes, each server deletes the
queues of any listed server whose alive key is gone and whose queues have had
no activity for an hour. The idle hour spares a server that stalled past the
alive TTL. Servers from releases without alive keys are never listed, so they
are never swept. Several servers can share one Redis this way.

Nothing above needs Redis to keep its data across a Redis restart: a server
cannot read what an earlier run stored. [Scheduled Delivery](#scheduled-delivery)
is the exception. Its records live under `sockethub:{scheduled}:`, carry no
server id, are left alone by the cleanup described above, and are lost if
Redis restarts without persistence. Turn on AOF when scheduled delivery is
enabled.

### Health checks

`GET /health` is registered on every server. It is unauthenticated and checks
only that the shared Redis connection answers `PING` within 2 seconds. It does
not report platform processes, queue depth, or version.

- Redis answers: `200` and `{"status":"ok","redis":"ok"}`.
- Redis errors or the ping times out: `503` and
  `{"status":"error","redis":"error"}`.

The response sets `Cache-Control: no-store`. The body has no hostnames,
credentials, or package versions.

The Docker images probe `http://127.0.0.1:$PORT/health`. The probe reads
`PORT` (default `10550`). When `PORT` is set it is also `sockethub.port`, so
overriding it moves the listen port and the probe together. A port set only
in the config file is not what the image probes. The interval is 30 seconds,
the timeout is 5 seconds, the start period is 15 seconds, and three
consecutive failures mark the container unhealthy.

### Examples

Enable/disable the interactive example pages, served under `/examples`:

```json
{
  "examples": false  // Set to false for production
}
```

When enabled, the server info page at the root URL links to them.

### Server Info Page

The root URL (`/`) always serves a small HTML page telling visitors that this
is a Sockethub server, with its technical details: the Socket.IO path, the
HTTP actions path when enabled, a link to the client guide, a link to the
examples when enabled, the API version, and the enabled platforms with their
API versions (`dummy` first, then alphabetical). Like the descriptor it shows
paths rather than full URLs: the visitor's address bar already holds the
server's address, so the page does not depend on the `public` settings. It is
the human-readable counterpart of [API discovery](#api-discovery).

Operators can add details about their deployment through the `about` block.
Every field is optional and empty values are left off the page:

```json
{
  "about": {
    "name": "Example Sockethub",
    "description": "Members-only gateway for example.com users",
    "contact": "ops@example.com",
    "links": [
      { "label": "Privacy", "url": "https://example.com/privacy" }
    ],
    "showVersion": false,
    "showUptime": true
  }
}
```

- `contact` is rendered as a `mailto:` link for email addresses and as a link
  for URLs; anything else is shown as text.
- `links` entries must use `http://` or `https://` URLs.
- `showVersion` adds the exact server version. It is off by default because
  publishing release numbers makes deployments easier to fingerprint; only the
  SemVer major API version is shown otherwise.
- `showUptime` adds the process uptime. It is off by default because it reveals
  when the server last restarted; it is independent of `showVersion`.

A request to `/` with `Accept: application/json` returns the same service
descriptor as [API discovery](#api-discovery), so clients can discover the
endpoints and API version from the root even when HTTP actions are disabled.
The page and the descriptor are built from the same settings, so they cannot
disagree about where to connect.

### Logging

Sockethub uses Winston for logging with separate log levels for console and file output.

**Log Levels:** `error`, `warn`, `info`, `debug`

#### Logging Configuration File

```json
{
  "logging": {
    "level": "info",           // Console log level
    "fileLevel": "debug",      // File log level
    "file": "sockethub.log"    // Path to log file (empty string disables file logging)
  }
}
```

**Defaults:**

- Console: `info` (shows info, warn, error)
- File: `debug` (logs everything including debug messages)
- File path: `sockethub.log` in current directory

#### Logging Environment Variables

Override log levels via environment:

```bash
# Console log level
export LOG_LEVEL=warn

# File log level  
export LOG_FILE_LEVEL=debug

# Example: verbose file logging, quiet console
LOG_LEVEL=error LOG_FILE_LEVEL=debug sockethub
```

#### Logging Configuration Priority

For log settings (highest to lowest):

1. Environment variables (`LOG_LEVEL`, `LOG_FILE_LEVEL`)
2. Configuration file (`logging.level`, `logging.fileLevel`, `logging.file`)
3. Defaults (`info` for console, `debug` for file)

#### Common Configurations

**Development** (verbose console, no file):

```json
{
  "logging": {
    "level": "debug",
    "file": ""
  }
}
```

**Production** (quiet console, detailed file):

```json
{
  "logging": {
    "level": "warn",
    "fileLevel": "info",
    "file": "/var/log/sockethub/app.log"
  }
}
```

**Troubleshooting** (everything everywhere):

```bash
LOG_LEVEL=debug LOG_FILE_LEVEL=debug sockethub
```

### Sentry Integration

```json
{
  "sentry": {
    "dsn": "https://your-dsn@sentry.io/project-id",
    "environment": "production",
    "release": "sockethub@5.0.0",
    "enableLogs": true,
    "logLevels": ["warn", "error"],
    "enableMetrics": true,
    "tracesSampleRate": 0.1,
    "profileSessionSampleRate": 0.01,
    "sendDefaultPii": false
  }
}
```

`release` is optional. Left unset (or empty), Sockethub reports
`sockethub@<version>` using the version of the server package that is actually
running, so a container image tags its own release without the deployment
having to restate it. Set it explicitly only when you need a different
identifier — for example a build that must match source maps uploaded under a
git SHA.

Sentry records aggregate connection and action counters, active connection
gauges, connection and action-duration distributions, unique platform use per
socket connection, and action traces. Connections are classified on disconnect
as inactive, single-platform, or multi-platform. Action metrics include bounded
`platform`, `action`, and `transport` (`socket` or `http`) dimensions. Platform
session counters contain only the platform name and count a platform at most
once per socket connection.

These are service-usage aggregates, not durable user analytics: reconnecting
creates a new connection and Sockethub does not attempt to identify one person
across connections. Actor IDs, socket/session IDs, credentials, message bodies,
servers, rooms, URLs, user agents, and client IP addresses are not attached.
Error messages can quote any of these, so errors are reported with their type,
code, and stack but without the message; the server log has it. Set
`sendDefaultPii` to `true` to send messages, breadcrumbs, and request details.
Logs are opt-in and default to `warn` and `error`. Profiling is disabled by
default; keep its sample rate low in production.

These settings apply to the server process and to every platform worker it
forks. Workers are started with a minimal environment and no config file of
their own, so the server hands them its resolved Sentry block; errors raised
inside a platform are reported to the same project, under the same sampling
and redaction settings, however the server was configured.

Verify delivery without starting the service:

```bash
sockethub --sentry-test --config /path/to/sockethub.config.json
```

`--sentry-test` sends an informational message. To verify the crash path in
particular — capture, flush, then exit — use:

```bash
sockethub --sentry-test-crash --config /path/to/sockethub.config.json
```

It reports a synthetic fatal error and exits non-zero. Neither flag binds a
port, so both are safe to run against a host already serving Sockethub.

## Environment Variables

Override configuration with environment variables:

```bash
# Server settings
export HOST=0.0.0.0
export PORT=10550

# Allowed CORS origin(s): '*', one origin, or a comma-separated list
export SOCKETHUB_CORS_ORIGIN="https://app.example.com,https://admin.example.com"

# Redis connection
export REDIS_URL=redis://localhost:6379

# Scheduled Web Push delivery (at least 32 characters). Takes the place of
# scheduledDelivery.secret in the Web Push packageConfig entry; with neither
# set, it is off.
export SOCKETHUB_SCHEDULED_DELIVERY_SECRET="..."

# Platform child liveness (milliseconds; 0 disables the check)
export SOCKETHUB_PLATFORM_HEARTBEAT_INTERVAL_MS=5000
export SOCKETHUB_PLATFORM_HEARTBEAT_TIMEOUT_MS=15000

# Logging
export LOG_LEVEL=info        # Console log level (error, warn, info, debug)
export LOG_FILE_LEVEL=debug  # File log level (error, warn, info, debug)

# Sentry (optional)
export SENTRY_DSN=https://your-dsn@sentry.io/project-id
export SENTRY_ENVIRONMENT=production
export SENTRY_RELEASE=sockethub@5.0.0   # optional; defaults to the running version
```

## Environment Examples

### Development

```json
{
  "examples": true,
  "sockethub": {
    "port": 10550,
    "host": "localhost",
    "path": "/sockethub"
  },
  "public": {
    "protocol": "http",
    "host": "localhost",
    "port": 10550,
    "path": "/"
  },
  "rateLimiter": {
    "windowMs": 1000,
    "maxRequests": 100,
    "blockDurationMs": 5000
  },
  "redis": {
    "url": "redis://127.0.0.1:6379"
  },
  "platforms": [
    "@sockethub/platform-dummy",
    "@sockethub/platform-feeds"
  ]
}
```

### Production

```json
{
  "examples": false,
  "about": {
    "name": "Example Sockethub",
    "contact": "ops@example.com",
    "links": [
      { "label": "Privacy", "url": "https://example.com/privacy" }
    ]
  },
  "logging": {
    "level": "warn",
    "fileLevel": "info",
    "file": "/var/log/sockethub/app.log"
  },
  "sockethub": {
    "port": 10550,
    "host": "0.0.0.0",
    "path": "/sockethub"
  },
  "public": {
    "protocol": "https",
    "host": "sockethub.example.com",
    "port": 443,
    "path": "/"
  },
  "rateLimiter": {
    "windowMs": 1000,
    "maxRequests": 100,
    "blockDurationMs": 5000
  },
  "redis": {
    "url": "redis://username:password@redis.example.com:6379"
  },
  "sentry": {
    "dsn": "https://your-dsn@sentry.io/project-id",
    "environment": "production",
    "enableLogs": true,
    "tracesSampleRate": 0.1
  },
  "platforms": [
    "@sockethub/platform-article",
    "@sockethub/platform-carddav",
    "@sockethub/platform-caldav",
    "@sockethub/platform-email",
    "@sockethub/platform-feeds",
    "@sockethub/platform-media",
    "@sockethub/platform-irc",
    "@sockethub/platform-metadata",
    "@sockethub/platform-messenger",
    "@sockethub/platform-instagram",
    "@sockethub/platform-whatsapp",
    "@sockethub/platform-xmpp"
  ]
}
```

## Configuration Priority

**General settings:**

1. Command-line arguments (highest priority)
2. Environment variables
3. Configuration file
4. Default values (lowest priority)

**Log level settings:**

1. Environment variables (`LOG_LEVEL`, `LOG_FILE_LEVEL`) (highest priority)
2. Configuration file (`logging.level`, `logging.fileLevel`, `logging.file`)
3. Default values (`info` for console, `debug` for file) (lowest priority)

## Validation

The configuration file is validated against the schema on startup. An unknown
key, or a value of the wrong type (e.g. a non-integer `port`, or a `logging.level`
outside `error`/`warn`/`info`/`debug`), is a **hard error** — Sockethub will
refuse to start rather than silently ignore it. Keep config files in sync with
the schema (`packages/schemas/src/schemas/sockethub-config.ts`, published as
`@sockethub/schemas/schemas/json/sockethub-config.json`). The schema is the
single source of truth for defaults — the server derives its runtime
(convict) configuration schema from it, and `sockethub --write-config`
materializes it into a config file.

## Process Management

For production deployments, use a process manager to ensure Sockethub stays running:

### PM2 (Recommended)

```bash
# Install PM2
npm install -g pm2

# Start Sockethub
pm2 start sockethub --name "sockethub" -- --config sockethub.config.json

# Save PM2 configuration
pm2 save
pm2 startup

# Monitor
pm2 monit
pm2 logs sockethub
```

### Updates

```bash
npm update sockethub
pm2 restart sockethub
```
