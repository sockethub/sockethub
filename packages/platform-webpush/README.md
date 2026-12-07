# `@sockethub/platform-webpush`

Web Push notifications for web apps that have no backend of their own. On iOS
a web app cannot schedule a notification on the device: the only way to notify
a user whose app is closed is for a server to send a Web Push message at the
right time. This platform is that server.

* `send` delivers one message now.
* `schedule` hands over a list of messages to deliver later. Sockethub sends
  each one when it is due, with no client connected and across restarts.

The app encrypts every message itself, for its own subscription. Sockethub
signs the request and passes the ciphertext on. It never sees the content or
the subscription's keys, and needs no user accounts.

## How it works

1. The app reads this server's public key from the
   [service descriptor](../../docs/configuration.md#api-discovery) and
   subscribes with it in the browser. The browser returns a subscription: a
   delivery URL on the browser vendor's push service, and two encryption keys.
2. The app encrypts each notification with those keys
   ([RFC 8291](https://www.rfc-editor.org/rfc/rfc8291), `aes128gcm`) and
   gives Sockethub the delivery URL and the ciphertext.
3. Sockethub signs a short-lived token with its private key
   ([RFC 8292](https://www.rfc-editor.org/rfc/rfc8292)) and posts the
   ciphertext to the delivery URL
   ([RFC 8030](https://www.rfc-editor.org/rfc/rfc8030)).
4. The push service (Apple, Google, Mozilla or Microsoft) delivers it to the
   device, where the app's service worker decrypts and shows it.

A subscription only accepts requests signed by the key it was created with.
The app should store the public key it subscribed with, and subscribe again
when the descriptor shows a different one.

## Who needs what

**An app needs nothing from the server's config.** It reads the public key
from the service descriptor and uses the platform by sending `send` and
`schedule`. There is no token, password or key for the operator to hand to
app developers.

**The operator sets two things, once**, both in the server's config file:

* `vapid`: the key pair Sockethub signs every push request with, and
  `subject`, a contact URI where push services can reach the operator. Only
  the public key leaves the server for apps, in the service descriptor.
* `scheduledDelivery.secret`: a random string for Sockethub's own use. It
  encrypts the schedules Sockethub keeps in Redis. No app sends it or sees
  it, and it is not entered anywhere else. It only has to exist, which turns
  `schedule` on, and stay the same, so that schedules stored before a restart
  can still be read.

[Setup](#setup) has a command that generates both.

The descriptor tells an app what the server offers:

```json
"webpush": { "publicKey": "BAEu0HrAjf...", "scheduling": true }
```

`scheduling` is `true` when the secret is set. When it is `false`, `send`
still works and `schedule` is refused.

## Setup

The Sockethub CLI bundles this platform but does not load it by default,
because it cannot work without a key pair. One command sets it up, in a new
config file or an existing one:

```bash
sockethub --write-config-webpush-enabled --webpush-subject mailto:ops@example.org
```

`--webpush-subject` is your contact URI, explained under `subject` below. The
command adds the platform to `platforms`, creates a key pair, and turns on
scheduled delivery with a new secret. It never replaces a key pair or secret
that is already in the file. To do the same by hand, add the platform to
`platforms` and configure the keys:

```json
{
  "platforms": ["@sockethub/platform-webpush"],
  "packageConfig": {
    "@sockethub/platform-webpush": {
      "vapid": {
        "publicKey": "BAEu0HrAjf-sQk7EJ26u43u24OSDIRaCl85TVXLhhn7RJY4U19x-E4H...",
        "privateKey": "08Q3FObTS5f0elafsgHE-b1vAETPn7x9uOoW1LhfxJc",
        "subject": "mailto:ops@example.org"
      },
      "scheduledDelivery": {
        "secret": "a random string of at least 32 characters"
      }
    }
  }
}
```

When setting it up by hand, generate a key pair once. The script runs the
same under Bun: replace `node -e` with `bun -e`.

```bash
node -e '
const { privateKey } = require("node:crypto")
  .generateKeyPairSync("ec", { namedCurve: "P-256" });
const { x, y, d } = privateKey.export({ format: "jwk" });
const bytes = (value) => Buffer.from(value, "base64url");
console.log(JSON.stringify({
  publicKey: Buffer.concat([Buffer.from([4]), bytes(x), bytes(y)])
    .toString("base64url"),
  privateKey: d,
}, null, 2));'
```

`subject` is a contact URI for the operator, not a title or a topic: a
`mailto:` or `https:` address where a push service can reach whoever runs this
server. The name is the standard's. It is sent as the `sub` (subject) claim
of the token Sockethub signs
([RFC 8292, section 2.1](https://www.rfc-editor.org/rfc/rfc8292#section-2.1)).
Apple refuses requests without a valid one.

`scheduledDelivery.secret` is any random string of at least 32 characters,
for example from `openssl rand -base64 32`. Sockethub uses it only to encrypt
the schedules it stores, and apps never need it. Setting it turns on
`schedule`. Leave it out to offer `send` only. See
[Operating scheduled delivery](#operating-scheduled-delivery) before turning
it on.

## Usage

Every message names the app as `actor` and the subscription's delivery URL as
`target`. `content` is the complete encrypted message body, base64 or
base64url encoded, at most 4096 bytes before encoding.

Do not put anything that identifies the user in `actor.id`. Use the app's
URL. Sockethub also carries chat traffic, and a user address here would tie a
device to it.

### Send now

```json
{
  "type": "send",
  "@context": [
    "https://www.w3.org/ns/activitystreams",
    "https://sockethub.org/ns/context/v1.jsonld",
    "https://sockethub.org/ns/context/platform/webpush/v1.jsonld"
  ],
  "actor": { "id": "https://app.example", "type": "website" },
  "target": {
    "id": "https://web.push.apple.com/QGp7rT...",
    "type": "service"
  },
  "object": {
    "type": "push",
    "content": "1qZ6mN3...",
    "ttl": 3600,
    "urgency": "normal",
    "topic": "daily-reminder"
  }
}
```

* `ttl` (default 86400, at most 2419200): seconds the push service keeps the
  message for a device that is offline.
* `urgency`: `very-low`, `low`, `normal` or `high`.
* `topic` (up to 32 URL-safe characters): a newer message with the same topic
  replaces an older one the push service has not delivered yet.

The result replaces `object` with what the push service answered. The
delivery URL and the content are not echoed back.

```json
{
  "type": "send",
  "actor": { "id": "https://app.example", "type": "website" },
  "object": { "type": "delivery", "status": "accepted", "httpStatus": 201 }
}
```

| `status` | Push service answered | Meaning |
|---|---|---|
| `accepted` | 2xx | Taken for delivery. Not proof that it was shown |
| `gone` | 404, 410 | The subscription no longer exists. Subscribe again |
| `retry` | 429, 5xx, or no answer | Temporary. `retryAfter` holds the seconds asked for, if any |
| `rejected` | Any other answer | This request can never succeed |

These are results, not errors. A URL on a host that is not an allowed push
service is `rejected` without a request being made. A server with no usable
key pair answers `retry` with `detail` set to `server-misconfigured`.

`detail` is a short code when there is one: one of the reasons Apple
documents, such as `BadJwtToken`, or a network code such as `ECONNREFUSED`.
No other text from the push service is passed on.

### Send later

```json
{
  "type": "schedule",
  "@context": [
    "https://www.w3.org/ns/activitystreams",
    "https://sockethub.org/ns/context/v1.jsonld",
    "https://sockethub.org/ns/context/platform/webpush/v1.jsonld"
  ],
  "actor": { "id": "https://app.example", "type": "website" },
  "target": {
    "id": "https://web.push.apple.com/QGp7rT...",
    "type": "service"
  },
  "object": {
    "type": "schedule",
    "items": [
      { "deliverAt": "2026-12-01T08:00:00Z", "content": "1qZ6mN3...", "ttl": 21600 },
      { "deliverAt": "2026-12-02T08:00:00Z", "content": "9fK2pL8...", "ttl": 21600 }
    ]
  }
}
```

Scheduling asks nothing more of the app than `send` does: the same `actor`,
`target` and encrypted `content`, plus a time. It works on any server whose
descriptor reports `"scheduling": true`.

`items` is the complete list of future messages for that subscription. It
replaces any list sent earlier, and an empty list cancels. Sending the same
list again changes nothing, so an app can sync every time it opens: an item
whose time has passed is kept only if it is still waiting to go out, and one
that was already delivered is not repeated. To send something now, use
`send`. Each item takes the same `ttl`, `urgency` and `topic` as `send`.

The result is `{ "type": "schedule", "pending": 2 }`, counting the items kept. It is a single HTTP
request through [HTTP actions](../../docs/configuration.md#http-actions), so
an app does not need to hold a socket open to sync.

When a message comes due:

* It is skipped if it is more than its `ttl` late, for example after a long
  outage. The server checks every five seconds, so a `ttl` of a few seconds
  is often missed. A `ttl` of 0 is given a minute.
* Otherwise it is sent, with the push service given whatever is left of the
  `ttl`.
* A `retry` answer is tried again with a growing delay, and no sooner than
  the push service asks, until the `ttl` runs out.
* A `gone` answer removes that subscription's whole list.
* A `rejected` message is dropped. The rest of the list stays.

A `schedule` that arrives while a due message from that subscription is
being sent stores the new list and leaves the claim in place until that
send finishes. Another server does not take the subscription and send the
same message. The wake-up is not moved earlier than the claim, including
when the new list has something due sooner. Sending the identical list
writes nothing, so the claim stays as it is. An empty list still cancels
at once: the record and the claim are removed, a message already handed to
the push service still completes, and nothing further from the old list is
sent.

When the send finishes, messages this pass already settled are applied to
the stored list and the claim ends:

* A copy that was accepted, rejected, or too late is removed. Putting that
  copy back in the list does not send it again.
* A temporary failure keeps its retry time on the matching copy. A copy
  whose next retry would fall after its delivery window is removed.
* Two identical items are matched one at a time, including any retry
  already stored, so settling one does not drop or retry both.
* The pass stops at the replaced list. Anything still due in it waits for
  a later claim, rather than being sent in this pass. The claim does not
  keep holding that list. A `ttl` of 0 added during the send is only worth
  delivering for a minute, and waiting out the rest of the two-minute
  claim could miss it.
* A `gone` answer removes the subscription, including a list the app wrote
  while that answer was in flight.

If the list keeps changing and that outcome cannot be written in three
tries, a message already sent may go out again. The log line, with the
first 8 hex characters of the stored id, is:

```text
scheduled delivery abcdef01 changed during send; a delivered message may be sent again
```

Delivery is at least once. A server that stops between sending a message and
recording it sends it again after two minutes. Give the notification a `tag`
in your service worker so a repeat replaces the first one on screen. `topic`
only helps while the first copy is still waiting at the push service.

Knowing the delivery URL is the only authorization. It is long and
unguessable, and it is what the push service itself relies on. Anyone who has
it can replace or cancel that subscription's schedule, so treat it as a
secret.

Reminders stop when the list runs out. An app that is never opened never
sends a new list, so schedule far enough ahead to cover the gaps you expect.

## Configuration

```json
{
  "packageConfig": {
    "@sockethub/platform-webpush": {
      "vapid": { "publicKey": "...", "privateKey": "...", "subject": "mailto:ops@example.org" },
      "allowedHosts": ["*.push.apple.com", "fcm.googleapis.com"],
      "timeoutMs": 15000,
      "scheduledDelivery": {
        "secret": "...",
        "maxMessagesPerSubscription": 60,
        "maxSubscriptions": 10000,
        "maxDaysAhead": 60,
        "maxSchedulesPerMinute": 30
      }
    }
  }
}
```

All of it goes in the platform's `packageConfig` entry:

* `vapid`: the key pair and the contact URI (`subject`) described under
  [Setup](#setup).
* `allowedHosts`: push service hosts that may be sent to. `*.example.com`
  matches subdomains. The default is `*.push.apple.com`,
  `fcm.googleapis.com`, `updates.push.services.mozilla.com` and
  `*.notify.windows.com`. Without a list, the server would post a signed
  request to any URL a client names.
* `timeoutMs` (default 15000): time allowed for a push service to answer.
* `concurrency` (default 10): requests sent at once.
* `allowPrivateAddresses` and `allowInsecureHttp` (default `false`): for
  testing against a local stand-in push service.

Under `scheduledDelivery`, which the server reads itself and does not pass to
the platform's process:

* `secret`: encrypts stored schedules. Used only by the server: apps never
  send it. At least 32 characters. Also settable as
  `SOCKETHUB_SCHEDULED_DELIVERY_SECRET`. Empty turns `schedule` off.
* `maxMessagesPerSubscription` (default 60): messages one subscription may
  have pending.
* `maxSubscriptions` (default 10000): subscriptions that may have a schedule
  at once. New ones are refused beyond it. Existing ones can still change or
  cancel theirs. It is a soft cap: requests that arrive together can each
  pass the check and take it a few over.
* `maxDaysAhead` (default 60): how far in the future `deliverAt` may be.
* `maxSchedulesPerMinute` (default 30): `schedule` requests accepted per
  client address each minute. 0 turns the limit off.

A delivery URL cannot be checked until something is sent to it, so made-up
ones can be stored. The two caps limit what that can cost: a typical
notification is under 400 bytes, and the largest allowed is about 5.5 KB in
Redis, so the defaults come to roughly 3.3 GB if every slot is filled with
the largest message and about 240 MB in ordinary use. These are estimates,
not an enforced limit. Lower the caps on a small server.

## Operating scheduled delivery

Everything else Sockethub keeps in Redis belongs to one server run and is
unreadable after a restart. Scheduled messages have to outlive the server, so
they are stored differently, and turning this on changes what an operator has
to look after.

* **Redis needs persistence.** Turn on AOF. A Redis that loses its data loses
  every pending reminder, and nothing tells the user. Each app repairs its
  own schedule the next time it opens, but the users who most need a reminder
  are the ones who have not opened it.
* **Two secrets must survive restarts**, and be the same on every server
  sharing the Redis: the key pair and `scheduledDelivery.secret`. Back both
  up.
  * Losing or changing the secret makes stored schedules unreadable. They
    are not deleted. They stay in Redis until they expire. Restoring the old
    secret makes them readable again, and each message is sent if it is still
    inside its delivery window when a server gets to it. A server with a different secret does not hold
    them: it releases each claim, as described under several servers below.
    When every server has the wrong secret, none of those schedules is sent.
    An app's first successful sync with future messages under the new secret
    writes a separate schedule.
  * Losing or changing the key pair invalidates every subscription. Each app
    must subscribe again.
* **What is stored.** One encrypted record per subscription under
  `sockethub:{scheduled}:`, holding the delivery URL, the times and the
  ciphertext. A copy of Redis without the secret reveals none of it. With the
  secret it reveals delivery URLs and times, never content.
* **Several servers can share one Redis.** Each due subscription is claimed
  by one of them for 2 minutes, and another takes over if that one stops.
  A server polls at startup and then 5 seconds after each poll finishes. A
  poll claims batches of up to 20 subscriptions until a batch comes back
  short. A server whose secret cannot open
  a record gives that claim back at once and skips the subscription for the
  rest of the 2 minutes, so the record does not fill the next batch. A server
  that can read it may send on its next poll, without waiting out the lease.
  The log line, with the first 8 hex characters of the stored id, is:

  ```text
  scheduled delivery abcdef01 cannot be read with this server's secret; releasing the claim
  ```

  Giving that claim back also drops the stored lease when it still belongs
  to this server, even if a client has already moved the wake-up. The
  wake-up score itself moves only while it is still the lease this server
  took. A later rewrite is not held by a claim that was given up.

* **A client rewrite during a claim does not unlock it.** A non-empty new
  list is stored, and the wake-up stays at the claim when the new list would
  be due sooner. The lease end is kept in Redis at
  `sockethub:{scheduled}:leases` and compared there. The write does not read
  the server's clock, so a fast clock cannot decide the lease is over and
  move the wake-up into the past, which would let a second server send the
  message too. A lease that has already ended is in the past, so holding the
  wake-up at it still leaves the subscription due. When the holder finishes,
  it clears the lease and sets the list's own next time, including after it
  has taken already-sent messages out of a list the client replaced during
  the send. See [Send later](#send-later).

* **Logs** name push service hosts, never a delivery URL. With Sentry
  enabled, this platform's outbound requests are left out of its breadcrumbs
  and traces for the same reason.

## What it does not do

* **Encrypt for you.** That would mean holding subscription keys and
  plaintext for days.
* **Notify on incoming chat or mail.** Nothing here watches an account while
  the app is closed. Anything that does can deliver through `send`.
* **Confirm display.** Push services report that they accepted a message,
  not that the device showed it.
* **App-side work.** The permission prompt, the service worker, and
  installing to the Home Screen on iOS belong to the app.
