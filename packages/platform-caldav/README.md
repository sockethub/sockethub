# `@sockethub/platform-caldav`

Sockethub platform for discovering CalDAV calendars and reading, creating,
updating, and deleting events (`VEVENT`) and tasks (`VTODO`). It can also read
published iCalendar (`.ics`) feeds, such as holiday calendars or read-only
subscription links, without a CalDAV account.

Requests accept only public HTTPS services by default. Administrators can opt
in to HTTP with `packageConfig.allowInsecureHttp` and private-network targets
with `packageConfig.allowPrivateAddresses`; these are server settings and
cannot be enabled by a connected client. Address checks use the shared
outbound URL guard, including IPv6 embeddings of private ranges and the
local-use NAT64 prefix `64:ff9b:1::/48`. See
[Outbound URL guard](../../docs/configuration.md#outbound-url-guard).
Credentials and OAuth tokens are sent only to the configured origin. Every
calendar and item target is checked against the authenticated account before
it is used.

## Discovery cache

Each `query`, `sync`, `create`, `update`, and `delete` needs the account's calendar list to
check the target. The platform caches that discovery result in memory for
`packageConfig.discoveryCacheTtlMs` (default `300000`, 5 minutes; `0`
disables the cache). Entries are keyed by an HMAC of the protocol, service URL,
and credentials. The HMAC uses a per-process random secret, and only
collection metadata is stored. A `fetch` always discovers fresh. Within the TTL,
a calendar added on the server is not visible to targeted actions, and a removed
one is still accepted as a target (the server then rejects the request). An
authentication, not-found, or unknown-calendar error drops the entry, so the next
request rediscovers. The cache is lost when the platform process restarts.

## Authentication

Send credentials using either a username and password (normally an app
password) or an OAuth access token obtained by the application. Username and
password credentials negotiate HTTP Digest (MD5 or SHA-256, including the
`-sess` variants) or Basic authentication from the server's challenge. Digest
supports `qop=auth`; unsupported challenge modes are rejected. Sockethub uses
the token as an HTTP Bearer token; it does not run an OAuth authorization UI.

```json
{
  "type": "credentials",
  "actor": { "id": "caldav:alice", "type": "person" },
  "object": {
    "type": "credentials",
    "url": "https://calendar.example/dav/",
    "token": "oauth-access-token"
  }
}
```

For Basic authentication, replace `token` with `username` and `password`. The
URL can be a service root; discovery also tries `/.well-known/caldav`.
Cross-origin redirects are rejected, so configure the provider's final CalDAV
origin when its discovery URL redirects elsewhere.

### Authentication compatibility

<!-- markdownlint-disable MD013 -->

| Method | Status | Details |
| --- | --- | --- |
| HTTP Basic | Supported | Negotiated from the server challenge. Use only over HTTPS outside a controlled test network. |
| HTTP Digest | Supported | `MD5`, `MD5-sess`, `SHA-256`, and `SHA-256-sess`, with no `qop` or with `qop=auth`. Stale nonces are refreshed once. |
| OAuth Bearer | Supported with caller-provided token | Sockethub sends the supplied token as an HTTP Bearer token. Token acquisition, refresh, scopes, and provider consent remain the application's responsibility. |
| Digest `qop=auth-int` | Not supported | CalDAV request bodies are not included in Digest authentication hashes. |
| Digest `SHA-512-256` or `userhash` | Not supported | A server offering only these modes returns `caldav:unsupported-authentication`. |
| OAuth authorization or token refresh | Not supported | There is no provider-specific OAuth flow or token store in this platform. |
| Client TLS certificates | Not supported | Credentials cannot currently select a client certificate or private key. |
| Negotiate/Kerberos, NTLM | Not supported | These connection- and deployment-specific schemes are not implemented. |

<!-- markdownlint-enable MD013 -->

When a username and password are supplied, Sockethub sends no credentials until
the server challenges it, prefers a supported Digest challenge, and otherwise
uses Basic when offered. A Bearer token is sent directly. Authentication is
never forwarded to another origin.

## Actions

- `fetch`: discover calendars and their event/task support.
- `query`: read items from one discovered calendar, optionally filtering by
  component type or UTC date range.
- `sync`: report what changed in one discovered calendar since a sync token
  (RFC 6578 WebDAV Sync).
- `read`: list the items in a published `.ics` feed without credentials,
  with the same optional filters as `query`.
- `create`: create an event or task with collision protection.
- `update`: replace an item only when its ETag still matches.
- `delete`: delete an item only when its ETag still matches.

Use `sc.contextFor("caldav")` for `@context` and pass an acknowledgement
callback for each message.

### Discover calendars

```json
{
  "type": "fetch",
  "actor": { "id": "caldav:alice", "type": "person" }
}
```

The collection contains calendar objects such as:

```json
{
  "id": "https://calendar.example/calendars/alice/personal/",
  "type": "calendar",
  "name": "Personal",
  "color": "#3a87ad",
  "components": ["event", "task"]
}
```

### Query items

```json
{
  "type": "query",
  "actor": { "id": "caldav:alice", "type": "person" },
  "target": {
    "id": "https://calendar.example/calendars/alice/personal/",
    "type": "calendar"
  },
  "object": {
    "type": "event",
    "startTime": "2026-08-01T00:00:00Z",
    "endTime": "2026-09-01T00:00:00Z"
  }
}
```

Each returned item contains its resource `id`, `uid`, `etag`, and
`updateSupported`, plus `created` and `lastModified` (UTC) when the resource
records them; `lastModified` falls back to `DTSTAMP`. These two are output
only and ignored on create and update. Keep the ETag for later update or
delete requests. Use date
ranges for large calendars; responses larger than 10 MiB are rejected.

`query`, `sync`, and feed `read` share these read rules. An event or task
with no `SUMMARY` uses its UID as `name`. An event with no start is left
out. A stored value the response schema rejects is left out of that item,
so one odd resource does not hide the rest of the calendar. In
`attendees`, `reminders`, and `attachments`, only the rejected entries are
left out. Reads accept `name`, `content`, `location`, and `timeZone` longer
than the create and update limits. A completed task with no `COMPLETED`
stamp is returned with `status` `completed` and no `completedTime`. A task
whose `STATUS` is not completed keeps that status and drops a leftover
`COMPLETED` stamp. A resource the parser cannot read still fails the whole
`query` or `sync` with `caldav:invalid-response`. Feed reads skip that
component instead; see [Read a published iCalendar feed](#read-a-published-icalendar-feed).

### Sync changes

`sync` reports changes without downloading the whole calendar each time. Send
it without an `object` (or without `object.syncToken`) for the initial sync:

```json
{
  "type": "sync",
  "actor": { "id": "caldav:alice", "type": "person" },
  "target": {
    "id": "https://calendar.example/calendars/alice/personal/",
    "type": "calendar"
  }
}
```

The response is a collection with every event and task, plus a token:

```json
{
  "type": "collection",
  "summary": "CalDAV changes",
  "totalItems": 1,
  "items": [
    {
      "id": "https://calendar.example/calendars/alice/personal/a.ics",
      "type": "task",
      "uid": "a",
      "name": "Pay rent",
      "etag": "\"2\"",
      "updateSupported": true
    }
  ],
  "removed": [],
  "syncToken": "http://sabre.io/ns/sync/42",
  "truncated": false
}
```

Store `syncToken` as an opaque string per calendar and send it back next time
as `"object": { "syncToken": "..." }`. The response then holds only the items
added or changed since that token, with their current ETag and content, and
`removed` lists the ids of items deleted since then. Items in the same shape
as `query` results replace the stored copy with the same `id`.

When `truncated` is `true`, the server limited the result. The returned token
covers exactly the changes delivered, so store it and sync again until
`truncated` is `false`.

To limit the number of changes per page, send a positive integer in
`object.pageSize` on initial or incremental sync. For example, retry a
failed incremental sync with `"object": { "syncToken": "t1", "pageSize": 10 }`.
For the initial page omit `syncToken`. The client requests a
[DAV result limit](https://www.rfc-editor.org/rfc/rfc6578.html#section-3.11)
from the server. Only the server can issue a continuation token.
Apply both `items` and `removed` before saving that page's token.
Do not combine `pageSize` with `tokenOnly`.

To track changes without downloading a calendar's history, start from the
current token instead of an initial sync. Send `"object": { "tokenOnly": true }`
to get the calendar's current `syncToken` with empty `items` and `removed`,
then `query` the date range you need, then `sync` with the token on later
passes. Read the token before the `query`, so nothing changed in between is
missed. Later syncs still report changes to any item in the calendar,
including old ones. A server that exposes no token returns
`caldav:sync-unsupported`.

Calendar resources that hold neither an event nor a task, such as journals, are
left out of `items`.

Handle these errors:

- `caldav:sync-token-invalid`: the server no longer accepts the token (it
  expired, or the calendar was reset). Drop the stored token and sync again
  without one.
- `caldav:sync-unsupported`: the server does not offer WebDAV Sync. Fall back
  to `query`, which returns a full snapshot.
- `caldav:sync-limit-exceeded` means the page exceeded the time-zone
  processing limits below. No partial changes or new token are returned.
  Keep the last successfully applied token and retry with a smaller
  `pageSize`, down to one change. If a single resource exceeds the limit
  or the provider ignores paging, correct the resource at the provider
  or rebuild the tracked scope from a complete snapshot using the
  token-before-query sequence above. Replacing the token alone skips changes.
- `caldav:sync-failed`: any other sync error.

When a server rejects a token without saying why (a 400, 409, or 412 with
no `DAV:` precondition), the platform reports `caldav:sync-token-invalid`. A
retry without a token then reports the real cause.

### Read a published iCalendar feed

Many calendars are shared as a read-only `.ics` link (often shown as a
`webcal://` URL). The `read` action fetches such a feed and returns its
events and tasks as a collection. It needs no credentials and no `fetch`
step; `webcal:` links are fetched over HTTPS.

```json
{
  "type": "read",
  "actor": { "id": "caldav:alice", "type": "person" },
  "target": {
    "id": "https://example.org/holidays/2026.ics",
    "type": "feed"
  },
  "object": {
    "type": "event",
    "startTime": "2026-08-01T00:00:00Z",
    "endTime": "2026-09-01T00:00:00Z"
  }
}
```

The collection `summary` is the feed's `X-WR-CALNAME` when present. Items use
the same shape as `query` results, with `updateSupported` always `false` and
no `etag`; each item's `id` is the feed URL plus a fragment derived from its
UID, so it is unique within the feed but cannot be used for `update` or
`delete`. The optional `object` filters by component type and overlap with a
UTC date range, following the CalDAV time-range rules. Recurring items are not
expanded: a recurring event is returned once, with its `recurrence` rule,
when the rule or an added date overlaps the range. Added dates inherit
the master duration, even without a rule. For a `DURATION` in days or weeks,
each added date advances on its own local calendar before any hours,
minutes or seconds are added. A day can span 23 or 25 hours when clocks
change. An added date with a `TZID` uses that zone. A UTC addition uses
UTC, so one day always spans 24 hours even if the series uses a zone
with daylight saving time. Floating additions stay floating.
In published feeds,
rescheduled occurrences appear as additional items. An event or task with no
`SUMMARY` is returned with its UID as `name`. Components the platform cannot
represent are skipped and logged rather than failing the whole feed. Stored
fields the response schema rejects are left out of the item, the same as
`query` and `sync`. An all-day event without an end
lasts one day when matching a range. Feeds larger than 10 MiB are rejected,
and the same HTTPS and private-address policies apply as for CalDAV servers,
including on every redirect.

### Create an event

```json
{
  "type": "create",
  "actor": { "id": "caldav:alice", "type": "person" },
  "target": {
    "id": "https://calendar.example/calendars/alice/personal/",
    "type": "calendar"
  },
  "object": {
    "type": "event",
    "name": "Project planning",
    "startTime": "2026-08-03T15:00:00",
    "endTime": "2026-08-03T16:00:00",
    "timeZone": "Europe/Prague",
    "recurrence": {
      "frequency": "weekly",
      "count": 4,
      "byDay": ["MO"]
    },
    "organizer": {
      "email": "alice@example.com",
      "name": "Alice"
    },
    "attendees": [
      {
        "email": "bob@example.com",
        "role": "required",
        "rsvp": true
      }
    ],
    "reminders": [{ "trigger": "-PT15M", "action": "display" }],
    "attachments": [
      {
        "url": "https://example.com/agenda.pdf",
        "mediaType": "application/pdf"
      }
    ]
  }
}
```

Timed values use RFC 3339 with a UTC offset, or a local date-time plus an IANA
`timeZone`. A local start with a `timeZone` can also have an absolute
`endTime` or `due` with a UTC offset. All-day values use `YYYY-MM-DD`; an event's end date is exclusive.
Named time zones include a `VTIMEZONE` definition generated from the server's
IANA timezone data.
The optional `uid` field must not contain `%`, `/`, or `\`; omit it to let
Sockethub generate a safe UID.
Recurrence accepts optional `weekStart` (`MO`, `TU`, `WE`, `TH`, `FR`, `SA`, or `SU`),
which maps to RRULE `WKST`. When omitted, RFC 5545 defaults to Monday.
`recurrence.until` is a `YYYY-MM-DD` date for an all-day event and an RFC 3339
date-time for a timed event, matching the value type RFC 5545 requires on `UNTIL`.
`attendees[].role` is `chair`, `required`, `optional`, or `non-participant`.
Those are written as the RFC 5545 tokens `CHAIR`, `REQ-PARTICIPANT`,
`OPT-PARTICIPANT`, and `NON-PARTICIPANT`. On read, the older tokens
`REQUIRED` and `OPTIONAL` still map to `required` and `optional`. Any other
`ROLE` is omitted. `status` is `needs-action`, `accepted`, `declined`,
`tentative`, or `delegated` (`PARTSTAT`). Other participation statuses are
omitted. An update that changes `attendees` rewrites every attendee from
these fields, so parameters the model does not store are dropped. An update
that leaves `attendees` as read keeps the stored parameters.
Attachments can use a URL or base64 `data`. Email reminders additionally need
a `recipients` array. Events support `status` (`tentative`, `confirmed`, or
`cancelled`). Tasks support `due`, `status`, `completedTime`, and
`percentComplete`.

### Recurrence exceptions on reads

CalDAV `query` and `sync` return one item per resource. Clients expand the
master's `recurrence` rule, add `recurrenceDates` (`RDATE`) and remove
`exceptions` (`EXDATE`). Both lists can appear without a rule. Match each
entry in `overrides` to its original `recurrenceId` before applying the
supplied replacement fields. A moved meeting keeps its original identifier.
Suppress the occurrence when its override has `status` set to `cancelled`.
An override with `range` set to `thisandfuture` (`RANGE=THISANDFUTURE`)
applies to its occurrence and every later one in the series.

When a duration includes days or weeks, `recurrenceDateEnds` gives the
end or due time for each entry in `recurrenceDates` at the same index.
A `null` entry means the end cannot be represented, for example beyond
year 9999. Use these ends instead of adding the master's elapsed seconds
across a clock change. A one-day addition at 09:00 in Paris on March 28,
2026 ends at 09:00 local time on March 29, only 23 hours later.
For fixed elapsed durations the extra list is omitted.

If a resource contains only detached instances, the first supplies the
top-level fields. Its UID and original occurrence date fill in a missing
name and event start. Use `overrides` for the full list, including that
first instance. Count it only once.

```json
{
  "type": "event",
  "name": "Weekly review",
  "startTime": "2026-08-03T09:00:00Z",
  "recurrence": { "frequency": "weekly" },
  "exceptions": ["2026-08-17T09:00:00Z"],
  "recurrenceDates": ["2026-08-18T09:00:00Z"],
  "overrides": [
    { "recurrenceId": "2026-08-24T09:00:00Z", "startTime": "2026-08-24T14:00:00Z" },
    { "recurrenceId": "2026-08-31T09:00:00Z", "status": "cancelled" }
  ],
  "updateSupported": false
}
```

Dates use `YYYY-MM-DD`. Timed values use UTC with a trailing `Z` or local
wall time such as `2026-08-24T09:00:00`. In `exceptions`, `recurrenceDates` and
`recurrenceId`, a local time is always floating. Values with a `TZID` are
converted to UTC even when the zone matches the series. For example,
09:00 in Paris in August becomes `07:00:00Z`, while floating 09:00 stays
`09:00:00`. Local start, end and due times use the item's or override's
own `timeZone`. An endpoint in a different zone is returned in UTC.
When an explicit end or due date is absent, `DURATION` supplies it from
`DTSTART`. For zoned starts the calculated endpoint is in UTC.
Values requiring conversion from an unknown zone are skipped.
A feed, query or sync read accepts up to 4,096 zoned recurrence values,
override times, endpoint conversions and feed range lookups across at most
64 distinct zone identifiers, including unknown ones.
Exceeding either limit fails the read instead of returning partial results.
Period-valued `RDATE` entries are skipped. Empty lists are omitted. These
four fields are read-only. Resources with exceptions cannot be updated.

### Update and delete

Update sends the complete event or task returned by `query`, including `id`,
`uid`, and `etag`. Increment `sequence` when changing scheduling information.
An update is rejected when `updateSupported` is false, which protects recurrence
exceptions, exclusion dates, and multi-component resources from being lost.
Update changes only the stored properties whose fields differ from the stored
item, plus `DTSTAMP` and `LAST-MODIFIED`. Everything else stays as it was,
including `CATEGORIES`, `X-` properties, `CREATED`, `VTIMEZONE` blocks, and
parameters on unchanged attendees and alarms. A field left out of the update
removes its property, with one exception. Omitting `endTime` or `due` cannot
clear a stored `DURATION`. Moving the start keeps the duration when the
endpoint is omitted or echoed unchanged. Omit the derived endpoint when
moving past it, since an explicit endpoint must follow the new start.
The next read calculates the endpoint again. Supply a different explicit end
or due time to replace the duration. Removing a task's start also removes
its duration and writes any supplied `due` as an explicit `DUE`.

These update rules protect the endpoint values now calculated on reads.
Refresh cached items before editing across an upgrade. Older reads could
return a different zone's wall time without its zone. Sending that same
wall time in another zone is ambiguous and fails with
`caldav:unsupported-update`. Use an explicit UTC endpoint to change it.
If the stored endpoint's zone is unknown, provide a valid replacement
endpoint when moving the start so the server can check their order.
Removing a task’s start and omitting its due date clears both properties,
even when the stored due date used an unknown zone.
A changed field is written from the item model, so
parameters the model does not carry are dropped from that property.
An RRULE containing parts outside `FREQ`, `INTERVAL`, `COUNT`, `UNTIL`, `BYDAY`,
`BYMONTHDAY`, and `WKST` must remain unchanged: editing or removing such a rule
fails with `caldav:unsupported-update` before PUT. Other fields can still be
edited while the stored rule is preserved; `updateSupported: true` does not
guarantee that recurrence itself can be edited.

```json
{
  "type": "delete",
  "actor": { "id": "caldav:alice", "type": "person" },
  "target": {
    "id": "https://calendar.example/calendars/alice/personal/",
    "type": "calendar"
  },
  "object": {
    "id": "https://calendar.example/calendars/alice/personal/item.ics",
    "type": "event",
    "etag": "\"server-version\""
  }
}
```

If another client changed the item, update/delete returns `caldav:conflict`.
Query again, reconcile the change, and retry with the new ETag.

## Interoperability and security

The implementation follows WebDAV/CalDAV discovery, calendar-query REPORT,
iCalendar content-line escaping/folding, conditional PUT/DELETE semantics, and
WebDAV Sync (RFC 6578).

### Server and provider compatibility

"Supported" below means the listed configuration has been exercised. Other
standards-compliant CalDAV servers may work, but are not considered verified
until they are included in automated or repeatable manual testing.

<!-- markdownlint-disable MD013 -->

| Service | Deployment | Verification | Authentication exercised | Notes |
| --- | --- | --- | --- | --- |
| Radicale 3.7.7 | Self-hosted | Automated integration | Basic | Complete discovery and event/task create, query, update, and delete lifecycle, and incremental sync. |
| Baïkal 0.10.1 | Self-hosted | Automated integration | Digest MD5 with `qop=auth` | Complete lifecycle and incremental sync through Baïkal's `dav.php/` endpoint, including its encoded ETags. |
| Nextcloud | Self-hosted or hosted | Manually verified during initial development | Basic with username and password or app password | Use the final `/remote.php/dav/` endpoint when cross-origin discovery redirects are involved. OAuth is not covered by this verification. |
| ownCloud | Self-hosted or hosted | Not yet verified | Not yet verified | Expected to work when standard discovery and a supported authentication method are enabled. |
| DAViCal | Self-hosted | Not yet verified | Not yet verified | Expected to work when standard discovery and a supported authentication method are enabled. |
| SOGo | Self-hosted | Not yet verified | Not yet verified | Expected to work when standard discovery and a supported authentication method are enabled. |
| iCloud | Hosted | Host check only | Provider-dependent | Not verified against a live account. When the configured URL is `https://caldav.icloud.com` or `https://p<digits>-caldav.icloud.com` on the default HTTPS port, discovery and later requests may also use another host of that form (for example `p49-caldav.icloud.com`). Any other host, a non-default port, or plain HTTP is still refused (`caldav:unsafe-redirect` or `caldav:https-required`). |
| Google Calendar, Fastmail, and other hosted providers | Hosted | Not yet verified | Provider-dependent | Provider-specific discovery, application passwords, OAuth scopes, or account policies may require additional work. |

<!-- markdownlint-enable MD013 -->

Private-network and plain HTTP servers are rejected by default. A Sockethub
administrator must explicitly enable `allowPrivateAddresses` or
`allowInsecureHttp`; a connected application cannot weaken these policies.

### CalDAV feature coverage

<!-- markdownlint-disable MD013 -->

| Capability | Status | Notes |
| --- | --- | --- |
| Principal and calendar-home discovery | Supported | Uses `current-user-principal`, `calendar-home-set`, and `/.well-known/caldav` fallback. Redirects must remain on the configured origin, except the iCloud partition hosts in the compatibility table. |
| Calendar listing | Supported | Discovers accessible calendars in the user's calendar home and their advertised `VEVENT`/`VTODO` component support. |
| Events and tasks | Supported | Reads and writes `VEVENT` and `VTODO`. `VJOURNAL` and other component types are not supported. |
| Calendar queries | Supported | Supports component and UTC time-range filters. Without a range, a query returns a calendar snapshot. |
| Published iCalendar feeds | Read-only | Reads `.ics` and `webcal://` subscription links without credentials, with component and time-range filters. Recurrences are not expanded. |
| Conditional create, update, and delete | Supported | Uses ETags with `If-None-Match` and `If-Match` to prevent accidental overwrites. |
| Recurrence | Partially supported | Reads and writes common rules. CalDAV reads also expose exclusions, additional dates and detached overrides. Updates reject resources with exceptions or multiple components. |
| Scheduling data | Partially supported | Organizer and attendee properties are represented, but CalDAV scheduling inbox/outbox delivery, invitation responses, and server-side email are not implemented. |
| Shared and delegated calendars | Read-only discovery only | Calendars returned from the user's calendar home can be queried, but creating shares, accepting invitations, proxy delegation, and ACL management are not implemented. |
| Calendar collection management | Not supported | The platform does not create, rename, or delete calendar collections. |
| Free/busy queries | Not supported | CalDAV free-busy REPORT and scheduling availability are not implemented. |
| Incremental sync | Supported | `sync` uses RFC 6578 WebDAV Sync tokens, including truncated results. Members returned without calendar data are fetched with one `calendar-multiget`. |
| Managed attachments | Not supported | iCalendar URL and inline attachment properties are supported, but CalDAV managed attachments are not. |

<!-- markdownlint-enable MD013 -->

Stable errors include `caldav:authentication-failed`,
`caldav:unsupported-authentication`,
`caldav:connection-failed`, `caldav:invalid-calendar`,
`caldav:invalid-resource`, `caldav:unsupported-component`,
`caldav:conflict`, `caldav:not-found`, `caldav:invalid-feed`,
`caldav:feed-failed`, `caldav:sync-token-invalid`,
`caldav:sync-unsupported`, and `caldav:sync-failed`.
