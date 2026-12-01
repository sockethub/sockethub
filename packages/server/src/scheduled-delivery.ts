/**
 * Scheduled Web Push delivery.
 *
 * A web app with no backend cannot notify its user while it is closed: on
 * iOS nothing can be scheduled on the device, so a server has to send the
 * push at the right time. The app hands over its future notifications,
 * already encrypted, and this module sends each one when it is due, with no
 * client connected and across server restarts.
 *
 * The `schedule` action is handled here, in the server, because a platform
 * child has neither the durable store nor its key. A due message is then
 * submitted to the `webpush` platform as an ordinary `send`, so platform
 * isolation and the per-boot queue encryption stay as they are.
 */
import {
    type LoadedSchedule,
    nextAttempt,
    type ScheduledMessage,
    type ScheduleStore,
} from "@sockethub/data-layer";
import { createLogger } from "@sockethub/logger";
import {
    type ActivityStream,
    buildCanonicalContext,
    type InternalActivityStream,
} from "@sockethub/schemas";
import { errorMessage } from "@sockethub/util/error";
import type { MessageHandlers } from "./message-handlers.js";

const log = createLogger("server:scheduled-delivery");

/** The platform and action this module serves. */
export const WEBPUSH_PLATFORM_ID = "webpush";
export const SCHEDULE_ACTION = "schedule";

const POLL_INTERVAL_MS = 5000;
/** How long one server holds a subscription before another may take it. */
const LEASE_MS = 2 * 60 * 1000;
/** Subscriptions worked on at once. */
const BATCH_SIZE = 20;
/** Give up waiting for the platform; the message is retried. */
const DELIVER_TIMEOUT_MS = 60 * 1000;
/**
 * How late a message with a `ttl` of 0 may still be sent. Taken literally it
 * could never be delivered: the poll that finds a message is always a little
 * after `deliverAt`.
 */
const ZERO_TTL_LATE_SECONDS = 60;
/** How long shutdown waits for a send that is already in flight. */
const STOP_WAIT_MS = 5000;
const FIRST_RETRY_MS = 60 * 1000;
const MAX_RETRY_MS = 60 * 60 * 1000;

export interface DeliveryOutcome {
    status: "accepted" | "gone" | "retry" | "rejected";
    /** Seconds the push service asked us to wait before retrying. */
    retryAfter?: number;
}

/** Send one message now, with `ttl` seconds left for the push service. */
export type DeliverFn = (
    endpoint: string,
    message: ScheduledMessage,
    ttl: number,
) => Promise<DeliveryOutcome>;

export interface ScheduledDeliveryLimits {
    maxMessagesPerSubscription: number;
    maxSubscriptions: number;
    maxDaysAhead: number;
    /** Per client address. 0 turns the limit off. */
    maxSchedulesPerMinute: number;
}

/** The same values the config schema documents as defaults. */
export const DEFAULT_LIMITS: ScheduledDeliveryLimits = {
    maxMessagesPerSubscription: 60,
    maxSubscriptions: 10000,
    maxDaysAhead: 60,
    maxSchedulesPerMinute: 30,
};

/**
 * The `scheduledDelivery` settings from the `webpush` platform's
 * `packageConfig` entry, with defaults filled in: convict holds
 * `packageConfig` as one value and applies none inside it. An empty `secret`
 * means scheduled delivery is off.
 */
export function scheduledDeliverySettings(
    packageConfig: unknown,
): ScheduledDeliveryLimits & { secret: string } {
    const entry = (
        packageConfig as
            | Record<string, { scheduledDelivery?: object } | undefined>
            | undefined
    )?.["@sockethub/platform-webpush"];
    return { ...DEFAULT_LIMITS, secret: "", ...entry?.scheduledDelivery };
}

/** The longest delivery URL the `webpush` platform's `send` accepts. */
const MAX_ENDPOINT_LENGTH = 2048;
/** How often `schedule` re-reads a record that changed under it. */
const SCHEDULE_WRITE_ATTEMPTS = 3;

type ScheduleItem = {
    deliverAt: string;
    content: string;
    ttl?: number;
    urgency?: string;
    topic?: string;
};

