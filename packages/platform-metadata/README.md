# @sockethub/platform-metadata

A Sockethub platform module for extracting metadata from web pages using Open Graph scraping.

## About

This platform fetches and extracts metadata from web pages, including Open Graph data,
site information, images, and other structured metadata. It uses the `open-graph-scraper`
library to analyze web pages and return structured data in ActivityStreams format.

## Implemented Verbs (`type`)

* **fetch** - Extract metadata from a web page URL

## Usage

Each Sockethub platform uses JSON Activity Streams 2.0 which are received from and sent
to clients through the Sockethub service.

### Request Format

```json
{
  "type": "fetch",
  "@context": [
    "https://www.w3.org/ns/activitystreams",
    "https://sockethub.org/ns/context/v1.jsonld",
    "https://sockethub.org/ns/context/platform/metadata/v1.jsonld"
  ],
  "actor": {
    "id": "https://example.com/page-to-analyze",
    "type": "website"
  }
}
```

### Response Format

The platform returns an ActivityStream object with extracted metadata:

```json
{
  "type": "fetch",
  "@context": [
    "https://www.w3.org/ns/activitystreams",
    "https://sockethub.org/ns/context/v1.jsonld",
    "https://sockethub.org/ns/context/platform/metadata/v1.jsonld"
  ],
  "actor": {
    "id": "https://example.com/page-to-analyze",
    "type": "website",
    "name": "Example Site"
  },
  "object": {
    "type": "page",
    "language": "en_US",
    "title": "Page Title from Open Graph",
    "name": "Site Name",
    "description": "Page description from meta tags",
    "image": [
      {
        "url": "https://example.com/image.jpg",
        "width": 1200,
        "height": 630,
        "type": "image/jpeg"
      }
    ],
    "url": "https://example.com/canonical-url",
    "favicon": "https://example.com/favicon.ico",
    "charset": "utf-8",
    "event": {
      "name": "Tech Talks",
      "startDate": "2026-11-09T18:00:00-06:00",
      "endDate": "2026-11-09T20:00:00-06:00",
      "location": "Civic Center, 1218 West Ave, Austin, TX",
      "url": "https://example.com/canonical-url",
      "status": "scheduled"
    }
  }
}
```

## Extracted Data

The platform extracts the following metadata when available:

* **Open Graph data**: Title, description, images, site name, URL, locale
* **Site information**: Favicon, character encoding — when a page declares no
  icon, `favicon` falls back to the conventional relative `/favicon.ico` so
  clients can resolve it against the page URL and decorate previews
* **Canonical URLs**: Resolved and canonical page URLs
* **Media**: Images with dimensions and type information; for X/Twitter posts,
  a `video` object (direct media URL, poster `thumbnail`, dimensions, duration)
* **Events**: When the page embeds a schema.org `Event` (or subtype) as
  JSON-LD — Luma, Meetup, Eventbrite and most ticketing sites — an `event`
  object carries `name`, `startDate` (ISO 8601 as published, possibly
  date-only), and optionally `endDate`, `location` (place name and address
  flattened to one string, or the virtual location URL), `url`, and `status`
  (`scheduled`, `cancelled`, `postponed`, `rescheduled`). Only present when
  both a name and a start date are declared.
* **Description fallback**: pages with no meta description use a JSON-LD
  `description`, else a `headline` not already in the title (Wikipedia's
  short description, e.g. "1979 studio album by Brian Eno").
* **Non-HTML links** (PDFs and other files) return a page titled with the
  file name instead of an error.

## Site-Specific Handling

Some large platforms don't expose a post's own media to Open Graph scrapers,
so those URLs are resolved through preview services built for this purpose:

