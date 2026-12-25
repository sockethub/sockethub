# @sockethub/platform-xmpp

A Sockethub platform module implementing XMPP (Jabber) functionality for instant messaging and presence.

## About

This platform provides XMPP client functionality, allowing web applications to connect to
XMPP servers, send messages, manage contacts, join chat rooms, and handle presence
updates through ActivityStreams messages.

## Implemented Verbs (`type`)

* **connect** - Establish a connection to the XMPP server
* **disconnect** - Close the XMPP connection
* **join** - Wait for an XMPP chat room (MUC) to confirm membership
* **leave** - Leave an XMPP chat room
* **send** - Send messages to contacts or chat rooms
* **update** - Update presence status and information, and publish the displayed
  (read) state for a chat (XEP-0490)
* **request-friend** - Send a contact/buddy request
* **remove-friend** - Remove a contact from the roster
* **make-friend** - Accept a contact request
* **query** - Query room attendance via service discovery (`disco#items`,
  server-dependent), retrieve room information via service discovery (`disco#info`),
  fetch server-side chat history (MAM), fetch the displayed state (XEP-0490),
  and query the account's own server capabilities

## Authentication

Credentials are sent to Sockethub via a `credentials` message before the
`connect` verb. The XMPP platform accepts a single `password` field.

Authentication requires an encrypted connection: direct TLS (`xmpps://`) or
a successful STARTTLS upgrade. If the server does not offer encryption, the
connection fails before credentials are sent.
This requirement also applies to automatic reconnections.

### Credentials object

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `type` | string | yes | Must be `"credentials"`. |
| `userAddress` | string | yes | Bare JID, e.g. `user@jabber.net`. |
| `resource` | string | yes | XMPP resource identifier (e.g. `"phone"`). See below. |
| `password` | string | yes | SASL password. Use this field for PLAIN-slot tokens too. |
| `server` | string | no | Overrides the host from `userAddress`. Host name or `xmpp(s)://` URI. |
| `port` | integer | no | Overrides the default port (1-65535). |

A server that supports Bind 2 (XEP-0386) may add a suffix to the resource to
keep it unique, so the bound resource can differ from the one requested.

Without a `port`, a bare host is looked up through its `_xmpps-client` and
`_xmpp-client` SRV records, and its own addresses on ports 5223 (direct TLS)
and 5222. A bare host with a `port` skips SRV lookup and connects with
`xmpp://` (STARTTLS) on that port. For direct TLS, set `server` to an
`xmpps://` URI. The platform does not use HTTP host-meta discovery or the
WebSocket transport.

An internationalized host name (such as `bücher.example`) works only as a bare
host without a `port`. With a `port`, or inside an `xmpp(s)://` URI, it is
refused; use its ASCII form (`xn--bcher-kva.example`) instead.

### Private addresses

