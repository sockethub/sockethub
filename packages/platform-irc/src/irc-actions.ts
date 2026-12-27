import {
    DEFAULT_CHANTYPES,
    isChannelName as isIrcChannelName,
} from "@sockethub/irc2as";
import type {
    ActivityStream,
    Logger,
    PlatformCallback,
    PlatformPrepareActorUpdate,
    PlatformUpdateActor,
} from "@sockethub/schemas";
import type { IrcJobTracker } from "./irc-job-tracker.js";
import { ircLineBreakError } from "./irc-line.js";
import type { IrcSession } from "./irc-session.js";
import type { PlatformIrcCredentialsObject } from "./types.js";

const BARE_ROOM_ERROR =
    "IRC room targets must be server-qualified as '<channel>@server'";

/**
 * Resolve an activity target to its IRC recipient (channel or nick).
 *
 * Targets are server-qualified for consistency with what the platform emits
 * (see irc2as): rooms are addressed as `<channel>@server` and users
 * (private messages) as
 * `nick@server` — the same `@server` suffix for both. Returns `null` for a
 * `room` target that isn't server-qualified (a bare channel) or whose channel
 * prefix is not accepted by the supplied channel-name predicate.
 *
 * @param target activity stream target (`job.target`)
 * @param isChannelName predicate for the server's live CHANTYPES
 * @returns the IRC channel (`#channel`, `&channel`, ...) or nick, or `null`
 */
export function resolveIrcTarget(
    target?: {
        id?: string;
        name?: string;
        type?: string;
    },
    isChannelName: (channelName: string) => boolean = (channelName) =>
        isIrcChannelName(channelName, DEFAULT_CHANTYPES),
): string | null {
    const id = target?.id ?? "";
    const at = id.lastIndexOf("@");
    if (target?.type === "room") {
        if (at <= 0 || at === id.length - 1) {
            // bare channel (no server) — rejected for consistency with inbound
            return null;
        }
        // <channel>@server -> <channel>. Splitting at the final `@` preserves
        // any `@` characters that are part of the IRC channel name.
        const channel = id.slice(0, at);
        return isChannelName(channel) ? channel : null;
    }
    // nick@server -> nick (private message); otherwise pass through
    return at !== -1 ? id.slice(0, at) : id;
}

export interface OutgoingMessage {
    /** Set when the text starts a `/me` or `/notice` command. */
    type?: "me" | "notice";
    content: string;
}

/**
 * Read a `/me` or `/notice` command out of message text. Text with no
 * command is trimmed; text with any other command is left unchanged.
 */
export function parseOutgoingMessage(content: string): OutgoingMessage {
    const match = /(\/\w+)\s*([\s\S]*)/.exec(content);
    if (!match) {
        return { content: content.trim() };
    }
    const cmd = match[1].substring(1).toUpperCase();
    const msg = match[2].trim();
    if (cmd === "ME") {
        return { type: "me", content: msg };
    }
    if (cmd === "NOTICE") {
        return { type: "notice", content: msg };
    }
    return { content };
}

/** A copy of `credentials` as they would read after renaming to `nick`. */
function renamedCredentials(
    credentials: PlatformIrcCredentialsObject,
    nick: string,
): PlatformIrcCredentialsObject {
    const proposed = structuredClone(credentials);
    proposed.object.nick = nick;
    proposed.actor = {
        ...proposed.actor,
        id: `${nick}@${credentials.object.server}`,
        name: nick,
    };
    return proposed;
}

export interface IrcActionsOptions {
    log: Logger;
    session: IrcSession;
    jobs: IrcJobTracker;
    updateActor: PlatformUpdateActor;
    prepareActorUpdate: () => PlatformPrepareActorUpdate | undefined;
    isChannelName: (channelName: string) => boolean;
}

/**
 * The Sockethub verbs that run on a connected session, and the channels
 * this connection has joined.
 */
