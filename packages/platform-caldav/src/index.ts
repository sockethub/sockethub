import { DiscoveryCache, isDavCollectionChild } from "@sockethub/dav";
import type {
    ActivityStream,
    Logger,
    PlatformCallback,
    PlatformInterface,
    PlatformSchemaStruct,
    PlatformSession,
    StatelessPlatformConfig,
} from "@sockethub/schemas";
import { buildCanonicalContext } from "@sockethub/schemas/context";
import { getHttpTransport } from "@sockethub/util/net";
import type { Agent } from "undici";
import { CalDavClient, CalDavFailure } from "./dav.js";
import { buildICalendar } from "./ical.js";
import { parseICalendarFeed } from "./ics.js";
import { patchICalendar } from "./patch.js";
import { PlatformCalDavSchema } from "./schema.js";
import type {
    CalDavCredentials,
    CalendarDescription,
    CalendarObjectInput,
    CalendarSyncResult,
    DeleteInput,
    QueryInput,
    SyncInput,
} from "./types.js";

const { createGuardedDispatcher, fetch: undiciFetch } = getHttpTransport();

const CONTEXT = buildCanonicalContext(PlatformCalDavSchema.contextUrl);
/**
 * Largest feed read, counted after decompression. The dispatcher's own cap
 * counts bytes on the wire, so a small gzip response could otherwise expand
 * without limit and take down the shared CalDAV process.
 */
export const MAX_FEED_BYTES = 10 * 1024 * 1024;
const MAX_FEED_REDIRECTS = 5;

