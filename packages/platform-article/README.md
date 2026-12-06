# `@sockethub/platform-article`

A page's readable text, as markdown. A browser can link to a page on another
origin but cannot read it, so a read-later or bookmarking client could only
keep the URL. `fetch` reads the page on the client's behalf, extracts the
article and returns it as markdown with its title and other details. This is
a stateless platform with no credentials.

It is its own platform rather than a verb on the
[metadata platform](../platform-metadata/README.md): parsing a whole page is
slower and heavier than a link preview, so it runs in its own process and job
queue.

The output is text only. Images and other media are removed; use the
[media platform](../platform-media/README.md) to keep copies of images.
Pages that only render with JavaScript have no article to extract, and
subscriber-only content is out of reach: the platform sends no cookies.

## Setup

The Sockethub CLI bundles this platform and loads it by default. For a custom
server installation, install `@sockethub/platform-article` and include it in
your config's `platforms` list. Remove it from `platforms` to turn it off.
Clients can check for it in `GET /sockethub-http`, which lists
`{ "id": "article", "apiVersion": 1 }` when it is loaded.

## Usage

```json
{
  "type": "fetch",
  "@context": [
    "https://www.w3.org/ns/activitystreams",
    "https://sockethub.org/ns/context/v1.jsonld",
    "https://sockethub.org/ns/context/platform/article/v1.jsonld"
  ],
  "actor": { "id": "https://example.com/blog/a-post", "type": "website" },
  "object": { "type": "article", "archive": true }
}
```