export class IrcActions {
    private readonly channels = new Set<string>();
    /** Channels joined when the socket dropped, not yet joined again. */
    private readonly lostChannels = new Set<string>();
    private readonly log: Logger;
    private readonly session: IrcSession;
    private readonly jobs: IrcJobTracker;
    private readonly options: IrcActionsOptions;

    constructor(options: IrcActionsOptions) {
        this.log = options.log;
        this.session = options.session;
        this.jobs = options.jobs;
        this.options = options;
    }

    /** The socket dropped, and the server's record of our channels with it. */
    connectionLost() {
        for (const channel of this.channels) {
            this.lostChannels.add(channel);
        }
        this.channels.clear();
    }

    /** No reconnect is coming, so there is nothing to join again. */
    forgetLostChannels() {
        this.lostChannels.clear();
    }

    /**
     * Join the channels a dropped socket was in. One at a time, so a long
     * list does not trip the server's flood protection. `done` is not called
     * if the new socket drops too; the next reconnect picks up what is left.
     */
    rejoin(
        onRefused: (channel: string, err: string) => void,
        done: () => void,
    ) {
        const client = this.session.client;
        const [channel] = this.lostChannels;
        if (!client || channel === undefined) {
            return done();
        }
        this.jobs.awaitPong((err) => {
            if (this.session.client !== client) return;
            // Not there any more when the client left it in the meantime.
            if (this.lostChannels.delete(channel)) {
                if (err) {
                    onRefused(channel, err);
                } else {
                    this.channels.add(channel);
                }
            }
            this.rejoin(onRefused, done);
        });
        client.raw(["JOIN", channel]);
        client.raw("PING rejoin");
    }

    join(job: ActivityStream, done: PlatformCallback) {
        this.log.debug(`join() called for ${job.actor.id}`);
        const lineBreakError = ircLineBreakError([
            job.actor.name,
            job.target.id,
            job.target.name,
        ]);
        if (lineBreakError) return done(lineBreakError);
        this.session.getClient(job.actor.id, false, (err, client) => {
            if (err) {
                return done(err);
            }
            const resolved = this.resolveRoomChannel(job.target);
            if ("error" in resolved) {
                return done(resolved.error);
            }
            const { channel } = resolved;
            if (this.channels.has(channel)) {
                this.log.debug(`channel ${channel} already joined`);
                return done();
            }
            this.jobs.awaitPong((err) => {
                if (err) {
                    return done(err);
                }
                this.log.debug(`joined ${channel}`);
                this.channels.add(channel);
                done();
            });
            this.log.debug(`sending join ${channel}`);
            client.raw(["JOIN", channel]);
            client.raw(`PING ${job.actor.name}`);
        });
    }

    leave(job: ActivityStream, done: PlatformCallback) {
        this.log.debug(`leave() called for ${job.actor.name}`);
        const lineBreakError = ircLineBreakError([
            job.target.id,
            job.target.name,
        ]);
        if (lineBreakError) return done(lineBreakError);
        this.session.getClient(job.actor.id, false, (err, client) => {
            if (err) {
                return done(err);
            }
            const resolved = this.resolveRoomChannel(job.target);
            if ("error" in resolved) {
                return done(resolved.error);
            }
            const { channel } = resolved;
            this.log.debug(`left ${channel}`);
            this.channels.delete(channel);
            this.lostChannels.delete(channel);
            client.raw(["PART", channel]);
            // leave() does not wait for the server, but a rejected PART (442)
            // must not fail the command that runs next.
            this.jobs.awaitPong(() => {});
            client.raw(`PING ${job.actor.name}`);
            done();
        });
    }

