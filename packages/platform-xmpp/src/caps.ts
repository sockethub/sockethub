import { createHash } from "node:crypto";

import { MDS_DISPLAYED_NS } from "./constants.js";

/**
 * XEP-0115 Entity Capabilities.
 *
 * PEP servers only push a node's notifications to a resource that advertises
 * the node's `+notify` feature in its capabilities (XEP-0490 §4.3), so the
 * platform must include a `<c/>` in its presence and answer the resulting
 * disco#info query.
 */

export const CAPS_NS = "http://jabber.org/protocol/caps";
export const DISCO_INFO_NS = "http://jabber.org/protocol/disco#info";
export const CAPS_NODE = "https://sockethub.org/xmpp";
export const CAPS_HASH = "sha-1";

/** Advertise interest in the displayed node so the server pushes live events. */
export const MDS_DISPLAYED_NOTIFY = `${MDS_DISPLAYED_NS}+notify`;

export const CAPS_IDENTITY = {
    category: "client",
    type: "pc",
    name: "Sockethub",
} as const;

// XEP-0115 §7 requires the caps feature and XEP-0030 §3.1 the disco#info feature,
// in addition to the node's `+notify` (XEP-0490 §4.3).
export const CAPS_FEATURES: string[] = [
    CAPS_NS,
    DISCO_INFO_NS,
    MDS_DISPLAYED_NOTIFY,
];

/**
 * The XEP-0115 §5 verification string: base64(SHA-1) over the identity and the
 * sorted features, each terminated by `<`.
 */
export function capsVerification(): string {
    const identity = `${CAPS_IDENTITY.category}/${CAPS_IDENTITY.type}//${CAPS_IDENTITY.name}`;
    const verificationString =
        `${identity}<` +
        [...CAPS_FEATURES]
            .sort()
            .map((feature) => `${feature}<`)
            .join("");
    return createHash("sha1")
        .update(verificationString, "utf8")
        .digest("base64");
}

export const CAPS_VER = capsVerification();
