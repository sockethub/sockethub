import type {
    ActivityActor,
    ActivityObject,
    ActivityStream,
} from "@sockethub/schemas";
import { buildCanonicalContext } from "@sockethub/schemas/context";

import { PlatformSchema } from "./schema.js";
import type { XmppMamQuery } from "./types.js";

/**
 * Build a `query`/`mam` completion activity for a registered MAM query.
 *
 * Shared by the `<fin>`, IQ-error and timeout paths so all three are shaped (and
 * addressed) identically: the `actor` identifies the conversation the query
 * belonged to, and the `target` is the JID this side is addressed at in the
 * reply. `options.targetId` overrides the recorded `respondTo` (used by the
 * `<fin>`/error paths, which have the response stanza's `to`).
 */
export function mamCompletion(
    entry: XmppMamQuery,
    object: ActivityObject,
    options: { targetId?: string; error?: string } = {},
): ActivityStream {
    const actor: ActivityActor = entry.target ?? {
        id: entry.archive ?? "",
        type: "person",
    };
    const activity: ActivityStream = {
        "@context": buildCanonicalContext(PlatformSchema.contextUrl),
        type: "query",
        actor,
        target: {
            id: options.targetId ?? entry.respondTo ?? entry.archive ?? "",
            type: "person",
        },
        object,
    };
    if (options.error) {
        activity.error = options.error;
    }
    return activity;
}