`actor.id` is the page URL, `http:` or `https:`. `object` is optional. When
present it is `{ "type": "article" }` with an optional `archive` boolean
(default `false`) that allows the [archive fallback](#archive-fallback).

The response replaces `object` with the article:

```json
{
  "type": "article",
  "url": "https://example.com/blog/a-post",
  "title": "A post",
  "author": "Ada Example",
  "published": "2026-03-01T09:00:00Z",
  "siteName": "Example Blog",
  "language": "en",
  "summary": "The first sentence or the page's own excerpt.",
  "mediaType": "text/markdown",
  "content": "# A post\n\nFirst paragraph…",
  "wordCount": 1830,
  "confidence": "high",
  "source": "live"
}
```

| Field | Meaning |
|---|---|
| `url` | The page's URL after redirects. For an archived copy, the original page URL |
| `title` | The page's title, or its host when it has none |
| `content` | The article as markdown, starting with the title as its only `#` heading |
| `wordCount` | Words in the extracted text |
| `confidence` | `high` or `low`; see [Is this an article?](#is-this-an-article) |
| `source` | `live`, or `archive` for a Wayback Machine snapshot |
| `author`, `published`, `siteName`, `language`, `summary` | When the page gives them, as written |
| `archived` | With `source: "archive"`: `{ "url", "time" }` of the snapshot |
| `partial` | `true` when the live page declares itself paywalled, so the text may be a preview |

A byline found in the page text, rather than in its metadata, is used as
`author` only when it reads like a name: at most 60 characters, without
digits or the word "author".

The markdown has ATX headings, fenced code blocks with their language,
`-` bullets and GFM tables. Links are absolute and only `http:`, `https:` and
`mailto:` links are kept; others, and links to the page itself such as
footnote markers, become plain text. There are no images and
no raw HTML. It is still text from an untrusted page, so sanitize it when you
render it.

### Is this an article?

A listing page, such as a news section front or a link aggregator, still has
text. Rather than fail, the platform rates the result:

* `high`: at least 200 words, at most half of the text is links, the page
  does not look like a listing, and either
  * the page has a JSON-LD article type such as `NewsArticle` or
    `BlogPosting`,
  * it says `og:type` `article`, or
  * it has paragraphs averaging at least 12 words.
* `low`: anything else with at least 50 words.

A page looks like a listing when:

* it is a site's front page with at least one teaser heading (see below):
  the requested or final URL is the site's root, or the `<title>` is just
  the site's name (`og:site_name`). An essay published at a site's root has
  no teasers and is rated by its text;
* it is built from teasers: at least five headings, and at least half of
  them, link to other pages or sit in list items, with no more than 100 words
  per such heading and less than half of the text before the first one (an
  article's own text comes before its related links); or
* it says `og:type` `website` with a JSON-LD `WebPage`, `CollectionPage` or
  `ItemList`, and has no JSON-LD article type.

Some sites set `og:type` `article` or a JSON-LD article type on every page,
so the first two outrank them. Wikipedia's front page, whether linked as
`/wiki/Main_Page` or as the site's root, is marked up exactly like its
articles, has no teaser headings, and still rates `high`.

On an article, the labels that "related article" cards leave behind (such as
"Recommended article") are removed from the text.

A client might save `high` results automatically and `low` ones only when the
user asks.

### Failures

On failure, the error reads `article fetch failed (<code>) for <url>:
<detail>`, where `<code>` is one of:

| Code | Meaning |
|---|---|
| `invalid-url` | The URL does not parse, is not `http(s)`, or contains a user name or password |
| `not-found` | The origin answered 404 or 410 |
| `origin-refused` | The origin answered 401, 403, 429 or 451, usually a bot block |
| `origin-error` | Any other non-2xx answer |
| `timeout` | No complete response, or no extracted article, within `timeoutMs` |
| `too-large` | The page or its markdown is over `maxBytes`, or the page is too complex (below) |
| `not-html` | The response is not HTML (a PDF, an image, JSON) |
| `no-article` | The page loaded but has no readable text (or under 50 words), or extraction failed |
| `fetch-failed` | A network failure, including a refused private address |

The body of a non-2xx answer is never read: block pages contain text. A page
is too complex when it has more than 100,000 elements, is nested more than
100 deep, or needs more than 256 MB to extract. A failed extraction is logged
as an error.

A page with no article and a `<meta http-equiv="refresh">` naming an
`http(s)` URL, as static sites publish moved pages, is followed once, within
the same deadline. The result's `url` is then the new address.

### Archive fallback

When the request has `archive: true` and the live page fails with
`not-found`, `origin-refused`, `origin-error`, `timeout` or `no-article`, the
platform asks the Wayback Machine for its closest snapshot of the page and
extracts that instead. It succeeds with `source: "archive"`; links still
resolve against the original page. This helps with pages that have gone and
with sites that refuse automated requests.

When there is no snapshot, it was not captured with HTTP 200, or it has fewer
than 50 words, the error is the live failure with `; no usable archived copy`
added to the detail.

The platform does not present itself as a search crawler, send a search or
social `Referer`, or use paywall-removal services.

## Configuration

```json
{
  "packageConfig": {
    "@sockethub/platform-article": {
      "maxBytes": 5242880,
      "timeoutMs": 12000,
      "concurrency": 3,
      "archiveFallback": true
    }
  }
}
```

* `maxBytes` (default 5 MiB, at most 10 MiB): larger pages, and articles
  whose markdown is larger, fail with `too-large`. The body is read only up
  to the limit.
* `timeoutMs` (default 12000): time allowed for the whole job, including any
  archive fallback and extraction. With the fallback requested, the live
  response must arrive within all but 5 seconds of it (or half, for a
  deadline under 10 seconds). Each page is extracted in its own child
  process, which is stopped at the deadline.
* `concurrency` (default 3): jobs running at once across all clients. Each
  extraction process's heap is capped at 256 MB, but the cap leaves out its
  young generation, code and copy of the page. Under hostile load the
  default can reach about 1.2 GB across the platform and its extraction
  processes; lower `concurrency` on a smaller host.
* `archiveFallback` (default `true`): set to `false` to ignore `archive:
  true` and never contact archive.org.
* `userAgent`: sent with every request. Defaults to `SockethubBot`.
* `allowPrivateAddresses` (default `false`): allow private and loopback
  addresses, for local testing.

Every request, including the two to archive.org, goes through the same guard
as the metadata platform, so private and internal addresses are refused on
every redirect hop. Client traffic is limited by the server's `rateLimiter`
settings, like any other message.

Over HTTP actions, a job writes nothing until it finishes, and time spent
waiting in the queue counts too. Keep `timeoutMs` below
`httpActions.idleTimeoutMs` (15 s by default). Socket.IO clients are not
affected.
