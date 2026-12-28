/** One-shot platform inspection. No server config, credentials or Redis access required. */
import { createLogger } from "@sockethub/logger";
import type { PlatformSession } from "@sockethub/schemas";
import { errorMessage } from "@sockethub/util/error";
import type { PlatformMetadata } from "./bootstrap/load-platforms.js";

const dummySession: PlatformSession = {
    log: createLogger("platform:dummy"),
    sendToClient: () => {},
    updateActor: async () => {},
};

// The parent's timeout ends with the parent, so don't outlive it.
process.on("disconnect", () => process.exit());

/** Marks our replies: platform code may send messages of its own. */
export type DiscoveryReply = { discovered: string } & (
    | PlatformMetadata
    | { error: string }
);
const reply = (message: DiscoveryReply) => process.send?.(message);

process.on("message", async (url: string) => {
    try {
        const P = await import(url);
        const { schema, config }: PlatformMetadata = new P.default(
            dummySession,
        );
        reply({ discovered: url, schema, config });
    } catch (err) {
        reply({ discovered: url, error: errorMessage(err) });
    }
});
