import { describe, expect, it, mock } from "bun:test";
import { EventEmitter, once } from "node:events";
import type { ActivityStream, PlatformCallback, PlatformSession } from "@sockethub/schemas";
import type { FetchMessageObject, FetchQueryObject, ImapFlow, ImapFlowOptions, MessageStructureObject, SearchObject } from "imapflow";
import type { Transporter } from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport/index.js";
import Email, { attachmentMetadata, matchesAddresses } from "./index.js";
import { mailHost } from "./net.js";
import type { EmailCredentials } from "./types.js";

const actor = { id: "me@example.com", type: "person" };
const credentials: EmailCredentials = {
    "@context": [], type: "credentials", actor,
    object: { type: "credentials", from: actor.id,
        imap: { host: "8.8.8.8", username: actor.id, password: "test-password" },
        smtp: { host: "8.8.8.8", username: actor.id, token: "test-token" } },
};
function job(type: string, object?: Record<string, unknown>): ActivityStream {
    return { "@context": [], type, actor, ...(object ? { object: { type: "message", ...object } } : {}) };
}
function call(invoke: (done: PlatformCallback) => void): Promise<ActivityStream> {
    return new Promise((resolve, reject) => invoke((error, result) => error ? reject(error) : resolve(result as ActivityStream)));
}
const tick = () => new Promise(resolve => setImmediate(resolve));
function setup() {
    const messages = new Map<number, Partial<FetchMessageObject>>();
    const mailboxes = new Map([ ["INBOX", { uidValidity: 7n, uidNext: 1 }], ["Orders", { uidValidity: 8n, uidNext: 1 }] ]);
    const client = Object.assign(new EventEmitter(), {
        usable: true, mailbox: mailboxes.get("INBOX")!,
        connect: mock(async () => {}), close: mock(() => {}),
        mailboxOpen: mock(async (folder: string) => {
            const mailbox = mailboxes.get(folder);
            if (!mailbox) throw new Error("no such mailbox");
            client.mailbox = mailbox;
            return mailbox;
        }),
        getMailboxLock: mock(async (folder: string) => {
            await client.mailboxOpen(folder);
            return { release: mock(() => {}) };
        }),
        search: mock(async (query: SearchObject) => {
            const [start, end = start] = String(query.uid).split(":").map(Number);
            return [...messages.keys()].filter(uid => uid >= start && uid <= end);
        }),
        fetchOne: mock(async (uid: number, query: FetchQueryObject) => {
            const message = messages.get(uid);
            if (!message || !query.bodyParts) return message ?? false;
            const bodyParts = new Map<string, Buffer>();
            for (const { key, start, maxLength } of query.bodyParts as { key: string; start: number; maxLength: number }[]) {
                const data = message.bodyParts?.get(key);
                if (data) bodyParts.set(key, data.subarray(start, start + maxLength));
            }
            return { uid, bodyParts };
        }),
        // Answers like fetchOne, so a test that replaces fetchOne affects both.
        fetch: mock(async function* (range: string, query: FetchQueryObject, _options: { uid: boolean }): AsyncGenerator<Partial<FetchMessageObject>> {
            for (const uid of range.split(",").map(Number)) {
                const message = await client.fetchOne.getMockImplementation()!(uid, query);
                if (message) yield { uid, ...message };
            }
        }),
        list: mock(async () => [
            { path: "INBOX", pathAsListed: "INBOX", delimiter: "/", flags: new Set(["\\HasNoChildren"]) },
            { path: "Archive", pathAsListed: "Archive", delimiter: "/", flags: new Set(["\\NoSelect"]) },
            { path: "Archive/Café", pathAsListed: "Archive/Caf&AOk-", delimiter: "/", flags: new Set<string>() },
            { path: "Gone", pathAsListed: "Gone", delimiter: "/", flags: new Set(["\\NonExistent"]) },
            { path: "Flat", pathAsListed: "Flat", delimiter: null, flags: new Set<string>() },
            { path: "Shared", pathAsListed: "/Shared", delimiter: "/", flags: new Set<string>() },
        ]),
        status: mock(async (folder: string) => ({ ...mailboxes.get(folder) })),
    });
    const sendMail = mock(async (_options: unknown) => ({ messageId: "<sent@example.com>", accepted: ["friend@example.com"], rejected: ["bad@example.com"] }));
    const transport = { sendMail, close: mock(() => {}) };
    let imapOptions: ImapFlowOptions | undefined;
    let smtpOptions: SMTPTransport.Options | undefined;
    const sent: ActivityStream[] = [];
    const output = new EventEmitter();
    const session: PlatformSession = {
        log: { debug() {}, info() {}, warn() {}, error() {} },
        sendToClient: message => { sent.push(message); output.emit(message.type, message); }, updateActor: async () => {},
    };
    const platform = new Email(session, {
        imap: options => { imapOptions = options; return client as unknown as ImapFlow; },
        smtp: options => { smtpOptions = options; return transport as unknown as Transporter<SMTPTransport.SentMessageInfo>; },
    });
    function add(uid: number, from = "friend@example.com", to = actor.id, content = "Hello") {
        const body = Buffer.from(content);
        messages.set(uid, { uid, headers: Buffer.from("\r\n"),
            bodyStructure: { type: "text/plain", parameters: { charset: "utf-8" }, size: body.length },
            bodyParts: new Map([["1", body]]),
            envelope: { from: [{ address: from }], to: [{ address: to }], subject: "Test", messageId: `<${uid}@example.com>` } });
        client.mailbox.uidNext = uid + 1;
    }
    function addParts(uid: number, bodyStructure: MessageStructureObject, parts: Record<string, string | Buffer>) {
        add(uid);
        Object.assign(messages.get(uid)!, { bodyStructure, bodyParts: new Map(Object.entries(parts).map(([key, data]) => [key, Buffer.from(data as string)])) });
    }
    const partsOf = (query: FetchQueryObject) => (query.bodyParts ?? []) as { key: string; start: number; maxLength: number }[];
    const fetchedParts = () => [
        ...client.fetch.mock.calls.flatMap(([range, query]) => range.split(",").flatMap(() => partsOf(query))),
        ...client.fetchOne.mock.calls.flatMap(([, query]) => partsOf(query)),
    ];
    /** Every FETCH command as the UIDs and the parts it named; no parts means metadata. */
    const commands = () => [
        ...client.fetch.mock.calls.map(([range, query]) => [range, partsOf(query).map(({ key }) => key).join()]),
        ...client.fetchOne.mock.calls.map(([uid, query]) => [`${uid}`, partsOf(query).map(({ key }) => key).join()]),
    ];
    async function fetchObjects() {
        await call(done => platform.connect(job("connect"), credentials, done));
        const result = await call(done => platform.fetch(job("fetch"), done)) as ActivityStream & { items: ActivityStream[] };
        return result.items.map(item => item.object as Record<string, unknown>);
    }
    return { platform, client, messages, mailboxes, transport, sent, output, add, addParts, fetchedParts, commands, fetchObjects, get imapOptions() { return imapOptions; }, get smtpOptions() { return smtpOptions; } };
}