* **X / Twitter status URLs** (`x.com`, `twitter.com`, incl. `/i/web/status/…`)
  are fetched from the [FxTwitter API](https://github.com/FxEmbed/FxEmbed)
  instead of scraped — X serves only a generic site banner to scrapers. The
  response carries the canonical `x.com` URL, the post text, and the post's
  own photo or video with a poster thumbnail. An X Article prefers the article
  title and cover image. Its description is the article body (text blocks
  other than `atomic`), then `preview_text`, then the tweet text. Posts
  without their own media use the quoted post's media, then the link card
  image, then the author's avatar. If the API is unavailable or the
  post can't be resolved, the platform falls back to the regular scrape
  (which still yields the post text).
* **Reddit post URLs** use `old.reddit.com`'s structured JSON response, avoiding
  Reddit's unreliable HTML and Open Graph crawler behavior. The post title and
  self-text are mapped into the preview. A single image comes from the post
  URL when that host is `i.redd.it` or `preview.redd.it`, otherwise from the
  first preview image on `preview.redd.it` or `external-preview.redd.it`.
  Gallery posts store images
  in `gallery_data` rather than `preview`; they are returned in posted order,
  and only from `i.redd.it` or `preview.redd.it`. Text posts have no image.
  Hosted video uses `v.redd.it`. A `reddit.com/media?url=` link is answered
  from the embedded image, with no further request, when that host is
  `i.redd.it`, `preview.redd.it`, or `external-preview.redd.it`. The JSON
  fetch allows 5 seconds. If it fails, oEmbed supplies the title and its
  thumbnail when one is returned.
  See `compatUserAgent` below.
* **Facebook** remains best-effort: post text usually comes through. The
  video or photo thumbnail is taken from the post's Open Graph image, then
  its Twitter card image, and finally the image rendered by Facebook's public
  embed plugin (`/plugins/video.php` or `/plugins/post.php`), which Facebook
  serves to third parties when it withholds Open Graph media from a
  datacenter address. Full media still requires authentication. Facebook
  publishes no site name, so `actor.name` and `object.name` fall back to
  `Facebook`.
* **Amazon product URLs** (storefronts such as `amazon.de` and `amazon.com`,
  plus `amzn.to`/`a.co` short links) are scraped with WhatsApp's link-preview
  user agent. Amazon answers other crawlers with a captcha or a generic
  "Amazon" share card instead of the product's title and image. The scrape
  allows 10 seconds. Mobile-app links (`/gp/aw/d/<ASIN>`) are scraped as
  `/dp/<ASIN>`, which is the only form that gets the product card. When Amazon
  serves its full desktop page instead, the image comes from the page's main
  product image.
* **Facebook engagement prefixes**: video titles and image alt text often
  start with a localized view or reaction count, such as
  `2.2M views · 21K reactions | …` or `347K views | …`. When the prefix is
  recognized it is stripped from `object.title` and from each image `alt`. A
  title that merely starts with a small plain number, such as
  `10 Goals | Author`, is kept.

### `userAgent`

All outbound requests identify as
`Mozilla/5.0 (compatible; SockethubBot/<version>; +https://sockethub.org)`.
Sites gate scraper-facing behavior on the user agent — preview services serve
their Open Graph payload to bot-like UAs, and many hosts reject undici's
default UA. Override per deployment via `packageConfig`:

```json
{
  "packageConfig": {
    "@sockethub/platform-metadata": {
      "userAgent": "MyDeployment/1.0 (+https://my.example)"
    }
  }
}
```

### `compatUserAgent`

Sites that only serve metadata to *recognized* embed crawlers (Reddit)
are fetched with a link-preview crawler user agent instead — the established
practice for self-hosted preview fetchers. Defaults to
`Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)`;
override via `packageConfig`:

```json
{
  "packageConfig": {
    "@sockethub/platform-metadata": {
      "compatUserAgent": "Mozilla/5.0 (compatible; TelegramBot/1.0)"
    }
  }
}
```

## Dependencies

* **open-graph-scraper**: Core library for extracting Open Graph and metadata from web
  pages

## Request Hardening (SSRF Guard)

Because the server fetches whatever URL a client supplies as `actor.id`, metadata
requests are hardened against server-side request forgery (SSRF) and resource
exhaustion. The fetch runs through a guarded connection layer that:

* rejects URL schemes other than `http` and `https`;
* refuses to connect to loopback, private, link-local, carrier-grade NAT, or
  cloud-metadata addresses (e.g. `169.254.169.254`), validated at connection
  time so it also covers redirect hops. IPv4-mapped, IPv4-compatible, and
  well-known NAT64 (`64:ff9b::/96`) embeddings are judged as the embedded IPv4
  address. The local-use NAT64 prefix `64:ff9b:1::/48` is refused entirely.
  The ranges are listed under
  [Outbound URL guard](../../docs/configuration.md#outbound-url-guard);
* caps the response body at 5 MiB received and 5 MiB after decompression
  (a missing or lying `Content-Length` does not bypass the decoded cap).

### `allowPrivateAddresses`

Set in the Sockethub config file under this platform's `packageConfig` entry:

```json
{
  "packageConfig": {
    "@sockethub/platform-metadata": {
      "allowPrivateAddresses": true
    }
  }
}
```

This disables **only** the private/loopback destination checks. **Do not enable
it on a server that accepts requests from untrusted clients** — it lets any
client make the server issue requests to internal services. It defaults to off;
it is an escape hatch for dev/test harnesses serving fixtures from `localhost`,
or self-hosted deployments that intentionally fetch intranet pages.

## Error Handling

If metadata extraction fails (invalid URL, network issues, parsing errors, or a
blocked destination), the platform returns an error through the standard
Sockethub error handling mechanism.

## Use Cases

* **Link previews**: Generate rich previews for shared URLs
* **Content analysis**: Extract structured data from web pages
* **Social media integration**: Get Open Graph data for social sharing
* **Web scraping**: Collect metadata from multiple pages
* **SEO analysis**: Analyze page metadata and structure