    send(job: ActivityStream, done: PlatformCallback) {
        this.log.debug(
            `send() called for ${job.actor.id} target: ${job.target.id}`,
        );
        const lineBreakError = ircLineBreakError([
            job.actor.name,
            job.target.id,
            job.target.name,
            job.object?.content,
        ]);
        if (lineBreakError) return done(lineBreakError);
        this.session.getClient(job.actor.id, false, async (err, client) => {
            if (err) {
                return done(err);
            }
            if (typeof job.object.content !== "string") {
                return done("cannot send message with no object.content");
            }
            let recipient: string;
            if (job.target?.type === "room") {
                const resolved = this.resolveRoomChannel(job.target);
                if ("error" in resolved) {
                    return done(resolved.error);
                }
                recipient = resolved.channel;
            } else {
                const resolved = resolveIrcTarget(
                    job.target,
                    this.options.isChannelName,
                );
                if (!resolved) {
                    return done(BARE_ROOM_ERROR);
                }
                recipient = resolved;
            }

            const outgoing = parseOutgoingMessage(job.object.content);
            if (outgoing.type) {
                job.object.type = outgoing.type;
            }
            job.object.content = outgoing.content;

            if (job.object.type === "me") {
                // CTCP ACTION: the payload is wrapped in \x01 delimiters
                client.raw(
                    `PRIVMSG ${recipient} :\x01ACTION ${job.object.content}\x01`,
                );
            } else if (job.object.type === "notice") {
                client.raw(`NOTICE ${recipient} :${job.object.content}`);
            } else if (this.isJoined(recipient)) {
                client.raw(`PRIVMSG ${recipient} :${job.object.content}`);
            } else {
                return done(
                    "cannot send message to a channel of which you've not first joined.",
                );
            }
            this.jobs.awaitPong(done);
            client.raw(`PING ${job.actor.name}`);
        });
    }

    /** Change the room topic, or this connection's nick. */
    update(
        job: ActivityStream,
        credentials: PlatformIrcCredentialsObject,
        done: PlatformCallback,
    ) {
        this.log.debug(`update() called for ${job.actor.id}`);
        const lineBreakError = ircLineBreakError([
            job.actor.name,
            job.target.id,
            job.target.name,
            job.object?.content,
        ]);
        if (lineBreakError) return done(lineBreakError);
        this.session.getClient(job.actor.id, false, async (err, client) => {
            if (err) {
                return done(err);
            }
            if (job.object.type === "address") {
                this.log.debug(
                    `changing nick from ${job.actor.name} to ${job.target.name}`,
                );
                // Refuse a collision before NICK reaches the server. The
                // credential check used to run only after the server
                // accepted the nick, so a refusal left this connection on
                // the new nick while the client was told the rename failed.
                // Without the check, NICK is queued synchronously.
                const prepareActorUpdate = this.options.prepareActorUpdate();
                if (prepareActorUpdate) {
                    const proposed = renamedCredentials(
                        credentials,
                        job.target.name,
                    );
                    try {
                        await prepareActorUpdate(proposed);
                    } catch (updateErr) {
                        const message =
                            updateErr instanceof Error
                                ? updateErr.message
                                : String(updateErr);
                        return done(message);
                    }
                }
                // Do not mark the requested nick as ours until the server
                // accepts it. Doing so earlier consumes that nick's live
                // traffic as this job's completion, so a taken nick can be
                // reported as a successful change and those messages never
                // reach the client.
                this.jobs.awaitNickAck(async (err) => {
                    if (err) {
                        return done(err);
                    }
                    await this.adoptRequestedNick(
                        credentials,
                        job.target.name,
                        done,
                    );
                });
                client.raw(["NICK", job.target.name]);
            } else if (job.object.type === "topic") {
                const resolved = this.resolveRoomChannel(job.target);
                if ("error" in resolved) {
                    return done(resolved.error);
                }
                const { channel } = resolved;
                this.log.debug(`changing topic in channel ${channel}`);
                this.jobs.awaitPong(done);
                client.raw(["topic", channel, job.object.content]);
            } else {
                return done(`unknown update action: ${job.object.type}`);
            }
            client.raw(`PING ${job.actor.name}`);
        });
    }

