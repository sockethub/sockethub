/**
 * The Wayback Machine fallback: find the closest snapshot of a page and
 * build the URL that returns it as originally captured.
 */

/** The availability API. Injectable so tests can use a local stand-in. */
export const WAYBACK_AVAILABILITY_URL = "https://archive.org/wayback/available";
/** Snapshot base; `<base>/<timestamp>id_/<page URL>` returns the raw capture. */
export const WAYBACK_SNAPSHOT_BASE = "https://web.archive.org/web";

/** The availability answer is a few hundred bytes. */
export const MAX_AVAILABILITY_BYTES = 64 * 1024;

export interface Snapshot {
    /** Fetch this for the page as captured, without the Wayback toolbar. */
    rawUrl: string;
    /** The snapshot a person would open. */
    url: string;
    /** ISO 8601 capture time. */
    time: string;
}

export function availabilityUrl(base: string, pageUrl: string): string {
    return `${base}?url=${encodeURIComponent(pageUrl)}`;
}

/**
 * Read the availability API's answer. Only a snapshot that is available and
 * was captured with HTTP 200 is used.
 */
export function parseAvailability(
    body: string,
    pageUrl: string,
    snapshotBase: string,
): Snapshot | undefined {
    let closest: Record<string, unknown> | undefined;
    try {
        closest = JSON.parse(body)?.archived_snapshots?.closest;
    } catch {
        return undefined;
    }
    if (!closest || closest.available !== true) return undefined;
    if (String(closest.status) !== "200") return undefined;
    const timestamp = String(closest.timestamp ?? "");
    if (!/^\d{14}$/.test(timestamp)) return undefined;
    const t = timestamp;
    return {
        rawUrl: `${snapshotBase}/${t}id_/${pageUrl}`,
        url: `${snapshotBase}/${t}/${pageUrl}`,
        time: `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(8, 10)}:${t.slice(10, 12)}:${t.slice(12, 14)}Z`,
    };
}
