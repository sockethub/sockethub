import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import type { DavAuthentication, DavFetch } from "@sockethub/dav";
import { CalDavClient as RealCalDavClient, CalDavFailure } from "./dav.js";
import { buildICalendar, parseICalendar } from "./ical.js";
import { patchICalendar } from "./patch.js";

// DavClient uses undici's own fetch (not the runtime global), so the tests
// below stub globalThis.fetch and route the client through it lazily.
const CalDavClient = (url: string, authentication: DavAuthentication) =>
    new RealCalDavClient(url, authentication, 15_000, {
        fetch: (u, init) => globalThis.fetch(u, init),
    });

const originalFetch = globalThis.fetch;

afterEach(() => {
    globalThis.fetch = originalFetch;
});

const discovery = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
 <d:response><d:href>/dav/</d:href><d:propstat><d:prop>
  <d:current-user-principal><d:href>/principals/alice/</d:href></d:current-user-principal>
 </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;

const principal = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
 <d:response><d:href>/principals/alice/</d:href><d:propstat><d:prop>
  <c:calendar-home-set><d:href>/calendars/alice/</d:href></c:calendar-home-set>
 </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;

const calendars = `<?xml version="1.0"?>
<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
 <d:response><d:href>/calendars/alice/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
 <d:response><d:href>/calendars/alice/work/</d:href><d:propstat><d:prop>
  <d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:displayname>Work</d:displayname>
  <c:supported-calendar-component-set><c:comp name="VEVENT"/><c:comp name="VTODO"/></c:supported-calendar-component-set>
 </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`;