/** Matches the `webpush` platform's default when a message sets no `ttl`. */
const DEFAULT_TTL_SECONDS = 86400;

/**
 * Submit a due message to the `webpush` platform through the normal handler
 * chain, and report what the push service answered. Anything other than a
 * delivery result (a failed job, a platform that never answers) counts as a
 * temporary failure.
 */
export function createQueueDeliver(
    handlers: Pick<MessageHandlers, "message">,
    contextUrl: string,
    timeoutMs = DELIVER_TIMEOUT_MS,
): DeliverFn {
    return (endpoint, message, ttl) =>
        new Promise((resolve) => {
            const timer = setTimeout(() => {
                log.warn("webpush platform did not answer a scheduled send");
                resolve({ status: "retry" });
            }, timeoutMs);
            handlers.message(
                {
                    "@context": buildCanonicalContext(contextUrl),
                    type: "send",
                    actor: { id: "sockethub", type: "service" },
                    target: { id: endpoint, type: "service" },
                    object: {
                        type: "push",
                        content: message.content,
                        ttl,
                        ...(message.urgency
                            ? { urgency: message.urgency }
                            : {}),
                        ...(message.topic ? { topic: message.topic } : {}),
                    },
                } as InternalActivityStream,
                (result) => {
                    clearTimeout(timer);
                    const object =
                        result && !(result instanceof Error)
                            ? (result.object as
                                  | { status?: string; retryAfter?: number }
                                  | undefined)
                            : undefined;
                    if (
                        !object ||
                        !["accepted", "gone", "retry", "rejected"].includes(
                            String(object.status),
                        )
                    ) {
                        const reason =
                            result instanceof Error
                                ? result.message
                                : String(result?.error ?? "no result");
                        log.warn(`scheduled send failed: ${reason}`);
                        resolve({ status: "retry" });
                        return;
                    }
                    resolve({
                        status: object.status as DeliveryOutcome["status"],
                        retryAfter: object.retryAfter,
                    });
                },
            );
        });
}

/**
 * The list to store for a `schedule` request. Sending the same list again
 * must change nothing, so a message whose time has passed is kept only if it
 * is still pending, and then exactly as stored, retry state included. One
 * that has been dealt with is not sent a second time.
 */
/** Identity of a scheduled message, ignoring retry bookkeeping. */
function sameMessage(a: ScheduledMessage, b: ScheduledMessage): boolean {
    return (
        a.deliverAt === b.deliverAt &&
        a.content === b.content &&
        a.ttl === b.ttl &&
        a.urgency === b.urgency &&
        a.topic === b.topic
    );
}

function merge(
    wanted: Array<ScheduledMessage>,
    pending: Array<ScheduledMessage>,
    now: number,
): Array<ScheduledMessage> {
    const waiting = [...pending];
    const messages: Array<ScheduledMessage> = [];
    for (const message of wanted) {
        if (message.deliverAt > now) {
            messages.push(message);
            continue;
        }
        const index = waiting.findIndex((stored) =>
            sameMessage(stored, message),
        );
        // Each stored message answers for one submitted item.
        if (index >= 0) messages.push(...waiting.splice(index, 1));
    }
    return messages;
}

/**
 * Take messages this pass already dealt with out of a list that replaced
 * the one it was working from. One finished message removes one stored
 * copy, so two identical reminders are not both dropped when only one
 * was sent. A retry is written onto the matching copy that is still there.
 */
function applyOutcome(
    messages: Array<ScheduledMessage>,
    finished: Array<ScheduledMessage>,
    retries: Array<ScheduledMessage>,
): Array<ScheduledMessage> {
    const pendingFinished = [...finished];
    const pendingRetries = [...retries];
    const result: Array<ScheduledMessage> = [];
    for (const stored of messages) {
        const done = pendingFinished.findIndex((item) =>
            sameMessage(stored, item),
        );
        if (done >= 0) {
            pendingFinished.splice(done, 1);
            continue;
        }
        const retry = pendingRetries.findIndex((item) =>
            sameMessage(stored, item),
        );
        if (retry >= 0) {
            result.push(pendingRetries[retry]);
            pendingRetries.splice(retry, 1);
            continue;
        }
        result.push(stored);
    }
    return result;
}

