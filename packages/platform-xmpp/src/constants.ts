/**
 * Runtime constants for the XMPP platform.
 *
 * These live outside `types.ts` (which is types-only) so the module can be
 * imported for its shapes without pulling in runtime values.
 */

/** XEP-0280 Message Carbons namespace. */
export const CARBONS_NS = "urn:xmpp:carbons:2";

/** XEP-0297 Stanza Forwarding namespace (used by Carbons and MAM). */
export const FORWARD_NS = "urn:xmpp:forward:0";

/** XEP-0490 namespace: the private PEP node holding the displayed state. */
export const MDS_DISPLAYED_NS = "urn:xmpp:mds:displayed:0";

/** XEP-0359 stanza-id namespace (the payload of a displayed item). */
export const STANZA_ID_NS = "urn:xmpp:sid:0";

/** XEP-0060 pubsub namespace (used by the displayed catch-up and publish IQs). */
export const PUBSUB_NS = "http://jabber.org/protocol/pubsub";
export const PUBSUB_EVENT_NS = `${PUBSUB_NS}#event`;

/** XEP-0060 publish-options feature; the client must confirm it before publishing (XEP-0490 §7). */
export const PUBSUB_PUBLISH_OPTIONS_FEATURE =
    "http://jabber.org/protocol/pubsub#publish-options";

/**
 * Prefixes of the IQ ids this platform generates. Shared between `index.ts`
 * (which mints them) and `incoming-handlers.ts` (which routes replies), so the
 * two cannot drift apart.
 */
export const IQ_ID_ROOM_INFO = "room_info_";
export const IQ_ID_MAM = "mam_";
export const IQ_ID_ATTENDANCE = "attendance_";
export const IQ_ID_ROSTER = "roster_";
export const IQ_ID_DISPLAYED_QUERY = "displayed_query_";
export const IQ_ID_DISPLAYED_PUBLISH = "displayed_publish_";
export const IQ_ID_SERVER_INFO = "server_info_";
export const IQ_ID_CARBONS = "carbons_";