describe("CalDAV client", () => {
    it("requires HTTPS before sending credentials", () => {
        expect(
            () =>
                new RealCalDavClient(
                    "http://calendar.example/dav/",
                    { username: "alice", password: "secret" },
                ),
        ).toThrow(new CalDavFailure("caldav:https-required"));
        expect(
            () =>
                new RealCalDavClient(
                    "http://calendar.example/dav/",
                    { username: "alice", password: "secret" },
                    15_000,
                    { allowInsecureHttp: true },
                ),
        ).not.toThrow();
    });

    it("discovers event and task calendars through the principal", async () => {
        const requests: string[] = [];
        globalThis.fetch = (async (url: URL | RequestInfo) => {
            const value = String(url);
            requests.push(value);
            const body = value.endsWith("/dav/") ? discovery : value.includes("principals") ? principal : calendars;
            return new Response(body, { status: 207, headers: { "content-type": "application/xml" } });
        }) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", { username: "alice", password: "secret" });
        const result = await client.discoverCalendars();
        await client.close();
        expect(requests).toEqual([
            "https://calendar.example/dav/",
            "https://calendar.example/principals/alice/",
            "https://calendar.example/calendars/alice/",
        ]);
        expect(result).toEqual([{ id: "https://calendar.example/calendars/alice/work/", type: "calendar", name: "Work", components: ["event", "task"] }]);
    });

    it("does not expand entities in untrusted XML responses", async () => {
        const requests: string[] = [];
        globalThis.fetch = (async (url: URL | RequestInfo) => {
            requests.push(String(url));
            return new Response(
                `<?xml version="1.0"?>
<!DOCTYPE multistatus [<!ENTITY principal "/principals/alice/">]>
<d:multistatus xmlns:d="DAV:">
 <d:response><d:propstat><d:prop>
  <d:current-user-principal><d:href>&principal;</d:href></d:current-user-principal>
 </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
</d:multistatus>`,
                { status: 207 },
            );
        }) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", {
            username: "alice",
            password: "secret",
        });
        await expect(client.discoverCalendars()).rejects.toEqual(
            new CalDavFailure("caldav:not-caldav"),
        );
        await client.close();
        expect(requests).toEqual([
            "https://calendar.example/dav/",
            "https://calendar.example/dav/&principal;",
            "https://calendar.example/.well-known/caldav",
            "https://calendar.example/.well-known/&principal;",
        ]);
    });

    it("only decodes numeric references allowed by XML 1.0", async () => {
        const calendarResponse = calendars.replace(
            ">Work<",
            ">Valid&#x1F600;&#1;&#xB;&#xFFFE;&#xFFFF;<",
        );
        globalThis.fetch = (async (url: URL | RequestInfo) => {
            const value = String(url);
            const body = value.endsWith("/dav/")
                ? discovery
                : value.includes("principals")
                  ? principal
                  : calendarResponse;
            return new Response(body, { status: 207 });
        }) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", {
            username: "alice",
            password: "secret",
        });
        const result = await client.discoverCalendars();
        await client.close();
        expect(result[0]?.name).toBe("Valid😀&#1;&#xB;&#xFFFE;&#xFFFF;");
    });

    it("refuses cross-origin redirects without forwarding credentials", async () => {
        let calls = 0;
        globalThis.fetch = (async () => {
            calls += 1;
            return new Response(null, { status: 302, headers: { location: "https://evil.example/dav/" } });
        }) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", { username: "alice", password: "secret" });
        await expect(client.discoverCalendars()).rejects.toEqual(new CalDavFailure("caldav:unsafe-redirect"));
        await client.close();
        expect(calls).toBe(1);
    });

    it("does not replay writes across non-preserving redirects", async () => {
        let calls = 0;
        globalThis.fetch = (async () => {
            calls += 1;
            return new Response(null, {
                status: 303,
                headers: { location: "/other/item.ics" },
            });
        }) as typeof fetch;
        const client = CalDavClient(
            "https://calendar.example/dav/",
            { username: "alice", password: "secret" },
        );
        await expect(
            client.create(
                {
                    id: "https://calendar.example/calendars/alice/work/",
                    type: "calendar",
                    name: "Work",
                    components: ["event"],
                },
                "one",
                "data",
            ),
        ).rejects.toEqual(new CalDavFailure("caldav:unsafe-redirect"));
        await client.close();
        expect(calls).toBe(1);
    });

    it("falls back to the standard well-known URL", async () => {
        const requests: string[] = [];
        globalThis.fetch = (async (url: URL | RequestInfo) => {
            const value = String(url);
            requests.push(value);
            if (value.endsWith("/custom/")) return new Response(null, { status: 404 });
            const body = value.includes("principals")
                ? principal
                : value.includes("calendars")
                  ? calendars
                  : discovery;
            return new Response(body, { status: 207 });
        }) as typeof fetch;
        const client = CalDavClient(
            "https://calendar.example/custom/",
            { username: "alice", password: "secret" },
        );
        const result = await client.discoverCalendars();
        await client.close();
        expect(requests[1]).toBe(
            "https://calendar.example/.well-known/caldav",
        );
        expect(result).toHaveLength(1);
    });

    it("creates with a collision guard and returns the ETag", async () => {
        let requestInit: RequestInit | undefined;
        globalThis.fetch = (async (_url: URL | RequestInfo, init?: RequestInit) => {
            requestInit = init;
            return new Response(null, { status: 201, headers: { etag: '"v1"' } });
        }) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", { username: "alice", password: "secret" });
        const result = await client.create(
            { id: "https://calendar.example/calendars/alice/work/", type: "calendar", name: "Work", components: ["event"] },
            "one@example.test",
            "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n",
        );
        await client.close();
        expect(requestInit?.method).toBe("PUT");
        expect(new Headers(requestInit?.headers).get("if-none-match")).toBe("*");
        expect(result.etag).toBe('"v1"');
        expect(result.id).toBe("https://calendar.example/calendars/alice/work/one%40example.test.ics");
    });

    it("uses bearer authentication for OAuth access tokens", async () => {
        let authorization: string | null = null;
        globalThis.fetch = (async (_url: URL | RequestInfo, init?: RequestInit) => {
            authorization = new Headers(init?.headers).get("authorization");
            return new Response(discovery, { status: 207 });
        }) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", { token: "access-token" });
        await expect(client.discoverCalendars()).rejects.toEqual(new CalDavFailure("caldav:not-caldav"));
        await client.close();
        expect(authorization).toBe("Bearer access-token");
    });

    for (const algorithm of [
        "MD5",
        "MD5-sess",
        "SHA-256",
        "SHA-256-sess",
    ] as const) {
        it(`negotiates Digest ${algorithm} authentication`, async () => {
            const authorizations: Array<string | null> = [];
            globalThis.fetch = (async (
                url: URL | RequestInfo,
                init?: RequestInit,
            ) => {
                const authorization = new Headers(init?.headers).get(
                    "authorization",
                );
                authorizations.push(authorization);
                if (!authorization) {
                    return new Response(null, {
                        status: 401,
                        headers: {
                            "www-authenticate": `Digest realm="BaikalDAV", nonce="server-nonce", algorithm=${algorithm}, qop="auth", opaque="opaque-value"`,
                        },
                    });
                }
                const value = String(url);
                const body = value.includes("principals")
                    ? principal
                    : value.includes("calendars")
                      ? calendars
                      : discovery;
                return new Response(body, { status: 207 });
            }) as typeof fetch;
            const client = CalDavClient(
                "https://calendar.example/dav/",
                { username: "alice", password: "secret" },
            );
            await client.discoverCalendars();
            await client.close();

            const authorization = authorizations[1] ?? "";
            const cnonce = /cnonce="([^"]+)"/.exec(authorization)?.[1];
            expect(cnonce).toBeTruthy();
            const hashName = algorithm.startsWith("SHA-256")
                ? "sha256"
                : "md5";
            const hash = (value: string) =>
                createHash(hashName).update(value, "utf8").digest("hex");
            let ha1 = hash("alice:BaikalDAV:secret");
            if (algorithm.endsWith("-sess"))
                ha1 = hash(`${ha1}:server-nonce:${cnonce}`);
            const expected = hash(
                `${ha1}:server-nonce:00000001:${cnonce}:auth:${hash("PROPFIND:/dav/")}`,
            );
            expect(authorizations[0]).toBeNull();
            expect(authorization).toContain('username="alice"');
            expect(authorization).toContain(`algorithm=${algorithm}`);
            expect(authorization).toContain('uri="/dav/"');
            expect(authorization).toContain(`response="${expected}"`);
            expect(authorization).toContain('opaque="opaque-value"');
            expect(authorizations[2]).toContain(
                'uri="/principals/alice/"',
            );
        });
    }

    it("selects the first supported ordered Digest challenge", async () => {
        let authorization: string | null = null;
        globalThis.fetch = (async (_url: URL | RequestInfo, init?: RequestInit) => {
            authorization = new Headers(init?.headers).get("authorization");
            if (!authorization) {
                return new Response(null, {
                    status: 401,
                    headers: {
                        "www-authenticate":
                            'Digest realm="Preferred", nonce="sha-nonce", algorithm=SHA-256, qop="auth", Digest realm="Fallback", nonce="md5-nonce", algorithm=MD5, qop="auth"',
                    },
                });
            }
            return new Response(discovery, { status: 207 });
        }) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", {
            username: "alice",
            password: "secret",
        });
        await expect(client.discoverCalendars()).rejects.toEqual(
            new CalDavFailure("caldav:not-caldav"),
        );
        await client.close();
        expect(authorization).toContain('realm="Preferred"');
        expect(authorization).toContain('nonce="sha-nonce"');
        expect(authorization).toContain("algorithm=SHA-256");
        expect(authorization).not.toContain("Fallback");
        expect(authorization).not.toContain("md5-nonce");
    });

    it("falls back to Basic when that is the supported challenge", async () => {
        const authorizations: Array<string | null> = [];
        globalThis.fetch = (async (_url: URL | RequestInfo, init?: RequestInit) => {
            const authorization = new Headers(init?.headers).get("authorization");
            authorizations.push(authorization);
            if (!authorization) {
                return new Response(null, {
                    status: 401,
                    headers: { "www-authenticate": 'Basic realm="Calendar"' },
                });
            }
            return new Response(discovery, { status: 207 });
        }) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", {
            username: "alice",
            password: "secret",
        });
        await expect(client.discoverCalendars()).rejects.toEqual(
            new CalDavFailure("caldav:not-caldav"),
        );
        await client.close();
        expect(authorizations[0]).toBeNull();
        expect(authorizations[1]).toBe(
            `Basic ${Buffer.from("alice:secret", "utf8").toString("base64")}`,
        );
    });

    it("refreshes a stale Digest nonce once", async () => {
        const authorizations: Array<string | null> = [];
        globalThis.fetch = (async (url: URL | RequestInfo, init?: RequestInit) => {
            const authorization = new Headers(init?.headers).get("authorization");
            authorizations.push(authorization);
            if (authorizations.length === 1) {
                return new Response(null, {
                    status: 401,
                    headers: {
                        "www-authenticate":
                            'Digest realm="BaikalDAV", nonce="old", qop="auth"',
                    },
                });
            }
            if (authorizations.length === 2) {
                return new Response(null, {
                    status: 401,
                    headers: {
                        "www-authenticate":
                            'Digest realm="BaikalDAV", nonce="fresh", qop="auth", stale=true',
                    },
                });
            }
            const value = String(url);
            const body = value.includes("principals")
                ? principal
                : value.includes("calendars")
                  ? calendars
                  : discovery;
            return new Response(body, { status: 207 });
        }) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", {
            username: "alice",
            password: "secret",
        });
        await client.discoverCalendars();
        await client.close();
        expect(authorizations[1]).toContain('nonce="old"');
        expect(authorizations[2]).toContain('nonce="fresh"');
        expect(authorizations[2]).toContain("nc=00000001");
    });

    it("reports unsupported authentication challenges", async () => {
        globalThis.fetch = (async () =>
            new Response(null, {
                status: 401,
                headers: { "www-authenticate": "Negotiate" },
            })) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", {
            username: "alice",
            password: "secret",
        });
        await expect(client.discoverCalendars()).rejects.toEqual(
            new CalDavFailure("caldav:unsupported-authentication"),
        );
        await client.close();
    });

    it("queries, updates, and deletes resources with ETag guards", async () => {
        const methods: Array<{ method?: string; match: string | null; body?: string }> = [];
        globalThis.fetch = (async (_url: URL | RequestInfo, init?: RequestInit) => {
            const headers = new Headers(init?.headers);
            methods.push({ method: init?.method, match: headers.get("if-match"), body: init?.body as string | undefined });
            if (init?.method === "REPORT") {
                return new Response(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/calendars/alice/work/item.ics</d:href><d:propstat><d:prop><d:getetag>&quot;v1&quot;</d:getetag><c:calendar-data>BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:item-1\r\nDTSTART:20260803T150000Z\r\nSUMMARY:Item\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`, { status: 207 });
            }
            if (init?.method === "GET") {
                return new Response("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:item-1\r\nSUMMARY:Item\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n", { status: 200 });
            }
            return new Response(null, { status: init?.method === "DELETE" ? 204 : 200, headers: { etag: '"v2"' } });
        }) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", { username: "alice", password: "secret" });
        const calendar = { id: "https://calendar.example/calendars/alice/work/", type: "calendar" as const, name: "Work", components: ["event" as const] };
        const queried = await client.query(calendar, { type: "event" });
        expect(queried).toHaveLength(1);
        expect(queried[0]?.etag).toBe('"v1"');
        expect(queried[0]?.name).toBe("Item");
        expect(await client.update(`${calendar.id}item.ics`, '"v1"', "data")).toMatchObject({ etag: '"v2"' });
        await client.delete(`${calendar.id}item.ics`, '"v2"');
        // A builder receives the stored body that passed the ETag check.
        await client.update(`${calendar.id}item.ics`, '"v2"', (stored) => stored.replace("Item", "Renamed"));
        await client.close();
        expect(methods.map((item) => item.method)).toEqual(["REPORT", "GET", "PUT", "DELETE", "GET", "PUT"]);
        expect(methods[2]?.match).toBe('"v1"');
        expect(methods[3]?.match).toBe('"v2"');
        expect(methods[5]?.body).toContain("SUMMARY:Renamed\r\n");
    });

    it("returns query items when calendar-data carries content-type", async () => {
        // RFC 4791 allows content-type and version on calendar-data. Those
        // attributes make the XML parser return an object, and treating that
        // as a missing payload used to drop every matching resource.
        globalThis.fetch = (async () =>
            new Response(
                `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/calendars/alice/work/item.ics</d:href><d:propstat><d:prop><d:getetag>"v1"</d:getetag><c:calendar-data content-type="text/calendar" version="2.0">BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:item-1\r\nSUMMARY:Item\r\nDTSTART:20260803T090000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
                { status: 207 },
            )) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", {
            username: "alice",
            password: "secret",
        });
        const calendar = {
            id: "https://calendar.example/calendars/alice/work/",
            type: "calendar" as const,
            name: "Work",
            components: ["event" as const],
        };
        const queried = await client.query(calendar, { type: "event" });
        expect(queried).toHaveLength(1);
        expect(queried[0]?.uid).toBe("item-1");
        expect(queried[0]?.etag).toBe('"v1"');
        await client.close();
    });

    it("returns the rest of a calendar when one resource has no SUMMARY", async () => {
        const calendar = {
            id: "https://calendar.example/calendars/alice/work/",
            type: "calendar" as const,
            name: "Work",
            components: ["event" as const],
        };
        const resource = (href: string, data: string) =>
            `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getetag>"v1"</d:getetag><c:calendar-data>${data}</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
        const named =
            "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:named\r\nSUMMARY:Named\r\nDTSTART:20260803T090000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        const nameless =
            "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:nameless\r\nDTSTART:20260804T090000Z\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        globalThis.fetch = (async () =>
            new Response(
                `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${resource(
                    "/calendars/alice/work/named.ics",
                    named,
                )}${resource(
                    "/calendars/alice/work/nameless.ics",
                    nameless,
                )}</d:multistatus>`,
                { status: 207 },
            )) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", {
            username: "alice",
            password: "secret",
        });
        const items = await client.query(calendar, { type: "event" });
        await client.close();
        expect(items.map((item) => [item.uid, item.name])).toEqual([
            ["named", "Named"],
            ["nameless", "nameless"],
        ]);
    });

    it("returns a completed task that has no COMPLETED stamp", async () => {
        const event =
            "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:keep\r\nDTSTART:20260803T150000Z\r\nSUMMARY:Keep\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        const task =
            "BEGIN:VCALENDAR\r\nBEGIN:VTODO\r\nUID:done\r\nSUMMARY:Done\r\nSTATUS:COMPLETED\r\nEND:VTODO\r\nEND:VCALENDAR\r\n";
        const props = (name: string, data: string) =>
            `<d:response><d:href>/calendars/alice/work/${name}</d:href><d:propstat><d:prop><d:getetag>"${name}"</d:getetag><c:calendar-data>${data}</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
        globalThis.fetch = (async (_url: URL | RequestInfo, init?: RequestInit) => {
            if (init?.method === "REPORT") {
                const body = String(init.body);
                const data = body.includes("VTODO") ? props("done.ics", task) : props("keep.ics", event);
                return new Response(
                    `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${data}</d:multistatus>`,
                    { status: 207 },
                );
            }
            return new Response(null, { status: 200 });
        }) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", { token: "t" });
        const queried = await client.query({
            id: "https://calendar.example/calendars/alice/work/",
            type: "calendar",
            name: "Work",
            components: ["event", "task"],
        });
        await client.close();
        expect(queried.map((item) => [item.uid, item.status, item.completedTime])).toEqual([
            ["keep", undefined, undefined],
            ["done", "completed", undefined],
        ]);
    });

    it("skips an event with no start instead of failing the query", async () => {
        const keep =
            "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:keep\r\nDTSTART:20260803T150000Z\r\nSUMMARY:Keep\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        const missing =
            "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:nostart\r\nSUMMARY:No start\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        const props = (name: string, data: string) =>
            `<d:response><d:href>/calendars/alice/work/${name}</d:href><d:propstat><d:prop><d:getetag>"${name}"</d:getetag><c:calendar-data>${data}</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
        globalThis.fetch = (async () =>
            new Response(
                `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${props("keep.ics", keep)}${props("nostart.ics", missing)}</d:multistatus>`,
                { status: 207 },
            )) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", { token: "t" });
        const queried = await client.query(
            {
                id: "https://calendar.example/calendars/alice/work/",
                type: "calendar",
                name: "Work",
                components: ["event"],
            },
            { type: "event" },
        );
        await client.close();
        expect(queried.map((item) => item.uid)).toEqual(["keep"]);
    });
});

describe("CalDAV sync", () => {
    it("replays an oversized batch from the original token in server-issued pages", async () => {
        const calendar = { id: "https://calendar.example/work/", type: "calendar" as const, name: "Work", components: ["event" as const] };
        const member = (uid: string, offset: number) => {
            const dates = Array.from({ length: 33 }, (_, i) => `EXDATE;TZID=Unknown/Zone${offset + i}:20260803T090000`);
            const data = ["BEGIN:VEVENT", `UID:${uid}`, "SUMMARY:Meeting", "DTSTART:20260803T090000Z", ...dates, "END:VEVENT"].join("\r\n");
            return `<d:response><d:href>/work/${uid}.ics</d:href><d:propstat><d:prop><c:calendar-data>${data}</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
        };
        const first = member("one", 0);
        const second = member("two", 33);
        const removed = "<d:response><d:href>/work/gone.ics</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response>";
        const partial = "<d:response><d:href>/work/</d:href><d:status>HTTP/1.1 507 Insufficient Storage</d:status></d:response>";
        const page = (data: string, token: string) => new Response(
            `<d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${data}<d:sync-token>${token}</d:sync-token></d:multistatus>`, { status: 207 },
        );
        const requests: string[] = [];
        globalThis.fetch = (async (_url: URL | RequestInfo, init?: RequestInit) => {
            const body = String(init?.body);
            requests.push(body);
            if (!body.includes("<d:limit><d:nresults>2</d:nresults></d:limit>"))
                return page(first + removed + second, "discarded");
            return body.includes("<d:sync-token>middle</d:sync-token>")
                ? page(second, "final") : page(first + removed + partial, "middle");
        }) as typeof fetch;
        const client = CalDavClient(calendar.id, { token: "t" });
        try {
            await expect(client.sync(calendar, "old")).rejects.toThrow("caldav:sync-limit-exceeded");
            const retry = await client.sync(calendar, "old", 2);
            expect(requests[0]).not.toContain("<d:limit>");
            expect(requests[1]).toContain("<d:sync-token>old</d:sync-token>");
            expect(retry).toMatchObject({ removed: [calendar.id + "gone.ics"], truncated: true, syncToken: "middle" });
            expect(retry.items.map((item) => item.uid)).toEqual(["one"]);
            const last = await client.sync(calendar, retry.syncToken, 2);
            expect(last.items.map((item) => item.uid)).toEqual(["two"]);
            expect(last).toMatchObject({ removed: [], truncated: false, syncToken: "final" });
            // A provider ignoring a smaller page request must not advance the token.
            await expect(client.sync(calendar, "old", 1)).rejects.toThrow("caldav:sync-limit-exceeded");
        } finally {
            await client.close();
        }
    });

    it("returns events and tasks, skips journals, and keeps removals", async () => {
        const event =
            "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:e\r\nDTSTART:20260101T100000Z\r\nSUMMARY:E\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        const journal =
            "BEGIN:VCALENDAR\r\nBEGIN:VJOURNAL\r\nUID:j\r\nSUMMARY:J\r\nEND:VJOURNAL\r\nEND:VCALENDAR\r\n";
        const props = (name: string, data: string) =>
            `<d:response><d:href>/calendars/alice/work/${name}</d:href><d:propstat><d:prop><d:getetag>"${name}"</d:getetag><c:calendar-data>${data}</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`;
        const bodies: string[] = [];
        globalThis.fetch = (async (_url: URL | RequestInfo, init?: RequestInit) => {
            bodies.push(String(init?.body));
            return new Response(
                `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">${props("e.ics", event)}${props("j.ics", journal)}<d:response><d:href>/calendars/alice/work/gone.ics</d:href><d:status>HTTP/1.1 404 Not Found</d:status></d:response><d:sync-token>t2</d:sync-token></d:multistatus>`,
                { status: 207 },
            );
        }) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", { token: "t" });
        const result = await client.sync(
            { id: "https://calendar.example/calendars/alice/work/", type: "calendar", name: "Work", components: ["event", "task"] },
            "t1",
        );
        await client.close();
        expect(bodies[0]).toContain("<d:sync-token>t1</d:sync-token>");
        expect(result.items.map((item) => [item.id, item.uid, item.etag])).toEqual([
            ["https://calendar.example/calendars/alice/work/e.ics", "e", '"e.ics"'],
        ]);
        expect(result.removed).toEqual(["https://calendar.example/calendars/alice/work/gone.ics"]);
        expect(result.syncToken).toBe("t2");
        expect(result.truncated).toBe(false);
    });
});

