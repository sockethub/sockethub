import type { ActivityObject, ActivityStream } from "@sockethub/schemas";
import { buildCanonicalContext } from "@sockethub/schemas/context";

import { PlatformSchema } from "./schema.js";

/**
 * Build an account-self `query` completion: the actor and target are the
 * account's own bare JID (the platform answers its own `displayed`/`server-info`
 * queries this way). Shared by the reply handlers and the per-query timeout.
 */
export function accountCompletion(
    bareJid: string,
    object: ActivityObject,
    error?: string,
): ActivityStream {
    const activity: ActivityStream = {
        "@context": buildCanonicalContext(PlatformSchema.contextUrl),
        type: "query",
        actor: { id: bareJid, type: "person" },
        target: { id: bareJid, type: "person" },
        object,
    };
    if (error) {
        activity.error = error;
    }
    return activity;
}