export class ScheduledDelivery {
    private timer?: ReturnType<typeof setTimeout>;
    private inFlight: Promise<void> = Promise.resolve();
    private stopped = false;
    /** `schedule` calls per client address in the current minute. */
    private readonly calls = new Map<
        string,
        { start: number; count: number }
    >();
    /**
     * Subscriptions this server could not decrypt, and when it may try them
     * again. A wrong secret would otherwise reclaim them on every poll.
     */
    private readonly unreadableUntil = new Map<string, number>();

    constructor(
        private readonly store: ScheduleStore,
        private readonly deliver: DeliverFn,
        private readonly limits: ScheduledDeliveryLimits,
        private readonly now: () => number = Date.now,
        private readonly pollIntervalMs = POLL_INTERVAL_MS,
    ) {}

    /**
     * Start polling for due messages. The first poll runs at once, so
     * anything that came due while the server was down goes out on boot.
     */
    start(): void {
        const poll = () => {
            if (this.stopped) return;
            this.inFlight = this.tick()
                .catch((err: unknown) => {
                    // Redis being down is the usual cause; the connection
                    // retries on its own and the next poll picks up.
                    log.warn(
                        `scheduled delivery poll failed: ${errorMessage(err)}`,
                    );
                })
                .then(() => {
                    if (this.stopped) return;
                    this.timer = setTimeout(poll, this.pollIntervalMs);
                    this.timer.unref?.();
                });
        };
        poll();
    }

