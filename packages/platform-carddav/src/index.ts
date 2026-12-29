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
import { CardDavClient, CardDavFailure } from "./dav.js";
import { PlatformCardDavSchema } from "./schema.js";
import type {
    AddressBookDescription,
    CardDavCredentials,
    ContactInput,
    ContactQuery,
    ContactSyncResult,
    DeleteInput,
    SyncInput,
} from "./types.js";

const CONTEXT = buildCanonicalContext(PlatformCardDavSchema.contextUrl);

export default class CardDav implements PlatformInterface {
    private readonly log: Logger;
    private readonly discovery = new DiscoveryCache<AddressBookDescription[]>();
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

    constructor(session: PlatformSession) {
        this.log = session.log;
    }
    get schema(): PlatformSchemaStruct {
        return PlatformCardDavSchema;
    }
    isInitialized(): boolean {
        return true;
    }
    cleanup(done: PlatformCallback): void {
        done();
    }

    fetch(
        job: ActivityStream,
        credentials: CardDavCredentials,
        done: PlatformCallback,
    ): void {
        const client = this.client(credentials);
        client
            .discoverAddressBooks()
            .then((items) =>
                done(null, {
                    "@context": CONTEXT,
                    id: job.id ?? null,
                    type: "collection",
                    summary: "CardDAV address books",
                    totalItems: items.length,
                    items,
                } as never),
            )
            .catch((error) => this.fail(job, error, done, credentials))
            .finally(() => client.close().catch(() => {}));
    }

    query(
        job: ActivityStream,
        credentials: CardDavCredentials,
        done: PlatformCallback,
    ): void {
        const client = this.client(credentials);
        this.book(client, credentials, job.target?.id ?? "")
            .then((book) =>
                client.query(book, (job.object ?? {}) as ContactQuery),
            )
            .then((items) => {
                this.logSkipped(job, client);
                done(null, {
                    "@context": CONTEXT,
                    ...(job.id ? { id: job.id } : {}),
                    type: "collection",
                    summary: "CardDAV contacts",
                    totalItems: items.length,
                    items,
                } as never);
            })
            .catch((error) => this.fail(job, error, done, credentials))
            .finally(() => client.close().catch(() => {}));
    }

    /**
     * Incremental address book sync (RFC 6578 WebDAV Sync). Without
     * `object.syncToken`, returns every contact plus a token; with one,
     * returns only contacts changed and ids removed since that token. Store
     * the returned `syncToken` opaquely and send it next time. When
     * `truncated` is true, sync again with the new token before relying on
     * the result being complete. `carddav:sync-token-invalid` means start
     * over without a token; `carddav:sync-unsupported` means fall back to
     * `query`.
     *
     * With `object.tokenOnly: true`, returns the address book's current
     * token and no contacts, so a client can start tracking changes
     * without downloading every contact first.
     */
    sync(
        job: ActivityStream,
        credentials: CardDavCredentials,
        done: PlatformCallback,
    ): void {
        const client = this.client(credentials);
        const input = (job.object ?? {}) as SyncInput;
        this.book(client, credentials, job.target?.id ?? "")
            .then((book) =>
                input.tokenOnly
                    ? client.currentSyncToken(new URL(book.id)).then(
                          (syncToken): ContactSyncResult => ({
                              items: [],
                              removed: [],
                              syncToken,
                              truncated: false,
                          }),
                      )
                    : client.sync(book, input.syncToken),
            )
            .then((result) => {
                this.logSkipped(job, client);
                done(null, {
                    "@context": CONTEXT,
                    ...(job.id ? { id: job.id } : {}),
                    type: "collection",
                    summary: "CardDAV changes",
                    totalItems: result.items.length,
                    ...result,
                } as never);
            })
            .catch((error) => this.fail(job, error, done, credentials))
            .finally(() => client.close().catch(() => {}));
    }

    create(
        job: ActivityStream,
        credentials: CardDavCredentials,
        done: PlatformCallback,
    ): void {
        const client = this.client(credentials);
        this.book(client, credentials, job.target?.id ?? "")
            .then((book) => client.create(book, job.object as ContactInput))
            .then((result) => done(null, this.mutation(job, "create", result)))
            .catch((error) => this.fail(job, error, done, credentials))
            .finally(() => client.close().catch(() => {}));
    }

