import { describe, expect, it } from "bun:test";
import type { DavFetch } from "@sockethub/dav";
import { CardDavClient } from "./dav.js";
import type { Contact } from "./types.js";
import { parseVCard } from "./vcard.js";

describe("CardDAV client", () => {
    it("re-fetches the current card and preserves authoritative unknown fields", async () => {
        const requests: Array<{ method: string; body?: string }> = [];
        const fetch: DavFetch = async (_url, init) => {
            const method = init.method ?? "GET";
            requests.push({ method, body: init.body?.toString() });
            if (method === "GET")
                return new Response(
                    "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:alice-1\r\nFN:Alice\r\nN:;Alice;;;\r\nPHOTO;ENCODING=b:aGVsbG8=\r\nX-SERVER:keep\r\nEND:VCARD\r\n",
                    { status: 200, headers: { etag: '"v1"' } },
                );
            return new Response(null, {
                status: 204,
                headers: { etag: '"v2"' },
            });
        };
        const client = new CardDavClient(
            "https://dav.example/",
            { token: "access-token" },
            15_000,
            { fetch },
        );
        const result = await client.update({
            id: "https://dav.example/books/alice/alice.vcf",
            etag: '"v1"',
            uid: "alice-1",
            type: "person",
            name: "Alice Updated",
            ...({
                preservedProperties: [{ raw: "X-CLIENT:do-not-trust" }],
            } as Record<string, unknown>),
        });
        expect(result.etag).toBe('"v2"');
        expect(requests.map((request) => request.method)).toEqual([
            "GET",
            "PUT",
        ]);
        expect(requests[1].body).toContain("X-SERVER:keep");
        expect(requests[1].body).toContain("PHOTO;ENCODING=b:aGVsbG8=");
        expect(requests[1].body).not.toContain("X-CLIENT:do-not-trust");
    });

    it("does not accept client preservation data when the stored card has none", async () => {
        let written = "";
        const fetch: DavFetch = async (_url, init) => {
            if (init.method === "GET")
                return new Response(
                    "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:alice-1\r\nFN:Alice\r\nEND:VCARD\r\n",
                );
            written = init.body?.toString() ?? "";
            return new Response(null, { status: 204 });
        };
        const client = new CardDavClient(
            "https://dav.example/",
            { token: "access-token" },
            15_000,
            { fetch },
        );
        await client.update({
            id: "https://dav.example/books/alice/alice.vcf",
            etag: '"v1"',
            uid: "alice-1",
            type: "person",
            name: "Alice Updated",
            ...({
                preservedProperties: [{ raw: "X-CLIENT:do-not-trust" }],
            } as Record<string, unknown>),
        });
        expect(written).not.toContain("X-CLIENT:do-not-trust");
    });

    it("sends If-Match and reports an update conflict", async () => {
        let ifMatch: string | null = null;
        const fetch: DavFetch = async (_url, init) => {
            if (init.method === "GET")
                return new Response(
                    "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:alice-1\r\nFN:Alice\r\nEND:VCARD\r\n",
                );
            ifMatch = new Headers(init.headers).get("if-match");
            return new Response(null, { status: 412 });
        };
        const client = new CardDavClient(
            "https://dav.example/",
            { token: "access-token" },
            15_000,
            { fetch },
        );
        await expect(
            client.update({
                id: "https://dav.example/books/alice/alice.vcf",
                etag: '"v1"',
                uid: "alice-1",
                type: "person",
                name: "Alice Updated",
            }),
        ).rejects.toEqual(expect.objectContaining({ code: "carddav:conflict" }));
        expect(ifMatch).toBe('"v1"');
    });

    it("keeps fields an echoed update does not edit", async () => {
        const source = [
            "BEGIN:VCARD",
            "VERSION:3.0",
            "UID:alice-1",
            "FN:Alice",
            "N:;Alice;;;",
            "NICKNAME:Bob,Bobby",
            "ORG;TYPE=work:Acme;Engineering",
            "PHOTO;VALUE=URI:https://example.test/alice.jpg",
            "PHOTO;ENCODING=b;TYPE=JPEG:aGVsbG8=",
            "X-SERVER:keep",
            "END:VCARD",
            "",
        ].join("\r\n");
        let written = "";
        const fetch: DavFetch = async (_url, init) => {
            if (init.method === "GET") return new Response(source);
            written = init.body?.toString() ?? "";
            return new Response(null, {
                status: 204,
                headers: { etag: '"v2"' },
            });
        };
        const echoed = JSON.parse(
            JSON.stringify(
                parseVCard(
                    source,
                    "https://dav.example/books/alice/alice.vcf",
                    '"v1"',
                ),
            ),
        ) as {
            name: string;
            id: string;
            uid: string;
            etag: string;
            type: "person";
        };
        echoed.name = "Alice Updated";
        const client = new CardDavClient(
            "https://dav.example/",
            { token: "access-token" },
            15_000,
            { fetch },
        );
        await client.update(echoed);
        expect(written).toContain("FN:Alice Updated\r\n");
        expect(written).toContain("NICKNAME:Bob,Bobby\r\n");
        expect(written).not.toContain("NICKNAME:Bob\\,Bobby");
        expect(written).toContain("ORG;TYPE=work:Acme;Engineering\r\n");
        expect(written).toContain(
            "PHOTO;VALUE=URI:https://example.test/alice.jpg\r\n",
        );
        expect(written).toContain("PHOTO;ENCODING=b;TYPE=JPEG:aGVsbG8=\r\n");
        expect(written).toContain("X-SERVER:keep\r\n");
    });

    it("removes ORG when an update sends an empty organization", async () => {
        let written = "";
        const fetch: DavFetch = async (_url, init) => {
            if (init.method === "GET")
                return new Response(
                    "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:alice-1\r\nFN:Alice\r\nN:;Alice;;;\r\nORG;TYPE=work:Acme;Engineering\r\nEND:VCARD\r\n",
                );
            written = init.body?.toString() ?? "";
            return new Response(null, {
                status: 204,
                headers: { etag: '"v2"' },
            });
        };
        const client = new CardDavClient(
            "https://dav.example/",
            { token: "access-token" },
            15_000,
            { fetch },
        );
        await client.update({
            id: "https://dav.example/books/alice/alice.vcf",
            etag: '"v1"',
            uid: "alice-1",
            type: "person",
            name: "Alice",
            organization: "",
        });
        expect(written).toContain("FN:Alice\r\n");
        expect(written).not.toMatch(/^ORG[;:]/im);
        expect(written).not.toContain("Engineering");
    });
});