describe("CalDAV recurrence updates", () => {
    it("keeps unsupported parts on rename and rejects recurrence rewrites before PUT", async () => {
        for (const type of ["VEVENT", "VTODO"]) {
            const stored = ["BEGIN:VCALENDAR", `BEGIN:${type}`, "UID:recurring", "SUMMARY:Before", "DTSTART:20260803T090000Z", "RRULE:FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;", " BYSETPOS=-1", `END:${type}`, "END:VCALENDAR", ""].join("\r\n");
            const requests: RequestInit[] = [];
            globalThis.fetch = (async (_url: URL | RequestInfo, init?: RequestInit) => {
                requests.push(init ?? {});
                return init?.method === "GET" ? new Response(stored) : new Response(null, { headers: { etag: '"v2"' } });
            }) as typeof fetch;
            const client = CalDavClient("https://calendar.example/dav/", { username: "alice", password: "secret" });
            const item = parseICalendar(stored, "");
            const rename = { ...item, name: "After" };
            const id = "https://calendar.example/dav/item.ics";
            await client.update(id, '"v1"', (body) => patchICalendar(body, rename, buildICalendar(rename).body).body);
            expect(requests.map((request) => request.method)).toEqual(["GET", "PUT"]);
            expect(requests[1].body).toContain("SUMMARY:After");
            expect(requests[1].body).toContain(" BYSETPOS=-1");
            requests.length = 0;
            const changed = { ...item, recurrence: { ...item.recurrence!, interval: 2 } };
            await expect(client.update(id, '"v1"', (body) => patchICalendar(body, changed, buildICalendar(changed).body).body)).rejects.toEqual(new CalDavFailure("caldav:unsupported-update"));
            expect(requests.map((request) => request.method)).toEqual(["GET"]);
            requests.length = 0;
            // Direct replacement callers receive the same protection.
            await expect(client.update(id, '"v1"', buildICalendar(item).body)).rejects.toEqual(new CalDavFailure("caldav:unsupported-update"));
            expect(requests.map((request) => request.method)).toEqual(["GET"]);
            await client.close();
        }
    });

    it("allows rewriting rules made entirely of modelled parts", async () => {
        const stored = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:weeks\r\nSUMMARY:Weeks\r\nDTSTART:19970805T090000Z\r\nRRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,SU;WKST=SU\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
        const methods: string[] = [];
        globalThis.fetch = (async (_url: URL | RequestInfo, init?: RequestInit) => {
            methods.push(init?.method ?? "");
            return init?.method === "GET" ? new Response(stored) : new Response(null);
        }) as typeof fetch;
        const client = CalDavClient("https://calendar.example/dav/", { username: "alice", password: "secret" });
        await client.update("https://calendar.example/dav/weeks.ics", '"v1"', stored.replace("INTERVAL=2", "INTERVAL=3"));
        expect(methods).toEqual(["GET", "PUT"]);
        await client.close();
    });
});


