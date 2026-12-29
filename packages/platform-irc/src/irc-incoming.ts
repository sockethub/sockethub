import {
    DEFAULT_CHANTYPES,
    type IncomingCtcp,
    IrcToActivityStreams,
    isChannelName as isIrcChannelName,
} from "@sockethub/irc2as";
import type {
    ActivityStream,
    Logger,
    PlatformSendToClient,
    PlatformUpdateActor,
} from "@sockethub/schemas";
import { buildCanonicalContext } from "@sockethub/schemas/context";
import type { IrcSocketInstance } from "irc-socket-sasl";
import type { IrcJobTracker } from "./irc-job-tracker.js";
import type { IrcSession } from "./irc-session.js";
import { PlatformIrcSchema } from "./schema.js";

/**
 * irc2as puts numeric-reply text on `error`, not `object.content`. Reading
 * `object.content` throws, and the platform process treats that as fatal.
 * A non-empty string is required so a nick-change handler takes its failure
 * path instead of adopting a nick the server rejected.
 */
function ircFailureMessage(asObject: ActivityStream): string {
    if (typeof asObject.error === "string" && asObject.error.length > 0) {
        return asObject.error;
    }
    const content = asObject.object?.content;
    if (typeof content === "string" && content.length > 0) {
        return content;
    }
    return "IRC error";
}

function isNickAck(asObject: ActivityStream): boolean {
    return asObject.type === "update" && asObject.object?.type === "address";
}

export interface IrcIncomingOptions {
    log: Logger;
    session: IrcSession;
    jobs: IrcJobTracker;
    sendToClient: PlatformSendToClient;
    updateActor: PlatformUpdateActor;
}

/**
 * Lines from the IRC server. irc2as turns them into ActivityStreams; each
 * one either acknowledges a pending command or goes to the client.
 */
export class IrcIncoming {
    irc2as!: IrcToActivityStreams;
    private readonly log: Logger;
    private readonly session: IrcSession;
    private readonly jobs: IrcJobTracker;
    private readonly sendToClient: PlatformSendToClient;
    private readonly updateActor: PlatformUpdateActor;

    constructor(options: IrcIncomingOptions) {
        this.log = options.log;
        this.session = options.session;
        this.jobs = options.jobs;
        this.sendToClient = options.sendToClient;
        this.updateActor = options.updateActor;
    }

    /** Whether a channel name uses a prefix from the server's live CHANTYPES. */
    isChannelName(channelName: string): boolean {
        return this.irc2as
            ? this.irc2as.isChannelName(channelName)
            : isIrcChannelName(channelName, DEFAULT_CHANTYPES);
    }

    /**
     * Start translating lines from a newly connected client. `isupport` holds
     * the RPL_ISUPPORT lines it received before this call.
     */
    attach(client: IrcSocketInstance, server: string, isupport: string[] = []) {
        this.irc2as = new IrcToActivityStreams({
            server: server,
            contexts: buildCanonicalContext(PlatformIrcSchema.contextUrl),
        });
        for (const line of isupport) {
            this.irc2as.input(line);
        }
        client.on("data", (data: unknown) => {
            // The socket library sends `PING :ignored` when the server is
            // silent. That PONG acknowledges none of our commands.
            if (/^(:\S+ )?PONG (\S+ )?:?ignored$/.test(String(data).trim())) {
                return;
            }
            this.irc2as.input(data);
        });

        this.irc2as.events.on("incoming", (asObject: ActivityStream) => {
            this.onIncoming(asObject);
        });
        this.irc2as.events.on("ctcp", (ctcp: IncomingCtcp) => {
            this.onCtcp(ctcp);
        });
        this.irc2as.events.on("unprocessed", (s: string) => {
            this.log.debug(`unprocessed irc message:> ${s}`);
        });
        // irc2as delivers an AS object of type `error` here, not an Error.
        this.irc2as.events.on("error", (asObject: ActivityStream) => {
            const message = ircFailureMessage(asObject);
            this.log.debug(`message error response ${message}`);
            this.jobs.error(message);
        });
        this.irc2as.events.on("pong", (timestamp: string) => {
            this.log.debug(`received PONG at ${timestamp}`);
            this.jobs.pong();
        });
        this.irc2as.events.on("ping", (timestamp: string) => {
            this.log.debug(`received PING at ${timestamp}`);
            this.session.client?.raw("PONG");
        });
    }

