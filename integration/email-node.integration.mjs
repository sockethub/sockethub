// Local TLS protocol checks using the real IMAP/SMTP libraries and built platform.
// Requires Node >=20.19, openssl, and `bun run build`; no external mail account.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:tls";
import Email from "../packages/platform-email/dist/index.js";

const require = createRequire(
    new URL("../packages/platform-email/package.json", import.meta.url),
);
const { ImapFlow } = require("imapflow");
const { createTransport } = require("nodemailer");
const directory = mkdtempSync(join(tmpdir(), "sockethub-email-"));
const keyPath = join(directory, "key.pem");
const certPath = join(directory, "cert.pem");
execFileSync(
    "openssl",
    [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=DNS:localhost",
        "-keyout",
        keyPath,
        "-out",
        certPath,
    ],
    { stdio: "ignore" },
);
const ca = readFileSync(certPath);
const tls = { key: readFileSync(keyPath), cert: ca };
const sockets = new Set();
const imapSockets = new Set();
const bodyText = "Invoice due Friday ✓";
// The encoded attachment alone is larger than the 256 KiB body limit.
const pdfSize = 280000;
const messages = [bodyText];
// Names as sent on the wire: "Caf&AOk-" is modified UTF-7 for "Café".
const mailboxes = [
    ["INBOX", "\\HasNoChildren"],
    ["Archive", "\\NoSelect \\HasChildren"],
    ["Archive/Caf&AOk-", "\\HasNoChildren"],
    ["/Shared", "\\HasNoChildren"],
];
const selections = [];
const fetchedSections = [];
let fetches = 0;
const submissions = [];
const events = new EventEmitter();
const commandTimeout = AbortSignal.timeout(15000);