/** Read a feed body, giving up once it exceeds `maxBytes` after decoding. */
export async function readFeedBody(
    body: Iterable<Uint8Array> | AsyncIterable<Uint8Array> | null,
    maxBytes: number,
): Promise<string> {
    const chunks: Array<Uint8Array> = [];
    let total = 0;
    for await (const chunk of body ?? []) {
        total += chunk.byteLength;
        if (total > maxBytes) {
            throw new Error(`feed is larger than ${maxBytes} bytes`);
        }
        chunks.push(chunk);
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * `fetch` that honours an undici `dispatcher`. Defaults to undici's own
 * `fetch` so the request and the guarded dispatcher come from the same build.
 */
type FeedFetch = (
    url: URL,
    init: RequestInit & { dispatcher?: Agent },
) => Promise<Response>;

export function assertCalendarResource(
    calendarId: string,
    resourceId: string,
): void {
    if (!isDavCollectionChild(calendarId, resourceId))
        throw new CalDavFailure("caldav:invalid-resource");
}

export default class CalDav implements PlatformInterface {
    private readonly log: Logger;
    private readonly fetchImpl: FeedFetch;
    private feedDispatcher?: ReturnType<typeof createGuardedDispatcher>;
    private readonly discovery = new DiscoveryCache<CalendarDescription[]>();
    config: StatelessPlatformConfig & { discoveryCacheTtlMs: number } = {
        persist: false,
        requireCredentials: [
            "fetch",
            "query",
            "sync",
            "create",
            "update",
            "delete",
        ],
        connectTimeoutMs: 15_000,
        allowPrivateAddresses: false,
        allowInsecureHttp: false,
        concurrency: 10,
        discoveryCacheTtlMs: 300_000,
    };

    constructor(session: PlatformSession, fetchImpl?: FeedFetch) {
        this.log = session.log;
        // Undici's fetch, not the runtime global. The dispatcher is an Agent
        // from our undici dependency; handing it to a global fetch from a
        // different undici major (Node 26 ships undici 8) yields a response
        // with no headers, so `Location` is missing and every redirected feed
        // fails. The argument is a test seam.
        this.fetchImpl =
            fetchImpl ??
            ((url, init) =>
                undiciFetch(url, init) as unknown as Promise<Response>);
    }

    get schema(): PlatformSchemaStruct {
        return PlatformCalDavSchema;
    }

    isInitialized(): boolean {
        return true;
    }

    cleanup(done: PlatformCallback): void {
        if (typeof this.feedDispatcher?.close === "function")
            this.feedDispatcher.close().catch(() => {});
        this.feedDispatcher = undefined;
        done();
    }

    fetch(
        job: ActivityStream,
        credentials: CalDavCredentials,
        done: PlatformCallback,
    ): void {
        const client = this.client(credentials);
        client
            .discoverCalendars()
            .then((calendars) =>
                done(null, {
                    "@context": CONTEXT,
                    id: job.id ?? null,
                    type: "collection",
                    summary: "CalDAV calendars",
                    totalItems: calendars.length,
                    // The platform response schema intentionally defines compact
                    // calendar descriptors rather than nested activities.
                    items: calendars,
                } as never),
            )
            .catch((error) => this.fail(job, error, done, credentials))
            .finally(() => client.close().catch(() => {}));
    }

    /**
     * Read a published iCalendar (`.ics`) file such as a holiday calendar or a
     * read-only subscription link. No CalDAV account is involved, so this
     * action takes no credentials; `webcal:` links are fetched over HTTPS.
     */
    read(job: ActivityStream, done: PlatformCallback): void {
        const query = (job.object ?? {}) as QueryInput;
        this.feedUrl(job.target?.id ?? "")
            .then((url) => this.fetchFeed(url))
            .then(({ url, body }) => {
                let feed: ReturnType<typeof parseICalendarFeed>;
                try {
                    feed = parseICalendarFeed(body, url.href, query);
                } catch (error) {
                    throw new CalDavFailure("caldav:invalid-response", error);
                }
                if (feed.skipped)
                    this.log.warn(
                        `CalDAV read skipped ${feed.skipped} unsupported component(s) for actor ${job.actor.id}`,
                    );
                done(null, {
                    "@context": CONTEXT,
                    id: job.id ?? null,
                    type: "collection",
                    summary: feed.name ?? "iCalendar feed",
                    totalItems: feed.items.length,
                    items: feed.items,
                } as never);
            })
            .catch((error) => this.fail(job, error, done));
    }

    create(
        job: ActivityStream,
        credentials: CalDavCredentials,
        done: PlatformCallback,
    ): void {
        const client = this.client(credentials);
        const input = job.object as CalendarObjectInput;
        this.calendar(client, credentials, job.target?.id ?? "")
            .then(async (target) => {
                if (!target.components.includes(input.type)) {
                    throw new CalDavFailure("caldav:unsupported-component");
                }
                const calendarData = buildICalendar(input, new Date(), {
                    created: true,
                });
                const created = await client.create(
                    target,
                    calendarData.uid,
                    calendarData.body,
                );
                done(null, {
                    "@context": CONTEXT,
                    ...(job.id ? { id: job.id } : {}),
                    type: "create",
                    actor: job.actor,
                    target: job.target,
                    object: {
                        id: created.id,
                        type: input.type,
                        uid: calendarData.uid,
                        ...(created.etag ? { etag: created.etag } : {}),
                    },
                });
            })
            .catch((error) => this.fail(job, error, done, credentials))
            .finally(() => client.close().catch(() => {}));
    }

    query(
        job: ActivityStream,
        credentials: CalDavCredentials,
        done: PlatformCallback,
    ): void {
        const client = this.client(credentials);
        this.calendar(client, credentials, job.target?.id ?? "")
            .then((calendar) =>
                client.query(calendar, (job.object ?? {}) as QueryInput),
            )
            .then((items) =>
                done(null, {
                    "@context": CONTEXT,
                    ...(job.id ? { id: job.id } : {}),
                    type: "collection",
                    summary: "CalDAV items",
                    totalItems: items.length,
                    items,
                } as never),
            )
            .catch((error) => this.fail(job, error, done, credentials))
            .finally(() => client.close().catch(() => {}));
    }

    /**
     * Incremental calendar sync (RFC 6578 WebDAV Sync). Without
     * `object.syncToken`, returns every event and task plus a token; with
     * one, returns only items changed and ids removed since that token.
     * Store the returned `syncToken` opaquely and send it next time. When
     * `truncated` is true, sync again with the new token before relying on
     * the result being complete. `caldav:sync-token-invalid` means start
     * over without a token; `caldav:sync-unsupported` means fall back to
     * `query`.
     *
     * On `caldav:sync-limit-exceeded`, retry the same token with a smaller
     * `object.pageSize`. Only advance after applying a successful page.
     *
     * With `object.tokenOnly: true`, returns the calendar's current token
     * and no items, so a client can start tracking changes without
     * downloading history: get the token first, then `query` the range it
     * needs, then `sync` with the token on later passes.
     */
    sync(
        job: ActivityStream,
        credentials: CalDavCredentials,
        done: PlatformCallback,
    ): void {
        const client = this.client(credentials);
        const input = (job.object ?? {}) as SyncInput;
        this.calendar(client, credentials, job.target?.id ?? "")
            .then((calendar) =>
                input.tokenOnly
                    ? client.currentSyncToken(new URL(calendar.id)).then(
                          (syncToken): CalendarSyncResult => ({
                              items: [],
                              removed: [],
                              syncToken,
                              truncated: false,
                          }),
                      )
                    : client.sync(calendar, input.syncToken, input.pageSize),
            )
            .then((result) =>
                done(null, {
                    "@context": CONTEXT,
                    ...(job.id ? { id: job.id } : {}),
                    type: "collection",
                    summary: "CalDAV changes",
                    totalItems: result.items.length,
                    ...result,
                } as never),
            )
            .catch((error) => this.fail(job, error, done, credentials))
            .finally(() => client.close().catch(() => {}));
    }

    update(
        job: ActivityStream,
        credentials: CalDavCredentials,
        done: PlatformCallback,
    ): void {
        const client = this.client(credentials);
        const input = job.object as CalendarObjectInput;
        this.calendar(client, credentials, job.target?.id ?? "")
            .then((calendar) => {
                this.assertResource(calendar.id, input.id ?? "");
                // Built first so invalid input fails before any request.
                const generated = buildICalendar(input);
                let uid = generated.uid;
                return client
                    .update(input.id ?? "", input.etag ?? "", (stored) => {
                        const patched = patchICalendar(
                            stored,
                            input,
                            generated.body,
                        );
                        uid = patched.uid;
                        return patched.body;
                    })
                    .then((updated) => ({ updated, uid }));
            })
            .then(({ updated, uid }) =>
                done(
                    null,
                    this.mutationResponse(
                        job,
                        "update",
                        updated.id,
                        input.type,
                        uid,
                        updated.etag,
                    ),
                ),
            )
            .catch((error) => this.fail(job, error, done, credentials))
            .finally(() => client.close().catch(() => {}));
    }

    delete(
        job: ActivityStream,
        credentials: CalDavCredentials,
        done: PlatformCallback,
    ): void {
        const client = this.client(credentials);
        const input = job.object as DeleteInput;
        this.calendar(client, credentials, job.target?.id ?? "")
            .then((calendar) => {
                this.assertResource(calendar.id, input.id);
                return client.delete(input.id, input.etag);
            })
            .then(() =>
                done(
                    null,
                    this.mutationResponse(job, "delete", input.id, input.type),
                ),
            )
            .catch((error) => this.fail(job, error, done, credentials))
            .finally(() => client.close().catch(() => {}));
    }

    private client(credentials: CalDavCredentials): CalDavClient {
        const { url, ...authentication } = credentials.object;
        return new CalDavClient(
            url,
            authentication,
            this.config.connectTimeoutMs,
            {
                allowPrivateAddresses: this.config.allowPrivateAddresses,
                allowInsecureHttp: this.config.allowInsecureHttp,
            },
        );
    }

    /**
     * The SSRF-guarded dispatcher for feed reads, created once per instance
     * (its policy comes from packageConfig, fixed before the first job) so
     * connections are pooled across reads.
     */
    private dispatcher(): ReturnType<typeof createGuardedDispatcher> {
        if (!this.feedDispatcher)
            this.feedDispatcher = createGuardedDispatcher({
                allowPrivateAddresses: this.config.allowPrivateAddresses,
                maxResponseBytes: MAX_FEED_BYTES,
            });
        return this.feedDispatcher;
    }

    /**
     * Fetch a feed, following redirects by hand so every hop is re-checked
     * against the scheme policy; the guarded dispatcher only vets addresses.
     */
    private async fetchFeed(url: URL): Promise<{ url: URL; body: string }> {
        const signal = AbortSignal.timeout(this.config.connectTimeoutMs);
        let current = url;
        for (let hop = 0; hop <= MAX_FEED_REDIRECTS; hop += 1) {
            let response: Response;
            try {
                response = await this.fetchImpl(current, {
                    redirect: "manual",
                    signal,
                    headers: { accept: "text/calendar, */*;q=0.1" },
                    dispatcher: this.dispatcher(),
                });
            } catch (error) {
                throw new CalDavFailure("caldav:feed-failed", error);
            }
            if (response.status >= 300 && response.status < 400) {
                const location = response.headers.get("location");
                await response.body?.cancel().catch(() => {});
                if (!location) throw new CalDavFailure("caldav:feed-failed");
                current = await this.feedUrl(new URL(location, current).href);
                continue;
            }
            if (!response.ok) {
                await response.body?.cancel().catch(() => {});
                throw new CalDavFailure("caldav:feed-failed");
            }
            try {
                return {
                    url: current,
                    body: await readFeedBody(response.body, MAX_FEED_BYTES),
                };
            } catch (error) {
                await response.body?.cancel().catch(() => {});
                throw new CalDavFailure("caldav:feed-failed", error);
            }
        }
        throw new CalDavFailure("caldav:too-many-redirects");
    }

    private async feedUrl(id: string): Promise<URL> {
        let url: URL;
        try {
            url = new URL(id.replace(/^webcal:/i, "https:"));
        } catch {
            throw new CalDavFailure("caldav:invalid-feed");
        }
        if (url.protocol === "http:" && !this.config.allowInsecureHttp)
            throw new CalDavFailure("caldav:https-required");
        if (url.protocol !== "https:" && url.protocol !== "http:")
            throw new CalDavFailure("caldav:invalid-feed");
        url.username = "";
        url.password = "";
        return url;
    }

    private discoveryKey(credentials: CalDavCredentials): string {
        return this.discovery.key("caldav", credentials.object);
    }

    private async calendar(
        client: CalDavClient,
        credentials: CalDavCredentials,
        id: string,
    ) {
        let normalized: string;
        try {
            normalized = new URL(id).href;
        } catch {
            throw new CalDavFailure("caldav:invalid-calendar");
        }
        const calendars = await this.discovery.get(
            this.discoveryKey(credentials),
            this.config.discoveryCacheTtlMs,
            () => client.discoverCalendars(),
        );
        const calendar = calendars.find((item) => item.id === normalized);
        if (!calendar) throw new CalDavFailure("caldav:invalid-calendar");
        return calendar;
    }

    private assertResource(calendarId: string, resourceId: string): void {
        assertCalendarResource(calendarId, resourceId);
    }

    private mutationResponse(
        job: ActivityStream,
        type: "update" | "delete",
        id: string,
        objectType: "event" | "task",
        uid?: string,
        etag?: string,
    ): ActivityStream {
        return {
            "@context": CONTEXT,
            ...(job.id ? { id: job.id } : {}),
            type,
            actor: job.actor,
            target: job.target,
            object: {
                id,
                type: objectType,
                ...(uid ? { uid } : {}),
                ...(etag ? { etag } : {}),
            },
        } as ActivityStream;
    }

    private fail(
        job: ActivityStream,
        error: unknown,
        done: PlatformCallback,
        credentials?: CalDavCredentials,
    ): void {
        // Permissions or collections may have changed: rediscover next time.
        if (
            credentials &&
            error instanceof CalDavFailure &&
            /:(authentication-failed|not-found|invalid-calendar)$/.test(
                error.code,
            )
        )
            this.discovery.delete(this.discoveryKey(credentials));
        const code =
            error instanceof CalDavFailure
                ? error.code
                : `caldav:invalid-${job.type}: ${error instanceof Error ? error.message : String(error)}`;
        this.log.error(`CalDAV ${job.type} failed for actor ${job.actor.id}`, {
            code,
            ...(error instanceof Error && error.cause instanceof Error
                ? { cause: error.cause.message }
                : {}),
        });
        done(code);
    }
}

export { buildICalendar, foldLine } from "./ical.js";
export { PlatformCalDavSchema } from "./schema.js";