    /** List channels, or the people in one channel. */
    query(job: ActivityStream, done: PlatformCallback) {
        this.log.debug(`query() called for ${job.actor.id}`);
        const lineBreakError = ircLineBreakError([
            job.target?.name,
            job.target?.id,
            job.object?.name,
        ]);
        if (lineBreakError) return done(lineBreakError);
        this.session.getClient(job.actor.id, false, (err, client) => {
            if (err) {
                return done(err);
            }

            if (job.object.type === "channels") {
                // Optional `object.name` is the LIST mask (e.g. "#sockethub*").
                // irc2as collects RPL_LIST (322) rows and emits one `channels`
                // message on RPL_LISTEND (323).
                const mask = job.object.name;
                if (
                    mask !== undefined &&
                    (typeof mask !== "string" ||
                        mask.length === 0 ||
                        /\s/.test(mask))
                ) {
                    return done(
                        "IRC LIST mask must be a single non-empty parameter without spaces",
                    );
                }
                this.log.debug(`query() - sending LIST ${mask ?? ""}`);
                client.raw(mask ? ["LIST", mask] : ["LIST"]);
                done();
            } else if (job.object.type === "attendance") {
                // `resolveRoomChannel` rejects a bare (non server-qualified)
                // room target and a prefix outside the server's CHANTYPES, so
                // we never emit a bare `NAMES` (no channel argument): IRC
                // servers answer that with the entire network channel list,
                // flooding the client with presence for rooms it never joined.
                // See sockethub/sockethub#1085.
                const resolved = this.resolveRoomChannel(job.target);
                if ("error" in resolved) {
                    return done(resolved.error);
                }
                const { channel } = resolved;
                this.log.debug(`query() - sending NAMES for ${channel}`);
                client.raw(["NAMES", channel]);
                done();
            } else {
                done(`unknown 'type' '${job.object.type}'`);
            }
        });
    }

    private resolveRoomChannel(target?: {
        id?: string;
        name?: string;
        type?: string;
    }): { channel: string } | { error: string } {
        const id = target?.id ?? "";
        const at = id.lastIndexOf("@");
        if (at <= 0 || at === id.length - 1) {
            return { error: BARE_ROOM_ERROR };
        }
        const channel = id.slice(0, at);
        if (!this.options.isChannelName(channel)) {
            return {
                error: `IRC channel '${channel}' is not allowed by the server's CHANTYPES`,
            };
        }
        return { channel };
    }

    private isJoined(recipient: string) {
        if (this.options.isChannelName(recipient)) {
            return this.channels.has(recipient);
        }
        // usernames are always OK to send to
        return true;
    }

    /** The server accepted the NICK; move the session to the new actor. */
    private async adoptRequestedNick(
        credentials: PlatformIrcCredentialsObject,
        newNick: string,
        done: PlatformCallback,
    ) {
        const previousNick = credentials.object.nick;
        const previousActorId = credentials.actor.id;
        const previousActorName = credentials.actor.name;
        credentials.object.nick = newNick;
        credentials.actor.id = `${newNick}@${credentials.object.server}`;
        credentials.actor.name = newNick;
        this.session.credentials = credentials;
        try {
            await this.options.updateActor(credentials);
        } catch (updateErr) {
            // The server already applied the nick, but the parent did not
            // re-key the worker, so the client still routes by the old
            // actor. updateActor may have written the renamed key to this
            // session's store first; that copy is the same account and is
            // harmless. Keep the credentials on the stored identity so replay
            // and routing still match, and track the nick the socket actually
            // holds so its echoes are recognised and whoever takes the old
            // nick is not.
            const appliedActorId = credentials.actor.id;
            credentials.object.nick = previousNick;
            credentials.actor.id = previousActorId;
            credentials.actor.name = previousActorName;
            this.session.setSocketNick(appliedActorId);
            const message =
                updateErr instanceof Error
                    ? updateErr.message
                    : String(updateErr);
            return done(message);
        }
        // The previous nick now belongs to whoever takes it next. Leaving it
        // here drops their traffic: an event whose actor is in this set
        // completes a job instead of being delivered.
        this.session.setSocketNick(credentials.actor.id);
        done();
    }
}