describe("email platform", () => {
    it("matches exact parsed addresses with explicit any/all semantics", () => {
        const envelope = { from: [{ address: "Friend@example.com" }], to: [{ address: actor.id }] };
        expect(matchesAddresses(envelope, { from: ["friend@example.com"] })).toBeTrue();
        expect(matchesAddresses(envelope, { from: ["end@example.com"] })).toBeFalse();
        expect(matchesAddresses(envelope, { from: ["other@example.com"], to: [actor.id] })).toBeTrue();
        expect(matchesAddresses(envelope, { from: ["other@example.com"], to: [actor.id], match: "all" })).toBeFalse();
    });
    it("lists nested and named inline attachments without exposing content", () => {
        expect(attachmentMetadata({ type: "multipart/mixed", childNodes: [
            { type: "text/plain" },
            { type: "multipart/related", childNodes: [
                { type: "image/png", disposition: "inline", parameters: { name: "logo.png" } },
                { type: "application/pdf", disposition: "attachment", dispositionParameters: { filename: "résumé.pdf" } },
                { type: "application/octet-stream", disposition: "attachment" },
            ] },
        ] })).toEqual([
            { filename: "logo.png", contentType: "image/png" },
            { filename: "résumé.pdf", contentType: "application/pdf" },
            { contentType: "application/octet-stream" },
        ]);
        expect(attachmentMetadata()).toEqual([]);
    });
    it("preserves References and the sender name on received messages", async () => {
        const s = setup();
        await call(done => s.platform.connect(job("connect"), credentials, done));
        s.add(1);
        const message = s.messages.get(1)!;
        message.envelope!.from![0].name = "Friend Example";
        message.headers = Buffer.from("References: <root@example.com>\r\n <parent@example.com>\r\n\r\n");
        const result = await call(done => s.platform.fetch(job("fetch"), done)) as ActivityStream & { items: ActivityStream[] };
        expect(result.items[0].object?.references).toEqual(["<root@example.com>", "<parent@example.com>"]);
        expect(result.items[0].actor.name).toBe("Friend Example");
    });
    it("preserves reference and attachment metadata when no body can be returned", async () => {
        const s = setup();
        await call(done => s.platform.connect(job("connect"), credentials, done));
        s.add(1);
        const message = s.messages.get(1)!;
        message.headers = Buffer.from("References: <root@example.com>\r\n\r\n");
        message.bodyStructure = { type: "application/pdf", disposition: "attachment", dispositionParameters: { filename: "report.pdf" } };
        const result = await call(done => s.platform.fetch(job("fetch"), done)) as ActivityStream & { items: ActivityStream[] };
        expect(result.items[0].object).toMatchObject({ bodyOmitted: true, bodyTruncated: false, content: "", references: ["<root@example.com>"], attachments: [{ filename: "report.pdf", contentType: "application/pdf" }] });
        expect(s.client.fetchOne).toHaveBeenCalledTimes(1);
        expect(s.client.fetchOne).toHaveBeenCalledWith(1, { envelope: true, bodyStructure: true, headers: ["references"] }, { uid: true });
    });
    it("uses the ActivityStreams actor name when sending", async () => {
        const s = setup();
        const request = { ...job("send", { to: ["friend@example.com"], content: "Hi" }), actor: { ...actor, name: "Doe, Jane" } };
        await call(done => s.platform.send(request as never, credentials, done));
        expect(s.transport.sendMail.mock.calls[0][0]).toMatchObject({ from: { address: actor.id, name: "Doe, Jane" } });
    });
    it("connects once, requires TLS, and closes resources", async () => {
        const s = setup();
        await Promise.all([call(done => s.platform.connect(job("connect"), credentials, done)), call(done => s.platform.connect(job("connect"), credentials, done))]);
        expect(s.client.connect).toHaveBeenCalledTimes(1);
        expect(s.platform.isInitialized()).toBeTrue();
        expect(s.platform.config.shareConnections).toBeFalse();
        expect(s.platform.config.retryStalledJobs).toBeFalse();
        expect(s.imapOptions?.logger).toBeFalse();
        expect(s.imapOptions?.autoIdleDelay).toBe(500);
        expect(s.imapOptions?.tls?.rejectUnauthorized).toBeTrue();
        await call(done => s.platform.disconnect(job("disconnect"), done));
        expect(s.client.close).toHaveBeenCalledTimes(1);
        expect(s.platform.isInitialized()).toBeFalse();
    });
    it("propagates connection failure without exposing provider errors", async () => {
        const s = setup();
        s.client.connect.mockImplementation(async () => { throw new Error("secret provider error"); });
        await expect(call(done => s.platform.connect(job("connect"), credentials, done))).rejects.toThrow("email:connect-failed");
        expect(s.client.close).toHaveBeenCalledTimes(1);
        expect(s.platform.isInitialized()).toBeFalse();
    });
    it("requires STARTTLS when implicit TLS is disabled", async () => {
        const s = setup();
        await call(done => s.platform.connect(job("connect"), { ...credentials, object: { ...credentials.object, imap: { ...credentials.object.imap!, secure: false } } }, done));
        expect(s.imapOptions?.doSTARTTLS).toBeTrue();
    });
    it("fetches filtered bodies and resumes without repeating messages", async () => {
        const s = setup();
        await call(done => s.platform.connect(job("connect"), credentials, done));
        s.add(1, "other@example.com"); s.add(2); s.add(3);
        const first = await call(done => s.platform.fetch(job("fetch", { from: ["friend@example.com"], limit: 1 }), done)) as ActivityStream & { items: ActivityStream[]; cursors: unknown; hasMore: boolean };
        expect(first.items).toHaveLength(1);
        expect(first.items[0].object?.uid).toBe(2);
        expect(first.items[0].object?.content).toBe("Hello");
        expect(first.hasMore).toBeTrue();
        const next = await call(done => s.platform.fetch(job("fetch", { cursors: first.cursors }), done)) as typeof first;
        expect(next.items).toHaveLength(1);
        expect(next.items[0].object?.uid).toBe(3);
        expect(next.hasMore).toBeFalse();
    });
    it("fetches specified folders and rejects stale mailbox cursors", async () => {
        const s = setup();
        await call(done => s.platform.connect(job("connect"), credentials, done));
        const result = await call(done => s.platform.fetch(job("fetch", { folders: ["INBOX", "Orders"] }), done));
        expect(result.type).toBe("collection");
        expect(s.client.mailboxOpen.mock.calls.map(call => call[0])).toEqual(["INBOX", "Orders"]);
        await expect(call(done => s.platform.fetch(job("fetch", { cursors: { INBOX: { uidValidity: "6", uid: 1 } } }), done))).rejects.toThrow("email:cursor-invalid");
    });
    it("lists folders without selecting one or disturbing a watch", async () => {
        const s = setup();
        await call(done => s.platform.connect(job("connect"), credentials, done));
        await call(done => s.platform.watch(job("watch"), done));
        await tick();
        const opened = s.client.mailboxOpen.mock.calls.length;
        const sent = s.sent.length;
        const result = await call(done => s.platform["list-folders"](job("list-folders"), done)) as ActivityStream & { items: unknown };
        expect(result.type).toBe("collection");
        expect(result.items).toEqual([
            { type: "folder", path: "INBOX", delimiter: "/", selectable: true },
            { type: "folder", path: "Archive", delimiter: "/", selectable: false },
            { type: "folder", path: "Archive/Café", delimiter: "/", selectable: true },
            { type: "folder", path: "Gone", delimiter: "/", selectable: false },
            { type: "folder", path: "Flat", delimiter: null, selectable: true },
            { type: "folder", path: "/Shared", delimiter: "/", selectable: true },
        ]);
        await tick();
        expect(s.client.mailboxOpen).toHaveBeenCalledTimes(opened);
        expect(s.client.fetchOne).not.toHaveBeenCalled();
        expect(s.sent).toHaveLength(sent);
        const incoming = once(s.output, "post");
        s.add(1); s.client.emit("exists");
        expect((await incoming)[0].object?.uid).toBe(1);
    });
    it("reports a failed folder listing and requires an IMAP connection", async () => {
        const s = setup();
        await expect(call(done => s.platform["list-folders"](job("list-folders"), done))).rejects.toThrow("email:imap-not-connected");
        await call(done => s.platform.connect(job("connect"), credentials, done));
        s.client.list.mockImplementation(async () => { throw new Error("secret provider error"); });
        await expect(call(done => s.platform["list-folders"](job("list-folders"), done))).rejects.toThrow("email:list-folders-failed");
    });
    it("paginates mailbox names that collide with Object prototype properties", async () => {
        const s = setup();
        s.mailboxes.set("__proto__", { uidValidity: 11n, uidNext: 1 });
        s.mailboxes.set("constructor", { uidValidity: 12n, uidNext: 1 });
        await call(done => s.platform.connect(job("connect"), credentials, done));
        const result = await call(done => s.platform.fetch(job("fetch", { folders: ["__proto__", "constructor"], cursors: {} }), done)) as ActivityStream & { cursors: unknown };
        const cursors = JSON.parse(JSON.stringify(result.cursors));
        expect(Object.keys(cursors)).toEqual(["__proto__", "constructor"]);
        expect(cursors.__proto__).toEqual({ uidValidity: "11", uid: 0 });
        expect(cursors.constructor).toEqual({ uidValidity: "12", uid: 0 });
        const next = await call(done => s.platform.fetch(job("fetch", { folders: ["__proto__", "constructor"], cursors }), done));
        expect(next.type).toBe("collection");
    });
    it("fetches arrivals even when the selected mailbox has a stale UIDNEXT", async () => {
        const s = setup();
        await call(done => s.platform.connect(job("connect"), credentials, done));
        s.add(1);
        s.client.mailbox = { uidValidity: 7n, uidNext: 1 };
        s.client.getMailboxLock.mockImplementation(async () => ({ release: mock(() => {}) }));
        const result = await call(done => s.platform.fetch(job("fetch"), done)) as ActivityStream & { items: ActivityStream[] };
        expect(result.items.map(item => item.object?.uid)).toEqual([1]);
        expect(s.client.status).toHaveBeenCalledWith("INBOX", { uidNext: true, uidValidity: true });
    });
    it("rejects changed UIDVALIDITY even when the selected mailbox cache is unchanged", async () => {
        const s = setup();
        await call(done => s.platform.connect(job("connect"), credentials, done));
        s.mailboxes.set("INBOX", { uidValidity: 9n, uidNext: 1 });
        s.client.getMailboxLock.mockImplementation(async () => ({ release: mock(() => {}) }));
        await expect(call(done => s.platform.fetch(job("fetch", { cursors: { INBOX: { uidValidity: "7", uid: 0 } } }), done))).rejects.toThrow("email:cursor-invalid");
    });
    const pdf = { type: "application/pdf", encoding: "base64", size: 280000, disposition: "attachment", dispositionParameters: { filename: "invoice.pdf" } };
    const plain = (extra = {}) => ({ type: "text/plain", parameters: { charset: "utf-8" }, ...extra });
    const html = (extra = {}) => ({ type: "text/html", parameters: { charset: "utf-8" }, ...extra });
    it("returns a short body without fetching its large attachment, on fetch and watch", async () => {
        const s = setup();
        const structure = { type: "multipart/mixed", childNodes: [plain({ size: 18 }), pdf] };
        s.addParts(1, structure, { "1": "Invoice due Friday" });
        const [message] = await s.fetchObjects();
        const expected = { content: "Invoice due Friday", bodyOmitted: false, bodyTruncated: false, attachments: [{ filename: "invoice.pdf", contentType: "application/pdf" }] };
        expect(message).toMatchObject(expected);
        await call(done => s.platform.watch(job("watch"), done));
        const incoming = once(s.output, "post");
        s.addParts(2, structure, { "1": "Invoice due Friday" });
        s.client.emit("exists");
        expect((await incoming)[0].object).toMatchObject(expected);
        expect(s.fetchedParts().map(({ key }) => key)).toEqual(["1", "1"]);
    });
    it("returns HTML-only mail without fetching embedded images", async () => {
        const s = setup();
        s.addParts(1, { type: "multipart/related", childNodes: [html({ encoding: "quoted-printable", size: 30 }), { type: "image/png", encoding: "base64", size: 900000, id: "<logo>", disposition: "inline" }] },
            { "1": "<p>caf=C3=A9</p><img src=3D\"cid:logo\">" });
        const [message] = await s.fetchObjects();
        expect(message).toMatchObject({ content: "", html: "<p>café</p><img src=\"cid:logo\">", bodyOmitted: false, bodyTruncated: false });
        expect(s.fetchedParts().map(({ key }) => key)).toEqual(["1"]);
    });
    describe("HTML labelled as plain text", () => {
        const document = "\uFEFF\n<!DOCTYPE html><html><body><p>Update</p></body></html>";
        const alternative = { type: "multipart/alternative", childNodes: [plain(), html()] };
        async function fetchBody(structure: MessageStructureObject, parts: Record<string, string>) {
            const s = setup();
            s.addParts(1, structure, parts);
            const [message] = await s.fetchObjects();
            return message as { content: string; html?: string; bodyOmitted: boolean; bodyTruncated: boolean };
        }
        it("moves the document to html", async () => {
            const result = await fetchBody(plain(), { "1": document });
            expect(result).toMatchObject({ content: "", bodyOmitted: false, bodyTruncated: false });
            expect(result.html).toContain("<p>Update</p>");
        });
        it("prefers the HTML alternative over a mislabelled copy of any size", async () => {
            for (const copy of [document, document + "x".repeat(300000)]) {
                expect(await fetchBody(alternative, { "1": copy, "2": "<p>Preferred</p>" }))
                    .toMatchObject({ content: "", html: "<p>Preferred</p>", bodyTruncated: false });
            }
        });
        it("uses the copy when the HTML alternative is empty", async () => {
            expect((await fetchBody(alternative, { "1": document, "2": "" })).html).toContain("<p>Update</p>");
        });
        it("keeps the document beside an unrelated alternative", async () => {
            const result = await fetchBody({ type: "multipart/mixed", childNodes: [plain(), alternative] },
                { "1": document, "2.1": "Footer", "2.2": "<p>Footer</p>" });
            expect(result.content).toBe("Footer");
            expect(result.html).toContain("<p>Update</p>");
            expect(result.html).toContain("<p>Footer</p>");
        });
        it("keeps separate parts that share one branch of an alternative", async () => {
            const result = await fetchBody({ type: "multipart/alternative", childNodes: [
                { type: "multipart/mixed", childNodes: [plain(), html()] }, html({ size: 0 }),
            ] }, { "1.1": document, "1.2": "<p>Footer</p>" });
            expect(result.html).toContain("<p>Update</p>");
            expect(result.html).toContain("<p>Footer</p>");
        });
        it("finds the HTML alternative inside a nested alternative", async () => {
            const result = await fetchBody({ type: "multipart/alternative", childNodes: [plain(), alternative] },
                { "1": document, "2.1": "Text", "2.2": "<p>Preferred</p>" });
            expect(result).toMatchObject({ content: "Text", html: "<p>Preferred</p>" });
        });
        it("does not let a later part use the budget of a copy whose HTML is empty", async () => {
            const result = await fetchBody({ type: "multipart/mixed", childNodes: [
                { type: "multipart/alternative", childNodes: [plain(), html({ size: 0 })] }, html(),
            ] }, { "1.1": document, "2": "x".repeat(300000) });
            expect(result.html?.startsWith(document)).toBeTrue();
            expect(result.bodyTruncated).toBeTrue();
        });
        it("keeps plain text that discusses HTML", async () => {
            const content = "Start with <!doctype html><html> and close </html>";
            expect(await fetchBody(alternative, { "1": content, "2": "<p>Other</p>" })).toMatchObject({ content, html: "<p>Other</p>" });
        });
    });
    it("reads nested alternatives and forwarded messages but not text attachments", async () => {
        const s = setup();
        s.addParts(1, { type: "multipart/mixed", childNodes: [
            { type: "multipart/alternative", childNodes: [
                plain({ encoding: "base64" }),
                { type: "multipart/related", childNodes: [html({ parameters: { charset: "iso-8859-1" } }), { type: "image/png", size: 900000 }] },
            ] },
            plain({ disposition: "attachment", dispositionParameters: { filename: "log.txt" } }),
            { type: "message/rfc822", childNodes: [plain()] },
            { type: "message/rfc822", childNodes: [{ type: "multipart/mixed", childNodes: [plain(), pdf] }] },
        ] }, { "1.1": Buffer.from("Plain ✓").toString("base64"), "1.2.1": Buffer.from("<b>é</b>", "latin1"), "3.1": "Forwarded", "4.1": "Nested" });
        const [message] = await s.fetchObjects();
        expect(message).toMatchObject({ content: "Plain ✓\nForwarded\nNested", html: "<b>é</b>", bodyTruncated: false });
        expect(s.fetchedParts().map(({ key }) => key)).toEqual(["1.1", "3.1", "4.1", "1.2.1"]);
    });
    it("truncates an oversized body at a character boundary for every transfer encoding", async () => {
        const text = `a${"é✓😀".repeat(60000)}`;
        const encoded = {
            "8bit": text,
            base64: Buffer.from(text).toString("base64").replace(/.{76}/g, "$&\r\n"),
            "quoted-printable": Buffer.from(text).toString("hex").replace(/../g, "=$&").toUpperCase().replace(/.{75}/g, "$&=\r\n"),
        };
        for (const [encoding, source] of Object.entries(encoded)) {
            const s = setup();
            s.addParts(1, plain({ encoding, size: source.length }), { "1": source });
            const [message] = await s.fetchObjects();
            const content = message.content as string;
            expect(message).toMatchObject({ bodyOmitted: false, bodyTruncated: true });
            expect(text.startsWith(content)).toBeTrue();
            const size = Buffer.byteLength(content);
            expect(size).toBeLessThanOrEqual(256 * 1024);
            expect(size).toBeGreaterThan(256 * 1024 - 4);
            expect(s.fetchedParts().every(({ maxLength }) => maxLength <= 256 * 1024)).toBeTrue();
        }
    });
    it("returns a body that fits the budget only after decoding", async () => {
        const s = setup();
        const text = "é".repeat(120000);
        const source = "=C3=A9".repeat(120000);
        s.addParts(1, plain({ encoding: "quoted-printable", size: source.length }), { "1": source });
        const [message] = await s.fetchObjects();
        expect(message.content).toBe(text);
        expect(message.bodyTruncated).toBeFalse();
    });
    it("keeps text inside attached containers and named files out of the body", async () => {
        const s = setup();
        const named = plain({ size: 9, parameters: { charset: "utf-8", name: "notes.txt" } });
        s.addParts(1, { type: "multipart/mixed", childNodes: [
            plain({ size: 4 }), named, { type: "multipart/alternative", disposition: "attachment", childNodes: [plain()] },
            { type: "message/rfc822", parameters: { name: "forward.eml" }, childNodes: [plain()] },
        ] }, { "1": "Body", "2": "Notes", "3.1": "Attached", "4.1": "Named wrapper" });
        s.addParts(2, named, { "1": "Only text" });
        s.addParts(3, { type: "message/rfc822", parameters: { name: "bounce.eml" }, childNodes: [
            { type: "multipart/report", childNodes: [plain({ size: 11 }), { type: "message/delivery-status", size: 13 }] },
        ] }, { "1.1": "Undelivered", "1.2": "Status: 5.1.1" });
        expect((await s.fetchObjects()).map(message => message.content)).toEqual(["Body", "Only text", "Undelivered\nStatus: 5.1.1"]);
        expect(s.fetchedParts()).toHaveLength(4);
    });
    it("does not report truncation when a body ends exactly at the transfer limit", async () => {
        const s = setup();
        const source = "a=\r\n".repeat(256 * 1024);
        s.addParts(1, plain({ encoding: "quoted-printable", size: source.length }), { "1": source });
        const [message] = await s.fetchObjects();
        expect(message.content).toHaveLength(256 * 1024);
        expect(message.bodyTruncated).toBeFalse();
    });
    it("skips a message deleted during a fetch, but not one that could not be read", async () => {
        const s = setup();
        s.add(1); s.add(2); s.add(3);
        const fetchOne = s.client.fetchOne.getMockImplementation()!;
        s.client.fetchOne.mockImplementation(async (uid, query) => {
            // 1 disappears before its metadata is read, 2 before its body is.
            if (uid === 1 || (uid === 2 && query.bodyParts)) s.messages.delete(uid);
            return fetchOne(uid, query);
        });
        expect((await s.fetchObjects()).map(message => message.uid)).toEqual([3]);
        for (const failing of [false, true]) {
            // imapflow returns false for a live message once throttling outlasts its retries.
            s.client.fetchOne.mockImplementation(async (uid, query) => Boolean(query.bodyParts) === failing ? false : fetchOne(uid, query));
            await expect(call(done => s.platform.fetch(job("fetch"), done))).rejects.toThrow("email:message-read-failed");
        }
        const search = s.client.search.getMockImplementation()!;
        s.client.search.mockImplementation(async query => String(query.uid).includes(":") ? search(query) : false as never);
        await expect(call(done => s.platform.fetch(job("fetch"), done))).rejects.toThrow("email:message-read-failed");
    });
    describe("bulk reads", () => {
        const alternative = (first: number, second: number) => ({ type: "multipart/alternative", childNodes: [plain({ size: first }), html({ size: second })] });
        const uidsOf = (objects: Record<string, unknown>[]) => objects.map(({ uid }) => uid);
        it("reads metadata once and bodies once per set of parts", async () => {
            const s = setup();
            for (const uid of [1, 2, 3, 4, 5]) if (uid % 2) s.addParts(uid, alternative(2, 9), { "1": `T${uid}`, "2": `<p>${uid}</p>.` });
            else s.addParts(uid, { type: "multipart/mixed", childNodes: [plain({ size: 2 }), pdf] }, { "1": `T${uid}`, "2": "never requested" });
            const objects = await s.fetchObjects();
            expect(objects.map(({ uid, content, html }) => [uid, content, html])).toEqual([
                [1, "T1", "<p>1</p>."], [2, "T2", undefined], [3, "T3", "<p>3</p>."], [4, "T4", undefined], [5, "T5", "<p>5</p>."],
            ]);
            expect(s.commands()).toEqual([["1,2,3,4,5", ""], ["1,3,5", "1,2"], ["2,4", "1"]]);
        });
        it("reads a lone message with a single part by itself", async () => {
            const s = setup();
            s.add(1);
            await s.fetchObjects();
            expect(s.client.fetch).not.toHaveBeenCalled();
            expect(s.commands()).toEqual([["1", ""], ["1", "1"]]);
        });
        it("scans further each time while a filter rejects messages, and reads only matching bodies", async () => {
            const s = setup();
            for (let uid = 1; uid <= 400; uid++) s.add(uid, uid % 200 ? "notfriend@example.com" : "friend@example.com");
            await call(done => s.platform.connect(job("connect"), credentials, done));
            const result = await call(done => s.platform.fetch(job("fetch", { from: ["friend@example.com"], limit: 2 }), done)) as ActivityStream & { items: ActivityStream[] };
            expect(result.items.map(item => item.object?.uid)).toEqual([200, 400]);
            const scans = s.commands().filter(([, parts]) => !parts).map(([range]) => range.split(",").length);
            expect(scans).toEqual([10, 20, 40, 80, 100, 100, 50]);
            expect(s.commands().filter(([, parts]) => parts)).toEqual([["200", "1"], ["400", "1"]]);
        });
        it("requests no message past the limit", async () => {
            const s = setup();
            for (let uid = 1; uid <= 9; uid++) s.add(uid);
            await call(done => s.platform.connect(job("connect"), credentials, done));
            await call(done => s.platform.fetch(job("fetch", { limit: 3 }), done));
            expect(s.commands()).toEqual([["1,2,3", ""], ["1,2,3", "1"]]);
        });
        it("requests at most 256 KiB at once and no body the batch has no room for", async () => {
            const s = setup();
            const size = 100 * 1024;
            for (let uid = 1; uid <= 9; uid++) s.addParts(uid, plain({ size }), { "1": "a".repeat(size) });
            expect(uidsOf(await s.fetchObjects())).toEqual([1, 2, 3, 4, 5]);
            expect(s.commands().filter(([, parts]) => parts)).toEqual([["1,2", "1"], ["3,4", "1"], ["5", "1"]]);
        });
        it("reads a part that is longer than declared, or has no declared size, by itself", async () => {
            const s = setup();
            s.addParts(1, plain(), { "1": "no size" });
            s.addParts(2, plain({ size: 3 }), { "1": "longer than declared" });
            s.addParts(3, plain({ size: 3 }), { "1": "abc" });
            s.addParts(4, plain({ size: Number.NaN }), { "1": "bad size" });
            const objects = await s.fetchObjects();
            expect(objects.map(({ content }) => content)).toEqual(["no size", "longer than declared", "abc", "bad size"]);
            expect(objects.some(({ bodyTruncated }) => bodyTruncated)).toBeFalse();
        });
        it("does not return a message as empty when the server leaves out one of its parts", async () => {
            const s = setup();
            for (const uid of [1, 2]) s.addParts(uid, alternative(4, 11), { "1": "Text", "2": "<p>Html</p>" });
            const fetchOne = s.client.fetchOne.getMockImplementation()!;
            s.client.fetch.mockImplementation(async function* (range, query) {
                for (const uid of range.split(",").map(Number)) {
                    const message = await fetchOne(uid, query);
                    if (message && query.bodyParts && uid === 1) message.bodyParts!.delete("2");
                    if (message) yield message;
                }
            });
            expect((await s.fetchObjects()).map(({ content, html }) => [content, html])).toEqual([["Text", "<p>Html</p>"], ["Text", "<p>Html</p>"]]);
        });
        it("reads metadata again when the server leaves out the References header", async () => {
            const s = setup();
            for (const uid of [1, 2]) {
                s.add(uid);
                s.messages.get(uid)!.headers = Buffer.from(`References: <root${uid}@example.com>\r\n\r\n`);
            }
            const fetchOne = s.client.fetchOne.getMockImplementation()!;
            s.client.fetch.mockImplementation(async function* (range, query) {
                for (const uid of range.split(",").map(Number)) yield { ...await fetchOne(uid, query), ...(uid === 1 ? { headers: undefined } : {}) };
            });
            expect((await s.fetchObjects()).map(({ references }) => references)).toEqual([["<root1@example.com>"], ["<root2@example.com>"]]);
            expect(s.client.fetchOne.mock.calls.map(([uid, query]) => [uid, Boolean(query.headers)])).toEqual([[1, true]]);
        });
        it("ignores flag updates and response order", async () => {
            const s = setup();
            for (const uid of [1, 2, 3]) s.add(uid, "friend@example.com", actor.id, `Text ${uid}`);
            const fetchOne = s.client.fetchOne.getMockImplementation()!;
            s.client.fetch.mockImplementation(async function* (range, query) {
                yield { uid: 1, flags: new Set(["\\Seen"]) };
                for (const uid of range.split(",").map(Number).reverse()) yield (await fetchOne(uid, query)) as Partial<FetchMessageObject>;
                yield { uid: 2, flags: new Set(["\\Seen"]) };
            });
            expect((await s.fetchObjects()).map(({ content }) => content)).toEqual(["Text 1", "Text 2", "Text 3"]);
            expect(s.client.fetchOne).not.toHaveBeenCalled();
        });
        it("reads messages one by one when the server rejects or cuts short a bulk read", async () => {
            const s = setup();
            for (const uid of [1, 2, 3]) s.add(uid);
            const fetchOne = s.client.fetchOne.getMockImplementation()!;
            s.client.fetch.mockImplementation(async function* (_range, query) {
                yield (await fetchOne(1, query)) as Partial<FetchMessageObject>;
                throw new Error("NO some messages were expunged");
            });
            expect(uidsOf(await s.fetchObjects())).toEqual([1, 2, 3]);
            expect(s.client.fetchOne.mock.calls.map(([uid]) => uid)).toEqual([1, 2, 2, 3, 3]);
            s.client.fetchOne.mockImplementation(async () => { throw new Error("NO server unavailable"); });
            await expect(call(done => s.platform.fetch(job("fetch"), done))).rejects.toThrow("email:fetch-failed");
        });
        it("keeps little metadata when it is very large, and still returns every message", async () => {
            const s = setup();
            for (let uid = 1; uid <= 6; uid++) {
                s.add(uid);
                s.messages.get(uid)!.envelope!.cc = Array.from({ length: 5000 }, (_, index) => ({ address: `recipient${index}@example.com` }));
            }
            expect(uidsOf(await s.fetchObjects())).toEqual([1, 2, 3, 4, 5, 6]);
            // About 220 KB each, so two fit in 512 KiB.
            expect(s.commands().filter(([range, parts]) => !parts && !range.includes(",")).map(([uid]) => uid)).toEqual(["3", "4", "5", "6"]);
        });
    });
    it("shares the budget between plain text and HTML", async () => {
        const s = setup();
        s.addParts(1, { type: "multipart/alternative", childNodes: [plain(), html()] }, { "1": "a".repeat(200 * 1024), "2": "b".repeat(200 * 1024) });
        const [message] = await s.fetchObjects();
        expect(message.content).toHaveLength(200 * 1024);
        expect(message.html).toHaveLength(56 * 1024);
        expect(message.bodyTruncated).toBeTrue();
    });
    it("stops transferring when the encoded data yields no text", async () => {
        const s = setup();
        s.addParts(1, plain({ encoding: "base64" }), { "1": "\r\n".repeat(1024 * 1024) });
        const [message] = await s.fetchObjects();
        expect(message.bodyOmitted).toBeTrue();
        expect(s.fetchedParts()).toHaveLength(4);
    });
    it("distinguishes an empty body from one the server does not return", async () => {
        const s = setup();
        s.addParts(1, plain({ size: 0 }), {});
        s.addParts(2, plain({ size: 5 }), {});
        expect((await s.fetchObjects()).map(message => message.bodyOmitted)).toEqual([false, true]);
    });
    it("bounds a batch by text size and always makes progress", async () => {
        const s = setup();
        const large = "a".repeat(600 * 1024);
        s.addParts(1, plain({ size: large.length }), { "1": large });
        s.addParts(2, plain({ size: large.length }), { "1": large });
        s.mailboxes.get("Orders")!.uidNext = 3;
        await call(done => s.platform.connect(job("connect"), credentials, done));
        let cursors: Record<string, { uid: number }> | undefined;
        const seen: unknown[] = [];
        for (let page = 0; page < 4; page++) {
            const result = await call(done => s.platform.fetch(job("fetch", { folders: ["INBOX", "Orders"], ...(cursors ? { cursors } : {}) }), done)) as ActivityStream & { items: ActivityStream[]; cursors: Record<string, { uid: number }>; hasMore: boolean };
            cursors = result.cursors;
            seen.push([result.items.map(item => `${item.object?.folder}:${item.object?.uid}`), result.hasMore]);
        }
        expect(seen).toEqual([[["INBOX:1"], true], [["INBOX:2"], true], [["Orders:1"], true], [["Orders:2"], false]]);
    });
    it("watches only new matching messages, restores the watched folder, and stops on unwatch", async () => {
        const s = setup(); await call(done => s.platform.connect(job("connect"), credentials, done));
        s.add(1);
        await call(done => s.platform.watch(job("watch", { from: ["friend@example.com"] }), done));
        await tick();
        const incoming = once(s.output, "post");
        s.add(2, "other@example.com"); s.add(3); s.client.emit("exists");
        await incoming;
        expect(s.sent.filter(message => message.type === "post").map(message => message.object?.uid)).toEqual([3]);
        await call(done => s.platform.fetch(job("fetch", { folders: ["Orders"] }), done));
        expect(s.client.mailbox).toBe(s.mailboxes.get("INBOX")!);
        await call(done => s.platform.unwatch(job("unwatch"), done));
        s.add(4); s.client.emit("exists"); await tick();
        expect(s.sent.filter(message => message.type === "post")).toHaveLength(1);
    });
    it("notifies clients on connection loss and requires explicit reconnect", async () => {
        const s = setup(); await call(done => s.platform.connect(job("connect"), credentials, done));
        s.client.emit("error", new Error("network failed")); s.client.emit("close");
        expect(s.platform.isInitialized()).toBeFalse();
        expect(s.sent.at(-1)?.error).toContain("email:connection-closed");
        await expect(call(done => s.platform.fetch(job("fetch"), done))).rejects.toThrow("email:imap-not-connected");
    });
    it("supports SMTP-only accounts and returns partial recipient acceptance", async () => {
        const s = setup();
        const smtpOnly = { ...credentials, object: { ...credentials.object, imap: undefined } };
        await call(done => s.platform.connect(job("connect"), smtpOnly, done));
        const result = await call(done => s.platform.send(job("send", { to: ["friend@example.com", "bad@example.com"], content: "Hi", inReplyTo: "<original@example.com>" }) as never, smtpOnly, done));
        expect(result.object?.accepted).toEqual(["friend@example.com"]);
        expect(result.object?.rejected).toEqual(["bad@example.com"]);
        expect(s.smtpOptions?.requireTLS).toBeTrue();
        expect(s.smtpOptions?.auth).toMatchObject({ type: "OAuth2", accessToken: "test-token" });
        expect(s.transport.close).toHaveBeenCalledTimes(1);
    });
    it("reports uncertain submission failures and never retries", async () => {
        const s = setup();
        s.transport.sendMail.mockImplementation(async () => { throw new Error("socket lost"); });
        await expect(call(done => s.platform.send(job("send", { to: [actor.id], content: "Hi" }) as never, credentials, done))).rejects.toThrow("email:submission-failed-or-uncertain");
        expect(s.transport.sendMail).toHaveBeenCalledTimes(1);
        expect(s.transport.close).toHaveBeenCalledTimes(1);
    });
    it("keeps scanning when a message Date header is not a Date", async () => {
        const s = setup();
        await call(done => s.platform.connect(job("connect"), credentials, done));
        s.add(1);
        s.add(2);
        // imapflow stores an unparseable Date header as the raw string.
        (s.messages.get(1)!.envelope as { date?: unknown }).date = "not-a-date";
        const result = await call(done => s.platform.fetch(job("fetch"), done)) as ActivityStream & { items: ActivityStream[]; cursors: { INBOX: { uid: number } } };
        expect(result.items.map(item => item.object?.uid)).toEqual([1, 2]);
        expect(result.items[0].object?.published).toBeUndefined();
        expect(result.cursors.INBOX.uid).toBe(2);
    });
    it("omits an Invalid Date and still returns the following message", async () => {
        const s = setup();
        await call(done => s.platform.connect(job("connect"), credentials, done));
        s.add(1);
        s.add(2);
        s.messages.get(1)!.envelope!.date = new Date(Number.NaN);
        s.messages.get(2)!.envelope!.date = new Date("2026-11-06T11:04:25.000Z");
        const result = await call(done => s.platform.fetch(job("fetch"), done)) as ActivityStream & { items: ActivityStream[] };
        expect(result.items.map(item => item.object?.uid)).toEqual([1, 2]);
        expect(result.items[0].object?.published).toBeUndefined();
        expect(result.items[1].object?.published).toBe("2026-11-06T11:04:25.000Z");
    });
    it("fails a fetch instead of skipping messages when IMAP search fails", async () => {
        const s = setup();
        await call(done => s.platform.connect(job("connect"), credentials, done));
        s.add(1); s.add(2);
        s.client.search.mockImplementation(async () => false);
        await expect(call(done => s.platform.fetch(job("fetch"), done))).rejects.toThrow("email:search-failed");
        s.client.search.mockImplementation(async (query: SearchObject) => {
            const [start, end] = String(query.uid).split(":").map(Number);
            return [...s.messages.keys()].filter(uid => uid >= start && uid <= end);
        });
        const result = await call(done => s.platform.fetch(job("fetch"), done)) as ActivityStream & { items: ActivityStream[] };
        expect(result.items.map(item => item.object?.uid)).toEqual([1, 2]);
    });
    it("stops a watch instead of advancing past messages when IMAP search fails", async () => {
        const s = setup();
        await call(done => s.platform.connect(job("connect"), credentials, done));
        await call(done => s.platform.watch(job("watch"), done));
        const started = await once(s.output, "watch");
        expect(started[0].error).toBeUndefined();
        s.client.search.mockImplementation(async () => false);
        const failed = once(s.output, "watch");
        s.add(1);
        s.client.emit("exists");
        const message = (await failed)[0];
        expect(message.error).toContain("email:search-failed");
        expect(s.sent.filter(entry => entry.type === "post")).toHaveLength(0);
        expect(message.object?.cursor).toBeUndefined();
    });
    it("advances cursors through empty filtered windows", async () => {
        const s = setup();
        await call(done => s.platform.connect(job("connect"), credentials, done));
        s.client.mailbox.uidNext = 1001;
        const result = await call(done => s.platform.fetch(job("fetch", { from: ["nobody@example.com"] }), done)) as ActivityStream & { cursors: Record<string, { uid: number }>; hasMore: boolean };
        expect(result.cursors.INBOX.uid).toBe(500);
        expect(result.hasMore).toBeTrue();
    });
    it("rejects a stale watch cursor and propagates missing SMTP configuration", async () => {
        const s = setup();
        await call(done => s.platform.connect(job("connect"), credentials, done));
        await expect(call(done => s.platform.watch(job("watch", { cursor: { uidValidity: "6", uid: 0 } }), done))).rejects.toThrow("email:cursor-invalid");
        await expect(call(done => s.platform.send(job("send", { to: [actor.id], content: "Hi" }) as never, { ...credentials, object: { ...credentials.object, smtp: undefined } }, done))).rejects.toThrow("email:smtp-not-configured");
    });
    it("restores an existing watch when a replacement cursor is invalid", async () => {
        const s = setup();
        await call(done => s.platform.connect(job("connect"), credentials, done));
        await call(done => s.platform.watch(job("watch"), done));
        await expect(call(done => s.platform.watch(job("watch", { folder: "Orders", cursor: { uidValidity: "wrong", uid: 0 } }), done))).rejects.toThrow("email:cursor-invalid");
        expect(s.client.mailbox).toBe(s.mailboxes.get("INBOX")!);
        const incoming = once(s.output, "post");
        s.add(1); s.client.emit("exists");
        await incoming;
        expect(s.sent.find(message => message.type === "post")?.object?.folder).toBe("INBOX");
    });
    it("does not revive an IMAP connection when cleanup interrupts connect", async () => {
        const s = setup();
        let finish: () => void = () => {};
        const waiting = new Promise<void>(resolve => { finish = resolve; });
        s.client.connect.mockImplementation(() => waiting);
        const connected = call(done => s.platform.connect(job("connect"), credentials, done));
        await tick();
        s.platform.cleanup(() => {});
        finish();
        await expect(connected).rejects.toThrow("email:connection-closed");
        expect(s.platform.isInitialized()).toBeFalse();
    });
    it("blocks private and metadata servers unless explicitly allowed", async () => {
        for (const host of ["127.0.0.1", "169.254.169.254", "::1"]) {
            await expect(mailHost(host, false)).rejects.toThrow("email:blocked-server-address");
        }
        expect(await mailHost("127.0.0.1", true)).toBe("127.0.0.1");
    });
});