The platform refuses to connect to loopback, private, link-local, and cloud
metadata addresses, using the same address rules as the
[outbound URL guard](../../docs/configuration.md#outbound-url-guard). To reach
an XMPP server on a private network, set `allowPrivateAddresses` in this
platform's `packageConfig` entry:

```json
{
  "packageConfig": {
    "@sockethub/platform-xmpp": {
      "allowPrivateAddresses": true
    }
  }
}
```

Do not enable it on a server that accepts untrusted clients. Any client could
then make Sockethub connect to internal services.

### Connection timeout

`packageConfig["@sockethub/platform-xmpp"].connectTimeoutMs` is how long a
connect attempt may take. The default is `10000`. The config schema accepts
any number. When the key is omitted, the platform uses that default.

```json
{
  "packageConfig": {
    "@sockethub/platform-xmpp": {
      "connectTimeoutMs": 10000
    }
  }
}
```

### Password authentication

Use a standard XMPP account password. The server negotiates the strongest
available SASL mechanism (typically SCRAM-SHA-1, falling back to PLAIN).
The examples below assume you already have an initialized Sockethub client
instance named `sc`.

```javascript
{
  type: "credentials",
  "@context": sc.contextFor("xmpp"),
  actor: { id: "user@jabber.net", type: "person" },
  object: {
    type: "credentials",
    userAddress: "user@jabber.net",
    password: "s3cret",
    resource: "phone"
  }
}
```

If your deployment expects a bearer-style token in the SASL PLAIN password
slot, pass that token string as `password`. This is only a narrow
compatibility mode. Dedicated token SASL mechanisms such as ejabberd
`X-OAUTH2`, Prosody `OAUTHBEARER` and Prosody community `X-TOKEN` are not
supported. The platform signs in with `SCRAM-SHA-1` or `PLAIN`, preferring
`SCRAM-SHA-1` when both are offered, and never with `ANONYMOUS`. It ignores a
server's SASL2 FAST offer, so the server never issues it a login token.

A failed authentication with either a traditional password or a token string
surfaces the same `SASLError: not-authorized` and is treated as a
non-recoverable connection error.

## Usage

### Connect Example

```javascript
{
  type: "connect",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "user@example.org/web",
    type: "person"
  }
}
```

Whenever the client reconnects after its initial connection — the initial one is
reported via the `connect` job callback — the platform emits a `connect` activity
with `object.status` `online`. A client uses it to re-join its rooms and backfill
what it missed while disconnected (a reconnect drops the room membership). It must
also send its presence again: until then the new session is unavailable, and the
server pushes it no live [displayed-state](#displayed-state-xep-0490) changes.

### Send Message Example

```javascript
{
  type: "send",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "user@example.org",
    type: "person"
  },
  target: {
    id: "friend@jabber.net",
    type: "person"
  },
  object: {
    type: "message",
    content: "Hello from Sockethub!"
  }
}
```

### Send Room Message Example

```javascript
{
  type: "send",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "user@example.org/web",
    type: "person"
  },
  target: {
    id: "room@conference.example.org",
    type: "room"
  },
  object: {
    type: "message",
    content: "Hello room"
  }
}
```

### Message IDs and corrections

Set `object.id` on a `send` to choose the XMPP stanza `id`. Sockethub copies
that value onto the outgoing `<message>`. Keep it if you may later correct
the message.

To correct a message
([XEP-0308](https://xmpp.org/extensions/xep-0308.html)), send a new `send`
with the replacement `object.content` and `object["xmpp:replace"].id` set to
the original message's `object.id`. Give the correction its own `object.id`.
That id is not the archive id: `object["xmpp:stanza-id"]` is a different
field, used to match a live message with a later MAM result.

```javascript
{
  type: "send",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "user@example.org",
    type: "person"
  },
  target: {
    id: "friend@jabber.net",
    type: "person"
  },
  object: {
    type: "message",
    id: "msg-2",
    content: "Hello from Sockethub, corrected.",
    "xmpp:replace": { id: "msg-1" }
  }
}
```

Sockethub sends the correction as a `<replace>` element in the
`urn:xmpp:message-correct:0` namespace. It does not rewrite the earlier
message for you. Apply the correction in the client using
`object["xmpp:replace"].id`.

### Update Presence Example

```javascript
{
  type: "update",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "user@example.org/web",
    type: "person"
  },
  object: {
    type: "presence",
    presence: "away",
    content: "Out for lunch"
  }
}
```

### Query the account roster

After connecting, request contacts without a target. Sockethub only fetches
the roster on request. This also opts the connected resource into subsequent
[roster pushes](#incoming-presence-and-roster).

```javascript
{
  type: "query",
  "@context": sc.contextFor("xmpp"),
  actor: { id: "user@example.org/web", type: "person" },
  object: { type: "roster" }
}
```

One `query` activity returns the account's bare JID in `actor.id` and the
complete list in `object.items`. For example, the response object might be

```json
{
  "type": "roster",
  "items": [
    { "id": "a@example.org", "name": "A", "subscription": "both", "groups": ["Work"] },
    { "id": "b@example.org", "subscription": "none", "ask": "subscribe", "groups": [] }
  ]
}
```

An empty roster returns `items: []`. The server may omit `name` and `ask`.
On failure the activity has a top-level `error` and no `object.items`.

### Query Room Attendance Response Example

A query with `object.type: "attendance"` sends a `disco#items` request to the room JID and
collects the `name` attribute of each returned `<item>` into `object.members`.
The server and room settings determine
which occupants the room lists. Even moderators and room owners can receive
`object.members: []` when people are in the room. To track occupants, use
[incoming presence updates](#incoming-presence-and-roster) after joining (see
[Join Chat Room Example](#join-chat-room-example)). The `room-info` query uses `disco#info`
and is unaffected by this limitation. Both queries accept a reply only from the room's
bare JID and only once per pending query ID. Unanswered queries expire after 30 seconds.

Here is an example from a room that lists its occupants.

```javascript
{
  type: "query",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "room@conference.example.org",
    type: "room"
  },
  target: {
    id: "user@example.org/web",
    type: "person"
  },
  object: {
    type: "attendance",
    members: ["alice", "bob", "carol"]
  }
}
```

### Query Room Attendance Example

```javascript
{
  type: "query",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "user@example.org/web",
    type: "person"
  },
  target: {
    id: "room@conference.example.org",
    type: "room"
  },
  object: {
    type: "attendance"
  }
}
```

### Query Room Information Example

```javascript
{
  type: "query",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "user@example.org/web",
    type: "person"
  },
  target: {
    id: "room@conference.example.org",
    type: "room"
  },
  object: {
    type: "room-info"
  }
}
```

### Query Room Information Response Example

```javascript
{
  type: "query",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "room@conference.example.org",
    type: "room",
    name: "Room Display Name"
  },
  target: {
    id: "user@example.org/web",
    type: "person"
  },
  object: {
    type: "room-info",
    features: ["http://jabber.org/protocol/muc", "muc_passwordprotected"],
    identities: [{
      category: "conference",
      type: "text",
      name: "Room Display Name"
    }]
  }
}
```

### Query Chat History (MAM)

Requests server-side chat history with
[XEP-0313 Message Archive Management](https://xmpp.org/extensions/xep-0313.html).
`target` is the room, or the peer JID for a 1:1 conversation (the query is sent to
your own archive with the peer as the `with` filter). Issue the query again with
`before` to page backwards through history.

```javascript
{
  type: "query",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "user@example.org/web",
    type: "person"
  },
  target: {
    id: "room@conference.example.org",
    type: "room"
  },
  object: {
    type: "mam",
    max: 50,
    before: true
  }
}
```

Each archived message is delivered as a `send` activity — the same shape as a live
message, with `published` set from the archive timestamp, `object["xmpp:stanza-id"]`
carrying the [XEP-0359](https://xmpp.org/extensions/xep-0359.html) id (the answering
archive's `<result id>`, or a `<stanza-id>` from that archive), and
`object["xmpp:mam"]` marking it as an archived result (see below). `target` is the
room for a room query, or the peer's bare JID for a 1:1 query. Archived entries
without a `<body>` (chat states, receipts, …) are skipped.

A live message's `object["xmpp:stanza-id"]` is selected the same way — the
`<stanza-id>` whose `by` is the room (group chat) or the account's own bare JID (1:1) —
so a live message and its later archived copy carry the same id and can be
deduplicated.

```javascript
{
  type: "send",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "room@conference.example.org/alice",
    type: "person",
    name: "alice"
  },
  target: {
    id: "room@conference.example.org",
    type: "room"
  },
  published: "2023-01-02T03:04:05.000Z",
  object: {
    type: "message",
    content: "hello world",
    id: "msg-1",
    "xmpp:stanza-id": "sid-1",
    "xmpp:mam": {}
  }
}
```

An archived result carries `object["xmpp:mam"]`; its presence is what distinguishes an
archived message from live traffic. Sockethub delivers a platform's emissions to every
session on the instance, and `published` is also set on delayed live messages, so a
client must rely on this marker. When the query supplied `object.queryId`, it is echoed
as `xmpp:mam.queryId`, letting a session ignore results for a query it did not issue.
The same `queryId` is echoed on the completion and the error.

When the query finishes, a `query` activity with `object.type` `mam` reports the
paging state from the XEP-0059 response set. `complete: false` means more pages are
available; request the next page with `object.before` set to the previous page's
`first` id.

```javascript
{
  type: "query",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "room@conference.example.org",
    type: "room"
  },
  target: {
    id: "user@example.org/web",
    type: "person"
  },
  object: {
    type: "mam",
    complete: true,
    stable: true,
    count: 120,
    first: "sid-1",
    last: "sid-50"
  }
}
```

Query object fields: `max` (page size), `start` and `end` (ISO 8601 bounds),
`before` (an RSM id, or `true` for the most recent page), `after` (an RSM id),
`with` (the peer bare JID for 1:1 history, derived from `target` when omitted, or an
occupant/publisher filter — `<room>/<nick>` — on a room query, or a localpart-less
component/gateway JID), and `queryId` (an optional client correlation token, echoed on
every result and the completion). A query with neither `target` nor `with` returns the
whole account archive; each result then derives its conversation from the archived
message (a `groupchat` message belongs to its room, a 1:1 message to the peer). The
`<fin>` completion always carries `stable` (XEP-0313 §4.3.2): `true` unless the server
sent `<fin stable='false'/>`, which marks the results as not safe to cache long-term
(error and timeout completions have no `stable`). A server error — for example when it
does not support MAM — is delivered as the same completion activity with an `error`
field. A query the server never answers is closed after 30 seconds *of inactivity* with
an error completion; the timeout restarts on every matching result, so a slow page that
keeps streaming is not cut off mid-way.

### Displayed State (XEP-0490)

The displayed (read) state is synchronized across the clients of one account
through the private PEP node `urn:xmpp:mds:displayed:0`. Each item id is a chat
JID — a bare contact JID, a room JID, or (for a private message in a group chat)
the participant's full JID — and the payload is the XEP-0359 `<stanza-id/>` of the
last displayed message in that chat.

The platform advertises the node's `+notify` feature in its XEP-0115 entity
capabilities (and answers the resulting `disco#info`), so the server pushes live
notifications for the node (XEP-0490 §4.3).

Catch up on login with a `query` and `object.type` `displayed` (after sending
initial presence). The platform fetches every item and returns them in one
completion:

```javascript
{
  type: "query",
  "@context": sc.contextFor("xmpp"),
  actor: { id: "user@example.org", type: "person" },
  target: { id: "user@example.org", type: "person" },
  object: {
    type: "displayed",
    entries: [
      { chat: "friend@example.org", stanzaId: "sid-1", by: "user@example.org" },
      { chat: "room@conference.example.org", stanzaId: "sid-2", by: "room@conference.example.org" }
    ]
  }
}
```

A change made by another client of the same account arrives as an `update` with
`object.type` `displayed`. It is accepted only from the account's own bare JID
(XEP-0490 §7); `actor.id` is the account's own bare JID, `target.id` the chat JID
(typed `room` or `person`), and `object.stanzaId` the displayed message's
stanza-id.

```javascript
{
  type: "update",
  "@context": sc.contextFor("xmpp"),
  actor: { id: "user@example.org", type: "person" },
  target: { id: "friend@example.org", type: "person" },
  object: { type: "displayed", stanzaId: "sid-3", by: "user@example.org" }
}
```

To publish, send an `update` with `object.type` `displayed`, `object.stanzaId`
(the stanza-id of the last displayed message) and `object.publishOptions` set to
`true`. The platform requires `publishOptions` and refuses to publish without it:
XEP-0490 §7 makes a whitelist `publish-options` mandatory, so only publish after
confirming support with `server-info` below. The item id is the chat's bare JID
(`target.id`) for an ordinary chat or a room; for a private message in a group
chat, send `target.type: "person"` with the occupant's full JID
(`room@service/nick`), plus `object.room` set to the room's bare JID, and the
item id is that full JID (XEP-0490 §4.1). Naming the room keeps the full occupant
JID even when the room is not (or not yet) recognised locally — for example a
caught-up marker published after a reconnect, before the client rejoins. Without
`object.room` the rooms already joined in the session are used. `by` is the room
JID for a room and the account's own bare JID otherwise. Server-assist is not
used (an MDS-only client has no non-empty message to carry it, XEP-0490 §4.5.3).

```javascript
{
  type: "update",
  "@context": sc.contextFor("xmpp"),
  actor: { id: "user@example.org", type: "person" },
  target: { id: "room@conference.example.org/alice", type: "person" },
  object: {
    type: "displayed",
    stanzaId: "sid-5",
    room: "room@conference.example.org",
    publishOptions: true
  }
}
```

```javascript
{
  type: "update",
  "@context": sc.contextFor("xmpp"),
  actor: { id: "user@example.org", type: "person" },
  target: { id: "room@conference.example.org", type: "room" },
  object: { type: "displayed", stanzaId: "sid-4", publishOptions: true }
}
```

Discover whether the server supports the required publish-options with a `query`
and `object.type` `server-info`, which issues a disco#info on the account's own
bare JID and returns normalized capabilities:

```javascript
{
  type: "query",
  "@context": sc.contextFor("xmpp"),
  actor: { id: "user@example.org", type: "person" },
  target: { id: "user@example.org", type: "person" },
  object: { type: "server-info", "xmpp:displayed": { publishOptions: true } }
}
```

### Disconnect Example

```javascript
{
  type: "disconnect",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "user@example.org/web",
    type: "person"
  }
}
```

### Join Chat Room Example

```javascript
{
  type: "join",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "user@example.org",
    type: "person",
    name: "alice"
  },
  target: {
    id: "room@conference.example.org",
    type: "room"
  }
}
```

Sockethub sends join presence to `<room>/<nick>`, using the bare JID from
`target.id` and the nickname from `actor.name`. If you omit the nickname,
Sockethub uses the room's bare JID as the nickname.

Under XEP-0045 §7.2, the room sends a presence stanza for each current occupant,
followed by your own presence (self-presence) with status code `110`.
The `join` job succeeds when available presence (no `type` attribute) from
`<room>/<nick>` includes `<status code="110"/>` in the MUC user extension
(`http://jabber.org/protocol/muc#user`). Sockethub matches the bare room JID
case-insensitively, so confirmation works even if the room changes the
address casing or assigns you a different nickname.

Ordinary clients should build the occupant list from
[incoming presence updates](#incoming-presence-and-roster). Track each occupant by
`actor.id` and remove them when `object.presence` is `offline`. On reload, resend
join presence to each previously joined room to receive the occupant list again.
No attendance query is needed. Occupant updates already have `actor.type`
`room` while the join is pending, so wait for the job to succeed before
treating yourself as a member.

Check the acknowledgement's `error` field for join failures:

* `Error: <condition>` means the room refused the join (for example,
  `Error: conflict`). If the error presence has no condition, the error is
  `Error: Room join failed`. Sockethub consumes that presence without sending
  a separate activity.
* `Error: Join timed out for <room JID>` means the room did not confirm
  within 10 seconds. The bare JID retains the spelling from the request.
* `Error: Join already pending` means a previous join for the same room is
  still waiting, even if the two addresses differ in case.
* `Error: Disconnected` means an explicit disconnect or platform cleanup
  ended the pending join. A dropped connection alone does not cancel the timer.

Pass `object: { type: "join", history: false }` to skip the room's discussion
history (XEP-0045 §7.2.14, sent as `<history maxchars="0"/>`) — useful when the
client backfills history from MAM and its own cache.

### Leave Chat Room Example

```javascript
{
  type: "leave",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "user@example.org",
    type: "person",
    name: "alice"
  },
  target: {
    id: "room@conference.example.org",
    type: "room"
  }
}
```

Sockethub sends unavailable presence to `<room>/<nick>`, using the bare JID
from `target.id` and the nickname from `actor.name`. If you omit the
nickname, it uses the room's bare JID, the same fallback as join. A resource
on `target.id` is ignored.

The job succeeds when that presence has been sent. It does not wait for the
room to confirm. On success the room is no longer treated as joined, so later
presence from that room is typed as a `person` unless a join for the same
room is still pending. `leave` does not cancel a join that is waiting for
confirmation: if the room later confirms, that join succeeds and the room is
recorded again.

If the client is not connected, the acknowledgement error is `not connected`.

### Contact requests

`request-friend` sends a presence subscription request (`subscribe`) to
`target.id`. `make-friend` accepts a request (`subscribed`). `remove-friend`
sends `unsubscribe`. These jobs succeed when the stanza has been sent. They
do not wait for the contact or the server to confirm. If the client is not
connected, the acknowledgement error is `not connected`.

```javascript
{
  type: "request-friend",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "user@example.org",
    type: "person"
  },
  target: {
    id: "friend@jabber.net",
    type: "person"
  }
}
```

Use the same `actor` and `target` with `type` `make-friend` to accept a
request, or `remove-friend` to unsubscribe.

An incoming `subscribe` presence is delivered as `request-friend`.
`actor.id` is the sender's bare JID and `target.id` is this account's bare
JID. `subscribed`, `unsubscribe`, and `unsubscribed` presence stanzas produce
no client event; the roster push carries the new subscription state (see
[Incoming presence and roster](#incoming-presence-and-roster)).

## Incoming chat

Sockethub handles message errors, results for active MAM queries and
displayed-state events from your account separately. For other live messages,
a non-empty `<body>` produces a `send` activity. A missing or empty body
produces no activity, so standalone chat states and receipts are skipped.
The debug log lists the child element names as
`ignoring bodyless message (payloads: <names>)`, or `none` if there are no
child elements.

When the stanza has an `id` attribute, it is copied to `object.id`. A
`<replace>` child with an `id` is copied to `object["xmpp:replace"].id`
([XEP-0308](https://xmpp.org/extensions/xep-0308.html)). That id names the
earlier message being corrected. It is not `object["xmpp:stanza-id"]`.
Archived MAM results copy the same two fields from the archived message.

### Message Carbons (XEP-0280)

Message Carbons are opt-in and are not enabled automatically on connect. Send
an `update` job with `object.type` set to `"carbons"` and `object.enabled` set
to `true` (or `false` to disable):

```javascript
{
  type: "update",
  "@context": sc.contextFor("xmpp"),
  actor: {
    id: "user@example.org",
    type: "person"
  },
  object: {
    type: "carbons",
    enabled: true
  }
}
```

The platform sends `<iq type="set"><enable xmlns="urn:xmpp:carbons:2"/></iq>`
(or `<disable/>`), correlates the reply by IQ id, and completes or fails the
job from the server's result or error. When carbons are enabled, the platform
remembers the setting and sends `<enable/>` again after an automatic reconnect.

Incoming carbons (`<received>` and `<sent>` in `urn:xmpp:carbons:2` wrapping a
`<forwarded xmlns="urn:xmpp:forward:0"><message/></forwarded>`) are accepted
only when the outer stanza's `from` is this account's own bare JID or absent.
Carbons from any other sender are dropped and logged at debug level.

* `<received>` carbons are emitted as the same `send` activity as a live
  message, with `object["xmpp:carbon"]` set to `"received"`.
* `<sent>` carbons are emitted as a `send` activity with the account as `actor`
  and the peer as `target`, with `object["xmpp:carbon"]` set to `"sent"`.
* `object["xmpp:stanza-id"]` and `object["xmpp:replace"]` are read from the
  inner message the same way as live messages so carbons can be deduplicated
  against MAM archive entries.
* A carbon whose inner message has no `<body>` is routed to the bodyless
  message handler rather than emitting a `send` activity.

## Incoming presence and roster

Live presence arrives as an `update` with `object.type` `presence`. `actor.id`
is the sender's full JID. `actor.type` is `room` if the bare JID matches a
pending or joined room (case-insensitively) and `person` otherwise.
When the stanza has no `to`, `actor.name` is the resource
part. `object.presence` is the `<show>` value, `offline` for an `unavailable`
stanza, and `online` otherwise. A `<status>` element is copied to
`object.content`. The responses schema accepts only `away`, `chat`, `dnd`,
`xa`, `offline`, `online`, and `notauthorized`; a stanza with any other
`<show>` value is dropped and the server logs
`dropping malformed outbound message`.

Roster data (`jabber:iq:roster`) is trusted only from the server (a stanza
with no `from`) or from this account's own bare JID, per
[RFC 6121 section 2.1.6](https://www.rfc-editor.org/rfc/rfc6121#section-2.1.6).
Any other sender, including this account's full JID, is ignored and produces
no client event. In roster pushes, items with subscription `none`, `to`, or `from`
without a pending request are delivered as `request-friend`, with the contact
JID and roster name in `actor`. Items with a mutual (`both`) subscription are
delivered as a presence `update` with `object.presence` `online`; items where
this account's own subscription request is still pending (`from` with
`ask="subscribe"`) are delivered as a presence `update` with
`object.presence` `notauthorized`. Every roster push
activity carries this account's bare JID in `target.id`.

## Features

* **Instant messaging**: Send and receive one-on-one messages
* **Multi-user chat**: Join and participate in chat rooms (MUCs)
* **Chat history**: Fetch server-side message archives (XEP-0313 MAM)
* **Read state**: Synchronize the displayed state across a user's clients (XEP-0490)
* **Contact management**: Add, remove, and manage contact lists
* **Presence**: Handle online/offline status and presence updates
* **Authentication**: Support for various XMPP authentication methods

## Use Cases

* **Web-based chat**: Build XMPP chat clients in web browsers
* **Integration platforms**: Connect web services to XMPP networks
* **Notification systems**: Send alerts through XMPP messages
* **Federated communication**: Connect to the decentralized XMPP network

## API

API reference docs are generated from the source JSDoc and are not committed to this repository.
Run `bun run doc` in this package to generate them locally.
