import {
    asArray,
    type DavAuthentication,
    DavClient,
    DavFailure,
    type DavNetworkOptions,
    davHref,
    propertyHref,
    propertyText,
    rejectDavResponse,
    successfulProps,
} from "@sockethub/dav";
import {
    isRecurrenceUpdateSupported,
    isUpdateSupported,
    parseICalendar,
    RecurrenceLimitError,
    RecurrenceZones,
} from "./ical.js";
import type {
    CalendarDescription,
    CalendarItem,
    CalendarSyncResult,
    QueryInput,
} from "./types.js";

const DAV_PROPS = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
  <d:prop><d:current-user-principal/><c:calendar-home-set/></d:prop>
</d:propfind>`;
const CALENDAR_PROPS = `<?xml version="1.0" encoding="utf-8"?>
<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/">
  <d:prop><d:resourcetype/><d:displayname/><a:calendar-color/><c:supported-calendar-component-set/></d:prop>
</d:propfind>`;
const calDavTime = (value: string) => {
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime()))
        throw new CalDavFailure("caldav:invalid-query");
    return parsed
        .toISOString()
        .replaceAll("-", "")
        .replaceAll(":", "")
        .replace(/\.\d{3}Z$/, "Z");
};
const queryBody = (query: QueryInput) => `<?xml version="1.0" encoding="utf-8"?>
<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
 <d:prop><d:getetag/><c:calendar-data/></d:prop>
 <c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="${query.type === "task" ? "VTODO" : "VEVENT"}">${query.startTime || query.endTime ? `<c:time-range${query.startTime ? ` start="${calDavTime(query.startTime)}"` : ""}${query.endTime ? ` end="${calDavTime(query.endTime)}"` : ""}/>` : ""}</c:comp-filter></c:comp-filter></c:filter>