function serve(greeting, handle) {
    const server = createServer(tls, (socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        socket.on("error", () => {});
        socket.write(greeting);
        let input = "";
        socket.on("data", (bytes) => {
            input += bytes.toString();
            while (input.includes("\r\n")) {
                const end = input.indexOf("\r\n");
                const line = input.slice(0, end);
                input = input.slice(end + 2);
                handle(socket, line);
            }
        });
    });
    return server;
}
const idleTags = new Map();
const imap = serve(
    "* OK [CAPABILITY IMAP4rev1 AUTH=PLAIN SASL-IR IDLE] test\r\n",
    (socket, line) => {
        imapSockets.add(socket);
        if (line === "DONE") {
            socket.write(`${idleTags.get(socket)} OK idle complete\r\n`);
            idleTags.delete(socket);
            return;
        }
        const [, tag, rawCommand, rest = ""] =
            /^(\S+)\s+(\S+)(?:\s+(.*))?$/.exec(line) ?? [];
        const command = rawCommand?.toUpperCase();
        const ok = () => socket.write(`${tag} OK ${command} complete\r\n`);
        if (command === "CAPABILITY")
            socket.write("* CAPABILITY IMAP4rev1 AUTH=PLAIN SASL-IR IDLE\r\n");
        else if (command === "LIST" || command === "LSUB") {
            const pattern = /"?([^"\s]+)"?$/.exec(rest)?.[1];
            for (const [name, flags] of mailboxes)
                if (pattern === "*" || pattern === name)
                    socket.write(`* ${command} (${flags}) "/" "${name}"\r\n`);
        } else if (command === "SELECT" || command === "EXAMINE") {
            selections.push(rest.replaceAll('"', ""));
            socket.write(
                `* FLAGS (\\Seen)\r\n* ${messages.length} EXISTS\r\n* OK [UIDVALIDITY 7]\r\n* OK [UIDNEXT ${messages.length + 1}]\r\n`,
            );
            socket.write(`${tag} OK [READ-ONLY] selected\r\n`);
            return;
        } else if (command === "STATUS") {
            const name = /^"?([^"\s]+)/.exec(rest)[1];
            socket.write(
                `* STATUS "${name}" (UIDNEXT ${messages.length + 1} UIDVALIDITY 7)\r\n`,
            );
        } else if (command === "UID" && rest.startsWith("SEARCH")) {
            const range = /UID (\d+)(?::(\d+))?/.exec(rest);
            const start = Number(range?.[1] ?? 1);
            const end = Number(range?.[2] ?? range?.[1] ?? messages.length);
            socket.write(
                `* SEARCH ${messages
                    .map((_, index) => index + 1)
                    .filter((uid) => uid >= start && uid <= end)
                    .join(" ")}\r\n`,
            );
        } else if (command === "UID" && rest.startsWith("FETCH")) {
            fetches++;
            for (const uid of /^FETCH ([\d,]+)/
                .exec(rest)[1]
                .split(",")
                .map(Number)) {
                const text = messages[uid - 1];
                if (!text) continue;
                const content = Buffer.from(text);
                const section = /BODY\.PEEK\[([\d.]*)\]<(\d+)\.(\d+)>/.exec(
                    rest,
                );
                if (section) {
                    const [, part, start, length] = section;
                    fetchedSections.push(part);
                    const data = content.subarray(
                        Number(start),
                        Number(start) + Number(length),
                    );
                    socket.write(
                        `* ${uid} FETCH (UID ${uid} BODY[${part}]<${start}> {${data.length}}\r\n`,
                    );
                    socket.write(data);
                    socket.write(")\r\n");
                } else {
                    const person =
                        '(("Friend Example" NIL "friend" "example.com"))';
                    const headers = Buffer.from(
                        "References: <root@example.com> <parent@example.com>\r\n\r\n",
                    );
                    const structure = `(("TEXT" "PLAIN" ("CHARSET" "UTF-8") NIL NIL "8BIT" ${content.length} 1)("APPLICATION" "PDF" ("NAME" "report.pdf") NIL NIL "BASE64" ${pdfSize} NIL ("ATTACHMENT" ("FILENAME" "report.pdf"))) "MIXED" ("BOUNDARY" "mailtest"))`;
                    socket.write(
                        `* ${uid} FETCH (UID ${uid} ENVELOPE ("Tue, 3 Nov 2026 12:00:00 +0000" "Real IMAP" ${person} ${person} ${person} ((NIL NIL "me" "example.com")) NIL NIL NIL "<${uid}@example.com>") BODYSTRUCTURE ${structure} BODY[HEADER.FIELDS (REFERENCES)] {${headers.length}}\r\n`,
                    );
                    socket.write(headers);
                    socket.write(")\r\n");
                }
            }
        } else if (command === "IDLE") {
            idleTags.set(socket, tag);
            socket.write("+ idling\r\n");
            events.emit("idle");
            return;
        } else if (
            !["AUTHENTICATE", "LOGIN", "NOOP", "LOGOUT"].includes(command)
        ) {
            throw new Error(`unexpected IMAP command ${command}`);
        }
        ok();
    },
);
let dataMode = false;
let data = [];
const smtp = serve("220 localhost test SMTP\r\n", (socket, line) => {
    if (dataMode) {
        if (line === ".") {
            submissions.push(data.join("\r\n"));
            dataMode = false;
            data = [];
            socket.write("250 queued\r\n");
        } else data.push(line);
        return;
    }
    const command = line.split(" ")[0].toUpperCase();
    if (command === "EHLO") socket.write("250-localhost\r\n250 AUTH PLAIN\r\n");
    else if (command === "AUTH") socket.write("235 authenticated\r\n");
    else if (command === "DATA") {
        dataMode = true;
        socket.write("354 send message\r\n");
    } else if (command === "RCPT" && line.includes("bad@example.com"))
        socket.write("550 no such recipient\r\n");
    else if (["MAIL", "RCPT", "RSET", "QUIT"].includes(command))
        socket.write("250 OK\r\n");
    else throw new Error(`unexpected SMTP command ${command}`);
});
const actor = {
    id: "me@example.com",
    type: "person",
    name: "Sockethub Sender",
};
const job = (type, object) => ({
    "@context": [],
    type,
    actor,
    ...(object ? { object: { type: "message", ...object } } : {}),
});
const call = (invoke) =>
    new Promise((resolve, reject) =>
        invoke((error, result) => (error ? reject(error) : resolve(result))),
    );
const output = new EventEmitter();
const session = {
    log: { debug() {}, info() {}, warn() {}, error() {} },
    updateActor: async () => {},
    sendToClient(message) {
        output.emit(message.type, message);
    },
};
const platform = new Email(session, {
    imap: (options) =>
        new ImapFlow({
            ...options,
            tls: { ...options.tls, ca },
        }),
    smtp: (options) =>
        createTransport({ ...options, tls: { ...options.tls, ca } }),
});
platform.config.allowPrivateAddresses = true;

