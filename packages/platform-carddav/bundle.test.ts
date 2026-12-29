import { describe, expect, it } from "bun:test";
import { CardDavClient } from "./dist/index.js";

describe("standalone CardDAV validators", () => {
    it("checks URI formats in the built package", async () => {
        const card = [
            "BEGIN:VCARD",
            "VERSION:4.0",
            "UID:a",
            "FN:A",
            "PHOTO;VALUE=URI:https://example.test/a.jpg",
            "PHOTO;VALUE=URI:https://example.test/straße.jpg",
            "END:VCARD",
            "",
        ].join("\r\n");
        const client = new CardDavClient("https://contacts.example/", { token: "t" }, 15_000, {
            fetch: async () =>
                new Response(
                    `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:carddav"><d:response><d:href>/books/alice/a.vcf</d:href><d:propstat><d:prop><c:address-data>${card}</c:address-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
                    { status: 207 },
                ),
        });
        const [contact] = await client.query({
            id: "https://contacts.example/books/alice/",
            type: "addressBook",
            name: "Contacts",
        });
        await client.close();
        // The second is not a valid URI, so the built validator must drop it.
        expect(contact.photoUrls).toEqual(["https://example.test/a.jpg"]);
    });
});