    update(
        job: ActivityStream,
        credentials: CardDavCredentials,
        done: PlatformCallback,
    ): void {
        const client = this.client(credentials);
        const input = job.object as ContactInput & {
            id: string;
            uid: string;
            etag: string;
        };
        this.book(client, credentials, job.target?.id ?? "")
            .then((book) => {
                if (!isDavCollectionChild(book.id, input.id))
                    throw new CardDavFailure("carddav:invalid-resource");
                return client.update(input);
            })
            .then((result) => done(null, this.mutation(job, "update", result)))
            .catch((error) => this.fail(job, error, done, credentials))
            .finally(() => client.close().catch(() => {}));
    }

    delete(
        job: ActivityStream,
        credentials: CardDavCredentials,
        done: PlatformCallback,
    ): void {
        const client = this.client(credentials);
        const input = job.object as DeleteInput;
        this.book(client, credentials, job.target?.id ?? "")
            .then((book) => {
                if (!isDavCollectionChild(book.id, input.id))
                    throw new CardDavFailure("carddav:invalid-resource");
                return client.delete(input.id, input.etag);
            })
            .then(() =>
                done(null, this.mutation(job, "delete", { id: input.id })),
            )
            .catch((error) => this.fail(job, error, done, credentials))
            .finally(() => client.close().catch(() => {}));
    }

    private logSkipped(job: ActivityStream, client: CardDavClient): void {
        if (client.skipped)
            this.log.warn(
                `CardDAV ${job.type} skipped ${client.skipped} unreadable card(s) for actor ${job.actor.id}`,
            );
    }

    private client(credentials: CardDavCredentials): CardDavClient {
        const { url, ...authentication } = credentials.object;
        return new CardDavClient(
            url,
            authentication,
            this.config.connectTimeoutMs,
            {
                allowPrivateAddresses: this.config.allowPrivateAddresses,
                allowInsecureHttp: this.config.allowInsecureHttp,
            },
        );
    }

    private discoveryKey(credentials: CardDavCredentials): string {
        return this.discovery.key("carddav", credentials.object);
    }

    private async book(
        client: CardDavClient,
        credentials: CardDavCredentials,
        id: string,
    ) {
        let normalized: string;
        try {
            normalized = new URL(id).href;
        } catch {
            throw new CardDavFailure("carddav:invalid-address-book");
        }
        const books = await this.discovery.get(
            this.discoveryKey(credentials),
            this.config.discoveryCacheTtlMs,
            () => client.discoverAddressBooks(),
        );
        const book = books.find((item) => item.id === normalized);
        if (!book) throw new CardDavFailure("carddav:invalid-address-book");
        return book;
    }

    private mutation(
        job: ActivityStream,
        type: "create" | "update" | "delete",
        result: { id: string; uid?: string; etag?: string },
    ): ActivityStream {
        return {
            "@context": CONTEXT,
            ...(job.id ? { id: job.id } : {}),
            type,
            actor: job.actor,
            target: job.target,
            object: {
                id: result.id,
                type: "person",
                ...(result.uid ? { uid: result.uid } : {}),
                ...(result.etag ? { etag: result.etag } : {}),
            },
        } as ActivityStream;
    }

    private fail(
        job: ActivityStream,
        error: unknown,
        done: PlatformCallback,
        credentials?: CardDavCredentials,
    ): void {
        // Permissions or collections may have changed: rediscover next time.
        if (
            credentials &&
            error instanceof CardDavFailure &&
            /:(authentication-failed|not-found|invalid-address-book)$/.test(
                error.code,
            )
        )
            this.discovery.delete(this.discoveryKey(credentials));
        const code =
            error instanceof CardDavFailure
                ? error.code
                : `carddav:invalid-${job.type}`;
        this.log.error(`CardDAV ${job.type} failed for actor ${job.actor.id}`, {
            code,
            error: error instanceof Error ? error.message : String(error),
        });
        done(code);
    }
}

export { CardDavClient, CardDavFailure } from "./dav.js";
export { PlatformCardDavSchema } from "./schema.js";
export { buildVCard, parseVCard } from "./vcard.js";