    private onIncoming(asObject: ActivityStream) {
        const fromThisConnection =
            typeof asObject.actor === "object" &&
            typeof asObject.actor.name === "string" &&
            this.session.handledActors.has(asObject.actor.id);
        // Only a matching nick-change acknowledgement completes a nickAck
        // job. Other self-originated traffic (for example a server-forced
        // rename while a send waits on PONG) must still be delivered.
        if (fromThisConnection && isNickAck(asObject)) {
            if (!this.jobs.nickChanged()) {
                void this.adoptForcedNickChange(asObject);
            }
            return;
        }
        this.deliver(asObject);
    }

    private deliver(asObject: ActivityStream) {
        this.log.debug(`calling sendToClient for ${asObject.actor.id}`, [
            ...this.session.handledActors.keys(),
        ]);
        this.sendToClient(asObject);
    }

    /** The server renamed this connection without a pending nick change. */
    private async adoptForcedNickChange(asObject: ActivityStream) {
        const credentials = this.session.credentials;
        if (
            !credentials ||
            typeof asObject.target?.name !== "string" ||
            typeof asObject.actor?.id !== "string"
        ) {
            this.deliver(asObject);
            return;
        }

        const newNick = asObject.target.name;
        const server = credentials.object.server;
        const previousNick = credentials.object.nick;
        const previousActorId = credentials.actor.id;
        const previousActorName = credentials.actor.name;

        credentials.object.nick = newNick;
        credentials.actor.id = `${newNick}@${server}`;
        credentials.actor.name = newNick;
        // The socket holds the new nick whatever happens below.
        this.session.setSocketNick(credentials.actor.id);

        try {
            await this.updateActor(credentials);
        } catch (err) {
            // The parent did not re-key the worker, so keep the stored
            // identity (a renamed copy in this session's store is harmless).
            // Deliver the rename with the error: a plain rename tells the
            // client to move its replay state, and its next reconnect would
            // then save this connection's secret over the account already
            // stored at the new nick.
            this.log.error("failed to adopt forced nick change", err);
            credentials.object.nick = previousNick;
            credentials.actor.id = previousActorId;
            credentials.actor.name = previousActorName;
            this.sendToClient({
                ...asObject,
                error: err instanceof Error ? err.message : String(err),
            });
            return;
        }

        this.deliver(asObject);
    }

    /**
     * Non-ACTION CTCP traffic is addressed to the client software, not the
     * user, so none of it reaches the client (#551). Answer the two requests
     * every IRC client answers; log the rest. Client-initiated CTCP is
     * tracked in #1252.
     */
    private onCtcp(ctcp: IncomingCtcp) {
        if (ctcp.kind !== "request") {
            this.log.debug(
                `ignoring ctcp ${ctcp.command} reply from ${ctcp.from}`,
            );
            return;
        }
        let reply: string | undefined;
        if (ctcp.command === "VERSION") {
            reply = `VERSION Sockethub ${PlatformIrcSchema.version}`;
        } else if (ctcp.command === "PING") {
            reply = `PING ${ctcp.args}`;
        }
        if (reply === undefined) {
            this.log.debug(
                `ignoring ctcp ${ctcp.command} request from ${ctcp.from}`,
            );
            return;
        }
        // `from` and `args` came off a single IRC line, so they cannot
        // carry a line break.
        const client = this.session.client;
        if (!client) return;
        // Anyone can send these at any rate. Answering all of them would let
        // them get this connection closed for flooding.
        if (!this.jobs.hasRoom()) {
            this.log.debug(`too busy to answer ctcp from ${ctcp.from}`);
            return;
        }
        client.raw(`NOTICE ${ctcp.from} :\u0001${reply}\u0001`);
        // Some servers answer 401 when the requester has already left. That
        // must not fail a command the client is waiting on.
        this.jobs.awaitPong(() => {});
        client.raw(`PING ${ctcp.command}`);
    }
}
