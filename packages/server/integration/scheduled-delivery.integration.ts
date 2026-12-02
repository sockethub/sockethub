import { afterAll, describe, expect, it } from "bun:test";
import {
    SCHEDULE_DUE_KEY,
    SCHEDULE_LEASE_KEY,
    ScheduleStore,
    scheduleRecordKey,
} from "@sockethub/data-layer";
import Redis from "ioredis";

import {
    DEFAULT_LIMITS,
    ScheduledDelivery,
} from "../src/scheduled-delivery.js";

const REDIS_HOST = process.env.REDIS_HOST || "localhost";
// Its own database, as in the data-layer schedule store tests.
const REDIS_URL = `redis://${REDIS_HOST}:6379/15`;
const ENDPOINT = "https://web.push.apple.com/delivery-integration";

describe("ScheduledDelivery with a Redis schedule store", () => {
    const redis = new Redis(REDIS_URL);
    const store = new ScheduleStore(
        redis,
        "integration-test-secret-0123456789abcdef",
    );
    const id = store.idFor(ENDPOINT);

    afterAll(async () => {
        await redis.del(scheduleRecordKey(id));
        await redis.zrem(SCHEDULE_DUE_KEY, id);
        await redis.hdel(SCHEDULE_LEASE_KEY, id);
        redis.disconnect();
    });

    it("ends its claim when the client replaced the list mid-send", async () => {
        await store.replace(
            ENDPOINT,
            [{ deliverAt: Date.now() - 1000, content: "AAAA", ttl: 0 }],
            null,
        );
        let finish!: () => void;
        const sending = new Promise<void>((resolve) => {
            finish = resolve;
        });
        let started!: () => void;
        const inSend = new Promise<void>((resolve) => {
            started = resolve;
        });
        const scheduler = new ScheduledDelivery(
            store,
            async () => {
                started();
                await sending;
                return { status: "accepted" };
            },
            DEFAULT_LIMITS,
        );
        const tick = scheduler.tick();
        await inSend;

        // The app cancels the message being sent and adds one due soon.
        const soon = Date.now() + 10_000;
        const current = await store.pending(ENDPOINT);
        expect(
            await store.replace(
                ENDPOINT,
                [{ deliverAt: soon, content: "BBBB", ttl: 0 }],
                current.raw,
            ),
        ).toBe(true);
        finish();
        await tick;

        // Held until the lease ended, the new message would be past its
        // late window and dropped.
        expect(Number(await redis.zscore(SCHEDULE_DUE_KEY, id))).toBe(soon);
        expect(await redis.hget(SCHEDULE_LEASE_KEY, id)).toBeNull();
    });
});