it("keeps a lowercase WKST when editing a parsed recurrence", async () => {
    const stored = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:weeks\r\nSUMMARY:Weeks\r\nDTSTART:19970805T090000Z\r\nRRULE:freq=WEEKLY;interval=2;byday=TU,SU;wkst=su\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let written: string | undefined;
    globalThis.fetch = (async (_url: URL | RequestInfo, init?: RequestInit) => {
        if (init?.method === "GET") return new Response(stored);
        written = init?.body as string;
        return new Response(null);
    }) as typeof fetch;
    const client = CalDavClient("https://calendar.example/dav/", { username: "alice", password: "secret" });
    try {
        const item = parseICalendar(stored, "");
        expect(item.recurrence?.weekStart).toBe("SU");
        const changed = { ...item, recurrence: { ...item.recurrence!, interval: 3 } };
        await client.update("https://calendar.example/dav/weeks.ics", '"v1"', (body) => patchICalendar(body, changed, buildICalendar(changed).body).body);
        expect(written).toContain("RRULE:FREQ=WEEKLY;INTERVAL=3;BYDAY=TU,SU;WKST=SU\r\n");
    } finally {
        await client.close();
    }
});


describe("iCloud CalDAV host policy", () => {
    const credentials = { username: "alice", password: "app-password" };
    const service = "https://caldav.icloud.com";
    const partition = "https://p49-caldav.icloud.com";

    for (const redirected of [false, true]) {
        it(`discovers through iCloud ${redirected ? "redirects and" : "absolute"} hrefs and writes to the partition`, async () => {
            const requests: Array<{
                url: string;
                method: string;
                auth: string | null;
            }> = [];
            const fetch: DavFetch = async (url, init) => {
                const auth = new Headers(init.headers).get("authorization");
                requests.push({
                    url: url.href,
                    method: init.method ?? "GET",
                    auth,
                });
                if (!auth)
                    return new Response(null, {
                        status: 401,
                        headers: { "www-authenticate": 'Basic realm="iCloud"' },
                    });
                if (init.method === "PUT")
                    return new Response(null, { status: 201 });
                if (url.href === `${service}/dav/`) {
                    if (redirected)
                        return new Response(null, {
                            status: 307,
                            headers: { location: `${partition}/dav/` },
                        });
                    return new Response(
                        discovery.replace(
                            "/principals/alice/",
                            `${partition}/principals/alice/`,
                        ),
                        { status: 207 },
                    );
                }
                if (url.pathname === "/dav/")
                    return new Response(discovery, { status: 207 });
                if (url.pathname.includes("principals"))
                    return new Response(
                        principal.replace(
                            "/calendars/alice/",
                            `${partition}/calendars/alice/`,
                        ),
                        { status: 207 },
                    );
                return new Response(calendars, { status: 207 });
            };
            const client = new RealCalDavClient(
                `${service}/dav/`,
                credentials,
                15_000,
                { fetch },
            );
            try {
                const found = await client.discoverCalendars();
                expect(found[0]?.id).toBe(`${partition}/calendars/alice/work/`);
                // A fresh client also needs to accept cached partition calendar IDs.
                const writer = new RealCalDavClient(
                    `${service}/dav/`,
                    credentials,
                    15_000,
                    { fetch },
                );
                try {
                    expect(
                        await writer.create(found[0], "one", "data"),
                    ).toEqual({
                        id: `${partition}/calendars/alice/work/one.ics`,
                    });
                } finally {
                    await writer.close();
                }
                const basic = `Basic ${Buffer.from("alice:app-password").toString("base64")}`;
                expect(
                    requests.some(
                        (r) => new URL(r.url).origin === partition && r.auth === basic,
                    ),
                ).toBe(true);
                expect(requests.at(-1)).toEqual({
                    url: `${partition}/calendars/alice/work/one.ics`,
                    method: "PUT",
                    auth: basic,
                });
            } finally {
                await client.close();
            }
        });
    }

    it("allows service and partition URLs in both directions on the default HTTPS port", async () => {
        for (const origin of [service, partition]) {
            const client = new RealCalDavClient(origin, credentials);
            try {
                for (const target of [
                    service,
                    partition,
                    "https://p01-caldav.icloud.com:443",
                ]) {
                    expect(() =>
                        client.assertAllowed(new URL(target)),
                    ).not.toThrow();
                }
            } finally {
                await client.close();
            }
        }
    });

    for (const target of [
        "https://evil.example/",
        "https://www.icloud.com/",
        "https://carddav.icloud.com/",
        "https://p49-caldav.icloud.com.evil.example/",
        "https://evil-caldav.icloud.com/",
        "https://p49.caldav.icloud.com/",
        "https://p49-caldav.icloud.com:8443/",
        "https://p49-caldav.icloud.com./",
        "http://p49-caldav.icloud.com/",
        "https://127.0.0.1/",
    ]) {
        it(`rejects redirects and discovery hrefs to ${target} before sending credentials`, async () => {
            for (const redirected of [false, true]) {
                let calls = 0;
                const fetch: DavFetch = async () => {
                    calls += 1;
                    return redirected
                        ? new Response(null, {
                              status: 307,
                              headers: { location: target },
                          })
                        : new Response(
                              principal.replace("/calendars/alice/", target),
                              { status: 207 },
                          );
                };
                const client = new RealCalDavClient(
                    service,
                    { token: "secret" },
                    15_000,
                    { fetch },
                );
                try {
                    await expect(client.discoverCalendars()).rejects.toEqual(
                        new CalDavFailure(
                            target.startsWith("http:")
                                ? "caldav:https-required"
                                : "caldav:unsafe-redirect",
                        ),
                    );
                    expect(calls).toBe(1);
                } finally {
                    await client.close();
                }
            }
        });
    }

    it("does not grant iCloud trust to other configured services or ports", async () => {
        for (const origin of [
            "https://calendar.example",
            "https://www.icloud.com",
            `${service}:8443`,
            "http://caldav.icloud.com",
        ]) {
            const client = new RealCalDavClient(origin, credentials, 15_000, {
                allowInsecureHttp: true,
            });
            try {
                expect(() =>
                    client.assertAllowed(new URL(partition)),
                ).toThrow();
            } finally {
                await client.close();
            }
        }
    });

    it("keeps the redirect limit between trusted iCloud hosts", async () => {
        let calls = 0;
        const fetch: DavFetch = async (url) => {
            calls += 1;
            return new Response(null, {
                status: 307,
                headers: {
                    location: url.origin === service ? partition : service,
                },
            });
        };
        const client = new RealCalDavClient(service, credentials, 15_000, {
            fetch,
        });
        try {
            await expect(client.discoverCalendars()).rejects.toEqual(
                new CalDavFailure("caldav:too-many-redirects"),
            );
            expect(calls).toBe(6);
        } finally {
            await client.close();
        }
    });
});
