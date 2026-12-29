/**
 * Run directly against the Compose fixture with bun run docker:start:xmpp
 * followed by bun run integration:xmpp-mam. No Sockethub server is needed.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type {
    ActivityActor,
    ActivityObject,
    ActivityStream,
    PlatformCallback,
} from "@sockethub/schemas";
import { type XmppClientInstance, type XmppElement, xml } from "@xmpp/client";
import XMPP, {
    type XmppMamQueryObject,
} from "../packages/platform-xmpp/src/index.js";

const domain = process.env.XMPP_DOMAIN || "mam.test";
const host = process.env.XMPP_HOST || "localhost";
const port = Number(process.env.XMPP_PORT || 5222);
const password = process.env.XMPP_PASS || randomUUID();
const accounts: string[] = [];
const platforms: { xp: XMPP; client: Client | undefined }[] = [];

// Only the integration harness needs access to these xmpp.js controls.
type Client = XmppClientInstance & {
    socket: { socket: { destroy(): void } };
    reconnect: { stop(): void };
    disconnect(): Promise<void>;
    streamManagement: {
        enabled: boolean;
        id: string;
        on(event: "resumed", listener: () => void): void;
    };
    iqCaller: {
        set(
            element: XmppElement,
            to: undefined,
            timeout: number,
        ): Promise<void>;
    };
};

function prosodyctl(command: "register" | "unregister", user: string) {
    execFileSync(
        "docker",
        [
            "compose",
            "exec",
            "-T",
            "prosody",
            "prosodyctl",
            command,
            user,
            domain,
        ],
        {
            input: command === "register" ? `${password}\n${password}\n` : "",
            timeout: 10000,
        },
    );
}

function account() {
    const user = `mam-${randomUUID()}`;
    // The command can time out after Prosody has created the account.
    accounts.push(user);
    prosodyctl("register", user);
    return user;
}

afterEach(async () => {
    const closed = await Promise.allSettled(
        platforms.splice(0).map(async ({ xp, client }) => {
            // cleanup() starts stop() without waiting for the stream to close.
            try {
                client?.reconnect.stop();
                await client?.stop();
            } finally {
                xp.__client = undefined;
                xp.cleanup(() => {});
            }
        }),
    );
    const removed = await Promise.allSettled(
        accounts.splice(0).map(async (user) => prosodyctl("unregister", user)),
    );
    for (const result of [...closed, ...removed]) {
        if (result.status === "rejected") throw result.reason;
    }
}, 30000);

function room(): ActivityActor {
    return {
        id: process.env.XMPP_ROOM || `mam-${randomUUID()}@conference.prosody`,
        type: "room",
    };
}

function call(run: (done: PlatformCallback) => void) {
    return new Promise<void>((resolve, reject) =>
        run((err) => (err ? reject(new Error(String(err))) : resolve())),
    );
}

async function waitFor<T>(label: string, read: () => T | undefined) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        const value = read();
        if (value !== undefined) return value;
        await Bun.sleep(20);
    }
    throw new Error(`Timed out waiting for ${label}`);
}

async function connect(user = process.env.XMPP_USER || account()) {
    const bare = { id: `${user}@${domain}`, type: "person" };
    const resource = randomUUID();
    const actor = { ...bare, id: `${bare.id}/${resource}`, name: resource };
    const received: ActivityStream[] = [];
    const xp = new XMPP({
        id: actor.id,
        log: {
            debug() {},
            error: console.error,
            warn: console.warn,
            info() {},
        },
        sendToClient: (msg) => received.push(msg),
        updateActor: async () => {},
    });
    xp.config.allowPrivateAddresses = true;
    const base = { "@context": [] as string[], actor };
    const connecting = call((done) =>
        xp.connect(
            { ...base, type: "connect" },
            {
                ...base,
                type: "credentials",
                object: {
                    type: "credentials",
                    userAddress: bare.id,
                    password,
                    resource,
                    server: host,
                    port,
                },
            },
            done,
        ),
    );
    // connect() creates the client synchronously but clears it if start() rejects.
    const client = xp.__client as Client | undefined;
    platforms.push({ xp, client });
    await connecting;
    if (!client) throw new Error("XMPP connected without a client");
    const sm = client.streamManagement;
    // xmpp.js reports online at bind time, before <enabled/> arrives.
    const negotiated = () =>
        waitFor(
            "resumable XEP-0198 stream",
            () => (sm.enabled && sm.id) || undefined,
        );
    await negotiated();

    const joins: string[] = [];
    client.on("send", (element: unknown) => {
        const stanza = element as XmppElement;
        if (
            stanza.is("presence") &&
            stanza.getChild("x", "http://jabber.org/protocol/muc")
        ) {
            joins.push(stanza.attrs.to);
        }
    });
    const online = () =>
        received.filter(
            (m) => m.type === "connect" && m.object?.status === "online",
        );
    const messages = () => received.filter((m) => m.type === "send");
    const live = (content: string) =>
        waitFor(`live message ${content}`, () =>
            messages().find(
                (m) => m.object?.content === content && !m.object["xmpp:mam"],
            ),
        );
    function action(
        type: "join" | "send" | "update" | "query",
        object: ActivityObject,
        target?: ActivityActor,
    ) {
        return call((done) =>
            xp[type]({ ...base, type, object, target }, done),
        );
    }
    async function page(
        target: ActivityActor,
        options: Partial<XmppMamQueryObject>,
    ) {
        const queryId = randomUUID();
        const start = received.length;
        await action("query", { type: "mam", queryId, ...options }, target);
        const fin = await waitFor("MAM completion", () =>
            received
                .slice(start)
                .find(
                    (m) =>
                        m.type === "query" &&
                        m.object?.type === "mam" &&
                        m.object.queryId === queryId,
                ),
        );
        expect(fin.error).toBeUndefined();
        expect(fin.object?.stable).toBe(true);
        const items = received.slice(start).filter((m) => m.type === "send");
        for (const item of items) {
            expect(item.object?.["xmpp:mam"]).toEqual({ queryId });
            expect(item.target).toEqual(target);
        }
        return { items, fin: fin.object };
    }
    async function freshSession(whileAway?: () => Promise<void>) {
        const previous = sm.id;
        // Close the XML stream cleanly, invalidating the token on Prosody.
        // Unlike stop(), disconnect() leaves automatic reconnect armed.
        await client.disconnect();
        await whileAway?.();
        await waitFor("fresh-session notification", () => online()[0]);
        expect(await negotiated()).not.toBe(previous);
        expect(online()).toHaveLength(1);
    }
    return {
        bare,
        actor,
        user,
        client,
        messages,
        online,
        joins,
        live,
        page,
        freshSession,
        join: (target: ActivityActor) =>
            action("join", { type: "join", history: false }, target),
        send: (target: ActivityActor, content: string) =>
            action(
                "send",
                { type: "message", id: randomUUID(), content },
                target,
            ),
        available: () =>
            action("update", { type: "presence", presence: "online" }),
    };
}

function stanzaId(m: ActivityStream) {
    const id = m.object?.["xmpp:stanza-id"];
    expect(id).toBeString();
    expect(id).toBeTruthy();
    return id as string;
}

describe("Prosody XEP-0313 archives", () => {
    for (const kind of ["room", "direct"]) {
        it(`pages ${kind} messages with the same IDs as live delivery`, async () => {
            const reader = await connect();
            const sender = kind === "room" ? reader : await connect(account());
            const target = kind === "room" ? room() : sender.bare;
            if (kind === "room") await reader.join(target);
            else await reader.available();
            const ids: string[] = [];
            for (const content of ["first", "second"]) {
                await sender.send(
                    kind === "room" ? target : reader.actor,
                    content,
                );
                ids.push(stanzaId(await reader.live(content)));
            }
            expect(ids[0]).not.toBe(ids[1]);
            const latest = await reader.page(target, { max: 1, before: true });
            expect(latest.fin).toMatchObject({
                complete: false,
                first: ids[1],
                last: ids[1],
            });
            expect(latest.items.map(stanzaId)).toEqual([ids[1]]);
            expect(latest.items[0].object?.content).toBe("second");
            const older = await reader.page(target, { max: 1, before: ids[1] });
            expect(older.fin).toMatchObject({
                complete: true,
                first: ids[0],
                last: ids[0],
            });
            expect(older.items.map(stanzaId)).toEqual([ids[0]]);
            expect(older.items[0].object?.content).toBe("first");
        }, 30000);
    }
});

describe("Prosody XEP-0198 recovery", () => {
    it("resumes a broken transport without a fresh session or another join", async () => {
        const reader = await connect();
        const target = room();
        await reader.join(target);
        const sm = reader.client.streamManagement;
        const previous = sm.id;
        let resumed = 0;
        sm.on("resumed", () => resumed++);
        reader.client.socket.socket.destroy();
        await waitFor("XEP-0198 resumed", () => resumed || undefined);
        expect(sm.enabled).toBe(true);
        expect(sm.id).toBe(previous);
        await reader.send(target, "still joined");
        await reader.live("still joined");
        expect(reader.online()).toHaveLength(0);
        expect(reader.joins).toEqual([`${target.id}/${reader.actor.name}`]);
        expect(reader.messages()).toHaveLength(1);
    }, 30000);

    it("announces a fresh session once and lets the app rejoin and catch up once", async () => {
        const reader = await connect();
        const peer = await connect(account());
        const target = room();
        await peer.join(target);
        await reader.join(target);
        await peer.send(target, "before");
        const cursor = stanzaId(await reader.live("before"));
        await reader.freshSession(() => peer.send(target, "missed"));
        expect(reader.joins).toHaveLength(1);
        const missed = stanzaId(await peer.live("missed"));
        await reader.join(target);
        const page = await reader.page(target, { after: cursor });
        expect(page.items.map(stanzaId)).toEqual([missed]);
        await peer.send(target, "after");
        await reader.live("after");
        expect(reader.messages().map((m) => m.object?.content)).toEqual([
            "before",
            "missed",
            "after",
        ]);
        expect(reader.online()).toHaveLength(1);
        expect(reader.joins).toHaveLength(2);
    }, 30000);
});

// #1460 should switch this single scenario to the platform's update action,
// xmpp:carbon activities and automatic re-enable when that API lands.
it("Prosody XEP-0280 (wire only until #1460): opt in, disable and re-enable on a fresh session", async () => {
    const observer = await connect();
    const device = await connect(observer.user);
    const peer = await connect(account());
    const ns = "urn:xmpp:carbons:2";
    const toggle = (name: "enable" | "disable") =>
        observer.client.iqCaller.set(xml(name, { xmlns: ns }), undefined, 5000);
    const copies: string[] = [];
    observer.client.on("stanza", (element: unknown) => {
        const stanza = element as XmppElement;
        for (const direction of ["sent", "received"]) {
            const copy = stanza.getChild(direction, ns);
            if (!copy) continue;
            const inner = copy
                .getChild("forwarded", "urn:xmpp:forward:0")
                ?.getChild("message");
            copies.push(`${direction}:${inner?.getChildText("body")}`);
        }
    });

    async function exchange(phase: string, enabled: boolean) {
        await device.send(peer.actor, `out-${phase}`);
        await peer.live(`out-${phase}`);
        await peer.send(device.actor, `in-${phase}`);
        await device.live(`in-${phase}`);
        // Wait for a later message on the same stream before asserting
        // which copies arrived, including when we expect none.
        await peer.send(observer.actor, phase);
        await observer.live(phase);
        expect(copies.splice(0)).toEqual(
            enabled ? [`sent:out-${phase}`, `received:in-${phase}`] : [],
        );
    }

    await exchange("default", false);
    await toggle("enable");
    await exchange("enabled", true);
    await toggle("disable");
    await exchange("disabled", false);
    await toggle("enable");
    await exchange("before-reconnect", true);
    await observer.freshSession();
    await exchange("reset", false);
    await toggle("enable");
    await exchange("re-enabled", true);
}, 30000);