try {
    imap.listen(0);
    smtp.listen(0);
    await Promise.all([once(imap, "listening"), once(smtp, "listening")]);
    const settings = {
        host: "localhost",
        secure: true,
        username: actor.id,
        password: "test-password",
    };
    const credentials = {
        "@context": [],
        type: "credentials",
        actor,
        object: {
            type: "credentials",
            from: actor.id,
            imap: { ...settings, port: imap.address().port },
            smtp: { ...settings, port: smtp.address().port },
        },
    };
    const untrusted = new Email(session);
    untrusted.config.allowPrivateAddresses = true;
    await assert.rejects(
        call((done) => untrusted.connect(job("connect"), credentials, done)),
        /email:connect-failed/,
    );
    untrusted.cleanup(() => {});
    await call((done) => platform.connect(job("connect"), credentials, done));
    const fetched = await call((done) =>
        platform.fetch(job("fetch", { from: ["friend@example.com"] }), done),
    );
    assert.equal(fetched.items.length, 1);
    assert.equal(fetched.items[0].object.content, bodyText);
    assert.equal(fetched.items[0].object.bodyOmitted, false);
    assert.equal(fetched.items[0].object.bodyTruncated, false);
    assert.equal(fetched.cursors.INBOX.uidValidity, "7");
    assert.deepEqual(fetched.items[0].object.references, [
        "<root@example.com>",
        "<parent@example.com>",
    ]);
    assert.deepEqual(fetched.items[0].object.attachments, [
        { filename: "report.pdf", contentType: "application/pdf" },
    ]);
    assert.equal(fetched.items[0].actor.name, "Friend Example");
    await call((done) =>
        platform.watch(job("watch", { to: [actor.id] }), done),
    );
    if (!idleTags.size) await once(events, "idle", { signal: commandTimeout });
    const selected = selections.length;
    const listed = await call((done) =>
        platform["list-folders"](job("list-folders"), done),
    );
    assert.deepEqual(listed.items, [
        { type: "folder", path: "INBOX", delimiter: "/", selectable: true },
        { type: "folder", path: "Archive", delimiter: "/", selectable: false },
        {
            type: "folder",
            path: "Archive/Café",
            delimiter: "/",
            selectable: true,
        },
        { type: "folder", path: "/Shared", delimiter: "/", selectable: true },
    ]);
    assert.equal(selections.length, selected, "listing selects no folder");
    const paths = listed.items.slice(2).map(({ path }) => path);
    const nested = await call((done) =>
        platform.fetch(job("fetch", { folders: paths }), done),
    );
    assert.deepEqual(
        nested.items.map(({ object }) => object.folder),
        paths,
    );
    // Folders were opened by their wire names, then the watch restored.
    assert.deepEqual(selections.slice(selected), [
        "Archive/Caf&AOk-",
        "/Shared",
        "INBOX",
    ]);
    const incoming = once(output, "post", { signal: commandTimeout });
    messages.push("Second message");
    for (const socket of imapSockets)
        if (!socket.destroyed) socket.write("* 2 EXISTS\r\n");
    const [received] = await incoming;
    assert.equal(received.object.uid, 2);
    assert.equal(received.object.content, "Second message");
    assert.equal(received.object.folder, "INBOX");
    assert.deepEqual(fetchedSections, ["1", "1", "1", "1"]);
    // Mail arriving outside IDLE is announced only once the client idles again.
    const prompt = AbortSignal.timeout(5000);
    const next = once(output, "post", { signal: prompt });
    messages.push("Third message");
    if (!idleTags.size) await once(events, "idle", { signal: prompt });
    for (const socket of imapSockets)
        if (!socket.destroyed) socket.write("* 3 EXISTS\r\n");
    const [third] = await next;
    assert.equal(third.object.uid, 3);
    // imapflow reads all three with one command for metadata and one for bodies.
    fetches = 0;
    const page = await call((done) => platform.fetch(job("fetch"), done));
    assert.deepEqual(
        page.items.map(({ object }) => object.content),
        messages,
    );
    assert.equal(fetches, 2);
    await call((done) => platform.unwatch(job("unwatch"), done));
    const sent = await call((done) =>
        platform.send(
            job("send", {
                to: ["friend@example.com", "bad@example.com"],
                subject: "Real SMTP",
                content: "Hello over SMTP",
            }),
            credentials,
            done,
        ),
    );
    assert.deepEqual(sent.object.accepted, ["friend@example.com"]);
    assert.deepEqual(sent.object.rejected, ["bad@example.com"]);
    assert.equal(submissions.length, 1);
    assert.match(submissions[0], /Hello over SMTP/);
    assert.match(submissions[0], /From: .*Sockethub Sender.*<me@example\.com>/);
    await call((done) => platform.disconnect(job("disconnect"), done));
    console.log(
        `Email TLS fetch/list-folders/watch/send: ok on ${process.version}`,
    );
} finally {
    platform.cleanup(() => {});
    for (const socket of sockets) socket.destroy();
    await Promise.all([
        new Promise((resolve) => imap.close(resolve)),
        new Promise((resolve) => smtp.close(resolve)),
    ]);
    rmSync(directory, { recursive: true, force: true });
}