</c:calendar-query>`;

// Calendar collections may also hold journals or free-busy data; sync skips
// them because the platform only models events and tasks.
const HAS_EVENT_OR_TASK = /^BEGIN:(?:VEVENT|VTODO)\r?$/m;

export const CalDavFailure = DavFailure;

function isICloudCalDavUrl(url: URL): boolean {
    return (
        url.protocol === "https:" &&
        url.port === "" &&
        /^(?:p[0-9]+-)?caldav\.icloud\.com$/.test(url.hostname)
    );
}

function calendarItem(
    data: string,
    id: string,
    etag: unknown,
    zones: RecurrenceZones,
    action: "query" | "sync",
): CalendarItem | undefined {
    try {
        const item = parseICalendar(
            data,
            id,
            typeof etag === "string" ? etag : undefined,
            zones,
        );
        // Response schema requires startTime on events. Feeds already skip
        // these; returning one here would drop the whole collection.
        if (item.type === "event" && !item.startTime) return undefined;
        return item;
    } catch (error) {
        if (action === "sync" && error instanceof RecurrenceLimitError)
            throw new CalDavFailure("caldav:sync-limit-exceeded");
        throw new CalDavFailure("caldav:invalid-response");
    }
}

export class CalDavClient extends DavClient {
    constructor(
        url: string,
        authentication: DavAuthentication,
        timeoutMs = 15_000,
        networkOptions: DavNetworkOptions = {},
    ) {
        super(url, authentication, "caldav", timeoutMs, networkOptions);
    }

    override assertAllowed(url: URL): void {
        // iCloud discovery uses both the service host and account partition hosts.
        if (isICloudCalDavUrl(this.serviceUrl) && isICloudCalDavUrl(url))
            return;
        super.assertAllowed(url);
    }

    async discoverCalendars(): Promise<CalendarDescription[]> {
        try {
            return await this.discoverFrom(this.serviceUrl);
        } catch (error) {
            if (
                !(error instanceof CalDavFailure) ||
                !["caldav:not-found", "caldav:not-caldav"].includes(error.code)
            ) {
                throw error;
            }
            const wellKnown = new URL("/.well-known/caldav", this.serviceUrl);
            if (wellKnown.href === this.serviceUrl.href) throw error;
            return await this.discoverFrom(wellKnown);
        }
    }

    private async discoverFrom(entryUrl: URL): Promise<CalendarDescription[]> {
        const initial = await this.propfind(entryUrl, 0, DAV_PROPS);
        const initialProps = successfulProps(initial[0] ?? {});
        let homeHref = propertyHref(initialProps["calendar-home-set"]);
        if (!homeHref) {
            const principalHref = propertyHref(
                initialProps["current-user-principal"],
            );
            if (!principalHref) throw new CalDavFailure("caldav:not-caldav");
            const principalUrl = new URL(principalHref, entryUrl);
            this.assertAllowed(principalUrl);
            const principal = await this.propfind(principalUrl, 0, DAV_PROPS);
            homeHref = propertyHref(
                successfulProps(principal[0] ?? {})["calendar-home-set"],
            );
        }
        if (!homeHref) throw new CalDavFailure("caldav:not-caldav");
        const homeUrl = new URL(homeHref, entryUrl);
        this.assertAllowed(homeUrl);
        const responses = await this.propfind(homeUrl, 1, CALENDAR_PROPS);
        const calendars: CalendarDescription[] = [];
        for (const response of responses) {
            const props = successfulProps(response);
            const resourceType = props.resourcetype as
                | Record<string, unknown>
                | undefined;
            if (!resourceType || !("calendar" in resourceType)) continue;
            const responseHref = davHref(response.href);
            if (!responseHref) continue;
            const calendarUrl = new URL(responseHref, homeUrl);
            this.assertAllowed(calendarUrl);
            const supported = props["supported-calendar-component-set"] as
                | Record<string, unknown>
                | undefined;
            const comps = asArray(
                supported?.comp as
                    | Record<string, unknown>
                    | Record<string, unknown>[],
            );
            const names = comps.map((comp) =>
                String(comp["@_name"] ?? "").toUpperCase(),
            );
            const components: Array<"event" | "task"> = [];
            // Absence means the server accepts all component types (RFC 4791 5.2.3).
            if (!supported || names.includes("VEVENT"))
                components.push("event");
            if (!supported || names.includes("VTODO")) components.push("task");
            calendars.push({
                id: calendarUrl.href,
                type: "calendar",
                name:
                    typeof props.displayname === "string"
                        ? props.displayname
                        : calendarUrl.pathname,
                ...(typeof props["calendar-color"] === "string"
                    ? { color: props["calendar-color"] }
                    : {}),
                components,
            });
        }
        return calendars;
    }

    async create(
        calendar: CalendarDescription,
        uid: string,
        body: string,
    ): Promise<{ id: string; etag?: string }> {
        const resource = new URL(
            `${encodeURIComponent(uid)}.ics`,
            calendar.id.endsWith("/") ? calendar.id : `${calendar.id}/`,
        );
        this.assertAllowed(resource);
        const response = await this.request(resource, {
            method: "PUT",
            headers: {
                "content-type": "text/calendar; charset=utf-8",
                "if-none-match": "*",
            },
            body,
        });
        if (response.status === 412)
            return rejectDavResponse(response, "caldav:conflict");
        if (response.status === 404)
            return rejectDavResponse(response, "caldav:not-found");
        if (!response.ok)
            return rejectDavResponse(response, "caldav:create-failed");
        await response.body?.cancel().catch(() => {});
        const location = response.headers.get("location");
        const finalUrl = location ? new URL(location, resource) : resource;
        this.assertAllowed(finalUrl);
        return {
            id: finalUrl.href,
            etag: response.headers.get("etag") ?? undefined,
        };
    }

    async query(
        calendar: CalendarDescription,
        query: QueryInput = {},
    ): Promise<CalendarItem[]> {
        const types = query.type ? [query.type] : calendar.components;
        const items: CalendarItem[] = [];
        const zones = new RecurrenceZones();
        for (const type of types) {
            const response = await this.request(new URL(calendar.id), {
                method: "REPORT",
                headers: {
                    depth: "1",
                    "content-type": "application/xml; charset=utf-8",
                },
                body: queryBody({ ...query, type }),
            });
            if (response.status !== 207) {
                await response.body?.cancel().catch(() => {});
                throw new CalDavFailure("caldav:query-failed");
            }
            for (const item of await this.readMultistatus(response)) {
                const props = successfulProps(item);
                const itemHref = davHref(item.href);
                const data = propertyText(props["calendar-data"]);
                if (!itemHref || data === undefined) continue;
                const parsed = calendarItem(
                    data,
                    new URL(itemHref, calendar.id).href,
                    props.getetag,
                    zones,
                    "query",
                );
                if (parsed) items.push(parsed);
            }
        }
        return items;
    }

    /**
     * Incremental sync (RFC 6578). Without `syncToken`, lists every event and
     * task in the calendar; with one, lists only what changed since then.
     */
    async sync(
        calendar: CalendarDescription,
        syncToken?: string,
        pageSize?: number,
    ): Promise<CalendarSyncResult> {
        const { resources, ...result } = await this.syncResources(
            new URL(calendar.id),
            {
                namespaces: 'xmlns:c="urn:ietf:params:xml:ns:caldav"',
                data: "c:calendar-data",
                multiget: "c:calendar-multiget",
                pageSize,
            },
            syncToken,
        );
        const zones = new RecurrenceZones();
        return {
            ...result,
            items: resources
                .filter((resource) => HAS_EVENT_OR_TASK.test(resource.data))
                .map((resource) =>
                    calendarItem(
                        resource.data,
                        resource.id,
                        resource.etag,
                        zones,
                        "sync",
                    ),
                )
                .filter((item) => item !== undefined),
        };
    }

    /**
     * Replace a resource if its ETag still matches. `body` is either the new
     * resource or a function that builds it from the stored one, so changes
     * can be applied without losing what the item model does not carry.
     */
    async update(
        id: string,
        etag: string,
        body: string | ((stored: string) => string),
    ): Promise<{ id: string; etag?: string }> {
        const resource = new URL(id);
        this.assertAllowed(resource);
        const current = await this.request(resource, {
            method: "GET",
            headers: { "if-match": etag },
        });
        if (current.status === 412)
            return rejectDavResponse(current, "caldav:conflict");
        if (current.status === 404)
            return rejectDavResponse(current, "caldav:not-found");
        if (!current.ok)
            return rejectDavResponse(current, "caldav:update-failed");
        const stored = await this.readResponseText(current);
        if (!isUpdateSupported(stored))
            throw new CalDavFailure("caldav:unsupported-update");
        const replacement = typeof body === "function" ? body(stored) : body;
        if (!isRecurrenceUpdateSupported(stored, replacement))
            throw new CalDavFailure("caldav:unsupported-update");
        const response = await this.request(resource, {
            method: "PUT",
            headers: {
                "content-type": "text/calendar; charset=utf-8",
                "if-match": etag,
            },
            body: replacement,
        });
        if (response.status === 412)
            return rejectDavResponse(response, "caldav:conflict");
        if (response.status === 404)
            return rejectDavResponse(response, "caldav:not-found");
        if (!response.ok)
            return rejectDavResponse(response, "caldav:update-failed");
        await response.body?.cancel().catch(() => {});
        return {
            id: resource.href,
            etag: response.headers.get("etag") ?? undefined,
        };
    }

    async delete(id: string, etag: string): Promise<void> {
        const resource = new URL(id);
        this.assertAllowed(resource);
        const response = await this.request(resource, {
            method: "DELETE",
            headers: { "if-match": etag },
        });
        if (response.status === 412)
            return rejectDavResponse(response, "caldav:conflict");
        if (response.status === 404)
            return rejectDavResponse(response, "caldav:not-found");
        if (!response.ok)
            return rejectDavResponse(response, "caldav:delete-failed");
        await response.body?.cancel().catch(() => {});
    }
}