    /**
     * Stop polling. No further send is started; one already in flight gets a
     * few seconds to finish. Whatever is cut short is still claimed, and is
     * sent by the next server run when the claim lapses.
     */
    async stop(): Promise<void> {
        this.stopped = true;
        clearTimeout(this.timer);
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
            this.inFlight,
            new Promise((resolve) => {
                timer = setTimeout(resolve, STOP_WAIT_MS);
            }),
        ]);
        clearTimeout(timer);
    }

    private overRate(clientIp: string | undefined): boolean {
        const max = this.limits.maxSchedulesPerMinute;
        if (max <= 0) return false;
        const now = this.now();
        // Bounded: entries older than the window are dropped once the map
        // grows, so a spread of addresses cannot hold memory for long.
        if (this.calls.size > 10000) {
            for (const [key, entry] of this.calls) {
                if (now - entry.start >= 60000) this.calls.delete(key);
            }
        }
        const key = clientIp ?? "";
        const entry = this.calls.get(key);
        if (!entry || now - entry.start >= 60000) {
            this.calls.set(key, { start: now, count: 1 });
            return false;
        }
        entry.count += 1;
        return entry.count > max;
    }

    /**
     * Handle a validated `schedule` message: replace the subscription's list
     * with the one given. An empty list cancels. Knowing the delivery URL is
     * the only authorization, as it is for the push service itself.
     */
    async schedule(
        msg: ActivityStream,
        clientIp?: string,
    ): Promise<ActivityStream> {
        if (this.overRate(clientIp)) {
            throw new Error(
                "too many schedule requests; try again in a minute",
            );
        }
        // The URL as it will be requested, so one subscription written two
        // ways (a default port, a fragment) is not stored as two.
        const url = new URL(String(msg.target?.id));
        url.hash = "";
        const endpoint = url.href;
        // Parsing can lengthen a URL by escaping characters. One that no
        // longer fits what `send` accepts could never be delivered.
        if (endpoint.length > MAX_ENDPOINT_LENGTH) {
            throw new Error("target is too long");
        }
        const items = (msg.object as { items: Array<ScheduleItem> }).items;
        if (items.length > this.limits.maxMessagesPerSubscription) {
            throw new Error(
                `a schedule may hold at most ${this.limits.maxMessagesPerSubscription} messages`,
            );
        }
        const now = this.now();
        const latest = now + this.limits.maxDaysAhead * 24 * 60 * 60 * 1000;
        const wanted = items.map((item): ScheduledMessage => {
            const deliverAt = Date.parse(item.deliverAt);
            if (!Number.isFinite(deliverAt) || deliverAt > latest) {
                throw new Error(
                    `deliverAt may be at most ${this.limits.maxDaysAhead} days ahead`,
                );
            }
            return {
                deliverAt,
                content: item.content,
                ttl: item.ttl ?? DEFAULT_TTL_SECONDS,
                ...(item.urgency ? { urgency: item.urgency } : {}),
                ...(item.topic ? { topic: item.topic } : {}),
            };
        });
        // The delivery URL is left out: results may be cached for replay.
        const ack = (pending: number) => {
            const result = {
                "@context": msg["@context"],
                type: SCHEDULE_ACTION,
                actor: msg.actor,
                object: { type: "schedule", pending },
            } as ActivityStream;
            if (msg.id) result.id = msg.id;
            return result;
        };
        // A send can finish while the new list is being worked out. The
        // write only goes through if the record is still the one read here;
        // otherwise read it again.
        for (let attempt = 0; attempt < SCHEDULE_WRITE_ATTEMPTS; attempt++) {
            const current = await this.store.pending(endpoint);
            // The time after the read: on a second attempt a message may
            // have come due, and been sent, since the request arrived.
            const messages = merge(wanted, current.messages, this.now());
            if (JSON.stringify(messages) === JSON.stringify(current.messages)) {
                // The same list again. Nothing is written, so a send in
                // progress keeps its claim.
                return ack(messages.length);
            }
            // A delivery URL cannot be checked until something is sent to
            // it, so made-up ones can be stored. The cap bounds what they
            // can take up.
            if (
                messages.length > 0 &&
                current.raw === null &&
                (await this.store.count()) >= this.limits.maxSubscriptions
            ) {
                throw new Error("this server is not accepting new schedules");
            }
            if (await this.store.replace(endpoint, messages, current.raw)) {
                return ack(messages.length);
            }
        }
        throw new Error("the schedule is being changed; try again");
    }

    /** Send everything that is due now. Runs on a timer; public for tests. */
    async tick(): Promise<void> {
        while (!this.stopped) {
            const now = this.now();
            const leaseUntil = now + LEASE_MS;
            const ids = await this.store.claimDue(
                now,
                LEASE_MS,
                BATCH_SIZE,
                this.unreadableIds(now),
            );
            await Promise.all(
                ids.map((id) =>
                    this.process(id, leaseUntil, now).catch((err: unknown) => {
                        // Left claimed: it comes due again when the lease ends.
                        log.warn(
                            `scheduled delivery ${id.slice(0, 8)} failed: ${errorMessage(err)}`,
                        );
                    }),
                ),
            );
            // Unreadable ids are in the skip list now, so the next claim
            // moves past them instead of taking them again.
            if (ids.length < BATCH_SIZE) return;
        }
    }

    /**
     * Subscriptions this server failed to decrypt and may not claim again
     * yet. Expired entries are dropped here, which caps the map at however
     * many are still inside the skip window.
     */
    private unreadableIds(now: number): Array<string> {
        const skip: Array<string> = [];
        for (const [id, until] of this.unreadableUntil) {
            if (until > now) skip.push(id);
            else this.unreadableUntil.delete(id);
        }
        return skip;
    }

    /** Skip `id` until the lease would have ended, then try once more. */
    private rememberUnreadable(id: string, now: number): void {
        this.unreadableUntil.set(id, now + LEASE_MS);
    }

    private async process(
        id: string,
        leaseUntil: number,
        claimedAt: number,
    ): Promise<void> {
        const found = await this.store.loadOutcome(id);
        if (found.kind === "missing") return;
        if (found.kind === "unreadable") {
            // The record stays. Holding the claim would keep every server
            // that has the right secret from sending it until the lease
            // ended, and this one would take it again.
            this.rememberUnreadable(id, claimedAt);
            log.warn(
                `scheduled delivery ${id.slice(0, 8)} cannot be read with this server's secret; releasing the claim`,
            );
            await this.store.releaseClaim(id, leaseUntil, claimedAt);
            return;
        }
        const loaded = found.loaded;
        const started = this.now();
        const remaining: Array<ScheduledMessage> = [];
        // Messages this pass has already settled. A client can replace the
        // list while a send is in flight, and that write keeps a due message
        // it still sees pending. These have to be taken back out, or the
        // next poll sends it again.
        const finished: Array<ScheduledMessage> = [];
        const retries: Array<ScheduledMessage> = [];
        for (const message of loaded.record.messages) {
            if (nextAttempt(message) > this.now()) {
                remaining.push(message);
                continue;
            }
            if (!(await this.store.unchanged(id, loaded))) {
                // The app replaced or cancelled this list while an earlier
                // message was being sent. The new list has its own wake-up
                // for whatever it still contains.
                await this.commitOutcome(id, finished, retries);
                return;
            }
            // Everything below is decided on the time after that read, as
            // close to the send as this process gets.
            const now = this.now();
            const window =
                message.ttl > 0 ? message.ttl : ZERO_TTL_LATE_SECONDS;
            const expires = message.deliverAt + window * 1000;
            if (now > expires) {
                // Too late to be worth showing, e.g. after a long outage.
                finished.push(message);
                continue;
            }
            if (this.stopped || now - started > LEASE_MS / 2) {
                // Shutting down, or close to the end of the claim: leave
                // the rest for the next poll, which claims it afresh.
                remaining.push(message);
                continue;
            }
            const late = Math.max(
                0,
                Math.floor((now - message.deliverAt) / 1000),
            );
            const outcome = await this.deliver(
                loaded.record.endpoint,
                message,
                // The push service gets only what is left of the ttl, or a
                // late message could be held for up to twice as long.
                Math.max(0, message.ttl - late),
            );
            if (outcome.status === "gone") {
                // The subscription no longer exists; nothing can reach it.
                await this.erase(id, loaded);
                log.debug(
                    `subscription ${id.slice(0, 8)} is gone; schedule removed`,
                );
                return;
            }
            if (outcome.status !== "retry") {
                // Sent, or refused for good. Either way it is finished.
                finished.push(message);
                continue;
            }
            const attempts = (message.attempts ?? 0) + 1;
            const retryAt =
                this.now() +
                Math.max(
                    (outcome.retryAfter ?? 0) * 1000,
                    Math.min(
                        FIRST_RETRY_MS * 2 ** (attempts - 1),
                        MAX_RETRY_MS,
                    ),
                );
            if (retryAt <= expires) {
                const updated = { ...message, attempts, retryAt };
                remaining.push(updated);
                retries.push(updated);
            } else {
                finished.push(message);
            }
        }
        if (!(await this.store.save(id, loaded, remaining))) {
            await this.commitOutcome(id, finished, retries);
        }
    }

    /**
     * The record was replaced while this pass was sending. Remove messages
     * already delivered or dropped, and keep a retry on the copy the new
     * list still has. Anything else in the new list is the client's.
     */
    private async commitOutcome(
        id: string,
        finished: Array<ScheduledMessage>,
        retries: Array<ScheduledMessage>,
    ): Promise<void> {
        if (finished.length === 0 && retries.length === 0) return;
        for (let attempt = 0; attempt < SCHEDULE_WRITE_ATTEMPTS; attempt++) {
            const found = await this.store.loadOutcome(id);
            if (found.kind !== "ready") return;
            const loaded = found.loaded;
            const messages = applyOutcome(
                loaded.record.messages,
                finished,
                retries,
            );
            if (
                JSON.stringify(messages) ===
                JSON.stringify(loaded.record.messages)
            ) {
                return;
            }
            if (await this.store.save(id, loaded, messages)) return;
        }
        log.warn(
            `scheduled delivery ${id.slice(0, 8)} changed during send; a delivered message may be sent again`,
        );
    }

    /**
     * Delete a schedule whose subscription is gone. A client can write a new
     * list while that answer is in flight; the endpoint is dead either way,
     * so the replacement is removed too.
     */
    private async erase(id: string, loaded: LoadedSchedule): Promise<void> {
        let current: LoadedSchedule | undefined = loaded;
        for (
            let attempt = 0;
            attempt < SCHEDULE_WRITE_ATTEMPTS && current;
            attempt++
        ) {
            if (await this.store.save(id, current, [])) return;
            const found = await this.store.loadOutcome(id);
            current = found.kind === "ready" ? found.loaded : undefined;
        }
        if (current) {
            log.warn(
                `scheduled delivery ${id.slice(0, 8)} is gone but its schedule could not be removed`,
            );
        }
    }
}