describe("CardDAV query", () => {
    it("returns contacts when address-data carries content-type", async () => {
        // The query asks for address-data with content-type="text/vcard".
        // Servers that echo that attribute used to make every contact vanish.
        const card =
            "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:alice-1\r\nFN:Alice\r\nEND:VCARD\r\n";
        const fetch: DavFetch = async () =>
            new Response(
                `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav"><d:response><d:href>/books/alice/a.vcf</d:href><d:propstat><d:prop><d:getetag>"1"</d:getetag><c:address-data content-type="text/vcard">${card}</c:address-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
                { status: 207 },
            );
        const client = new CardDavClient(
            "https://contacts.example/",
            { token: "t" },
            15_000,
            { fetch },
        );
        const contacts = await client.query({
            id: "https://contacts.example/books/alice/",
            type: "addressBook",
            name: "Contacts",
        });
        await client.close();
        expect(contacts.map((item) => [item.id, item.uid, item.etag])).toEqual([
            ["https://contacts.example/books/alice/a.vcf", "alice-1", '"1"'],
        ]);
    });

    it("returns the other contacts when one card is unreadable or invalid", async () => {
        const keep =
            "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:keep\r\nFN:Keep\r\nEND:VCARD\r\n";
        const emptyEmail =
            "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:mail\r\nFN:Mail\r\nEMAIL:\r\nEND:VCARD\r\n";
        const broken = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:broken\r\nEND:VCARD\r\n";
        const props = (name: string, data: string) =>
            `<d:response><d:href>/books/alice/${name}</d:href><d:propstat><d:prop><d:getetag>"${name}"</d:getetag><c:address-data>${data}</c:address-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
        const fetch: DavFetch = async () =>
            new Response(
                `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav">${props("keep.vcf", keep)}${props("mail.vcf", emptyEmail)}${props("broken.vcf", broken)}</d:multistatus>`,
                { status: 207 },
            );
        const client = new CardDavClient(
            "https://contacts.example/",
            { token: "t" },
            15_000,
            { fetch },
        );
        const contacts = await client.query({
            id: "https://contacts.example/books/alice/",
            type: "addressBook",
            name: "Contacts",
        });
        await client.close();
        expect(contacts.map((item) => [item.uid, item.emails])).toEqual([
            ["keep", undefined],
            ["mail", undefined],
        ]);
    });
});

describe("CardDAV update of a contact with withheld values", () => {
    const withheld = [
        "EMAIL;TYPE=work_home:a@example.test",
        "PHOTO;VALUE=URI:HTTP://example.test/a.jpg",
        "BDAY:x",
    ];
    const visible = [
        "EMAIL:b@example.test",
        "PHOTO;VALUE=URI:https://example.test/b.jpg",
    ];

    /** Query the card, change it, send it back; returns the lines written. */
    async function roundTrip(change: Partial<Contact>) {
        const card = [
            "BEGIN:VCARD",
            "VERSION:3.0",
            "UID:a",
            "FN:A",
            ...withheld,
            ...visible,
            "END:VCARD",
            "",
        ].join("\r\n");
        let written = "";
        const fetch: DavFetch = async (_url, init) => {
            if (init.method === "GET") return new Response(card);
            if (init.method === "PUT") {
                written = init.body?.toString() ?? "";
                return new Response(null, { status: 204 });
            }
            return new Response(
                `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav"><d:response><d:href>/books/alice/a.vcf</d:href><d:propstat><d:prop><d:getetag>"1"</d:getetag><c:address-data>${card}</c:address-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
                { status: 207 },
            );
        };
        const client = new CardDavClient(
            "https://contacts.example/",
            { token: "t" },
            15_000,
            { fetch },
        );
        const [item] = await client.query({
            id: "https://contacts.example/books/alice/",
            type: "addressBook",
            name: "Contacts",
        });
        expect(item.emails).toEqual([{ value: "b@example.test" }]);
        expect(item.photoUrls).toEqual(["https://example.test/b.jpg"]);
        expect(item).not.toHaveProperty("birthday");
        await client.update({ ...item, etag: '"1"', ...change });
        await client.close();
        return written.split("\r\n");
    }

    it("keeps them when the contact is sent back", async () => {
        const lines = await roundTrip({ name: "B" });
        expect(lines).toContain("FN:B");
        for (const line of [...withheld, ...visible]) {
            expect(lines.filter((entry) => entry === line)).toEqual([line]);
        }
    });

    it("removes only what the client removed or replaced", async () => {
        const lines = await roundTrip({
            emails: [],
            photoUrls: [],
            birthday: "2000-01-01",
        });
        expect(lines.filter((line) => /^(EMAIL|PHOTO|BDAY)/.test(line))).toEqual(
            ["BDAY:2000-01-01", "EMAIL;TYPE=work_home:a@example.test"],
        );
    });
});

describe("CardDAV sync", () => {
    it("parses changed contacts and keeps removals", async () => {
        const card =
            "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:alice-1\r\nFN:Alice\r\nEND:VCARD\r\n";
        const bodies: string[] = [];
        const fetch: DavFetch = async (_url, init) => {
            bodies.push(String(init.body));
            return new Response(
                `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav"><d:response><d:href>/books/alice/a.vcf</d:href><d:propstat><d:prop><d:getetag>"1"</d:getetag><c:address-data>${card}</c:address-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/books/alice/b.vcf</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response><d:sync-token>t2</d:sync-token></d:multistatus>`,
                { status: 207 },
            );
        };
        const client = new CardDavClient(
            "https://contacts.example/",
            { token: "t" },
            15_000,
            { fetch },
        );
        const result = await client.sync(
            { id: "https://contacts.example/books/alice/", type: "addressBook", name: "Contacts" },
            "t1",
        );
        await client.close();
        expect(bodies[0]).toContain("<c:address-data/>");
        expect(result.items.map((item) => [item.id, item.uid, item.etag])).toEqual([
            ["https://contacts.example/books/alice/a.vcf", "alice-1", '"1"'],
        ]);
        expect(result.removed).toEqual(["https://contacts.example/books/alice/b.vcf"]);
        expect(result.syncToken).toBe("t2");
    });

    it("keeps a sync going when one changed card cannot be parsed", async () => {
        const keep =
            "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:keep\r\nFN:Keep\r\nEND:VCARD\r\n";
        const fetch: DavFetch = async () =>
            new Response(
                `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav"><d:response><d:href>/books/alice/a.vcf</d:href><d:propstat><d:prop><d:getetag>"1"</d:getetag><c:address-data>${keep}</c:address-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:response><d:href>/books/alice/bad.vcf</d:href><d:propstat><d:prop><d:getetag>"2"</d:getetag><c:address-data>NOT A CARD</c:address-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response><d:sync-token>t2</d:sync-token></d:multistatus>`,
                { status: 207 },
            );
        const client = new CardDavClient(
            "https://contacts.example/",
            { token: "t" },
            15_000,
            { fetch },
        );
        const result = await client.sync({
            id: "https://contacts.example/books/alice/",
            type: "addressBook",
            name: "Contacts",
        });
        await client.close();
        expect(result.items.map((item) => item.uid)).toEqual(["keep"]);
        expect(client.skipped).toBe(1);
        expect(result.syncToken).toBe("t2");
    });
});
