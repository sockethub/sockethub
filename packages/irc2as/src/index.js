import events from "node:events";
import { ASEmitter } from "./as-emitter.js";

const EVENT_INCOMING = "incoming";
// EVENT_ERROR = 'error',
const EVENT_PONG = "pong";
const EVENT_PING = "ping";
const EVENT_UNPROCESSED = "unprocessed";

const ERR_NO_NICK_GIVEN = "431";
const ERR_BAD_NICK = "432";
const ERR_CHAN_PRIVS = "482";
const ERR_NICK_IN_USE = "433";
const ERR_NICK_COLLISION = "436";
const ERR_TEMP_UNAVAIL = "437";
// Not in RFC 1459. solanum (Libera), ircu, and Unreal send it when a nick
// change exceeds the server's nick-flood limit.
const ERR_NICK_TOO_FAST = "438";
const ERR_NO_SUCH_NICK = "401";
const ERR_NO_SUCH_SERVER = "402";
const ERR_NO_CHANNEL = "403";
const ERR_CANNOT_SEND_TO_CHAN = "404";
const ERR_TOO_MANY_TARGETS = "407";
const ERR_NO_RECIPIENT = "411";
const ERR_NO_TEXT_TO_SEND = "412";
const ERR_NOT_ON_CHANNEL = "442";
const ERR_NOT_INVITED = "471";
const ERR_BADMODE = "472";
const ERR_INVITE_ONLY = "473";
const ERR_BANNED = "474";
const ERR_BADKEY = "475";
const ERR_BADMASK = "476";
const ERR_NOCHANMODES = "477";
const ERR_BANLISTFULL = "478";
const JOIN = "JOIN";
const LIST_START = "321";
const LIST = "322";
const LIST_END = "323";
const RPL_ISUPPORT = "005";
export const DEFAULT_CHANTYPES = "#&";
/** Cap LIST rows buffered and delivered in one channels response. */
export const LIST_MAX_ITEMS = 5000;
const MODE = "MODE";
const MOTD = "372";
const MOTD_END = "376";
const NAMES = "353";
const NAMES_END = "366";
const NICK = "NICK";
const NOTICE = "NOTICE";
const PART = "PART";
const PING = "PING";
const PONG = "PONG";
const PRIVMSG = "PRIVMSG";
const QUIT = "QUIT";
const TOPIC_CHANGE = "TOPIC";
const TOPIC_IS = "332";
const TOPIC_SET_BY = "333";
const WHO = "352";
const WHO_OLD = "354";
// WHO_END = "315";

// Status prefixes servers attach to nicks in RPL_NAMREPLY, highest first.
// RFC 2812 defines "@" (op) and "+" (voice); UnrealIRCd and InspIRCd add "~"
// (founder), "&" (admin), "%" (halfop) and "!"; some networks use "*". With
// multi-prefix a nick carries several, highest first. Mapped onto the same
// role names MODE and WHO use; unlisted prefixes are stripped as plain members.
const NICK_PREFIXES = /^[~&@%+!*]+/;
const PREFIX_ROLE = {
    "~": "owner",
    "&": "owner",
    "@": "owner",
    "%": "admin",
    "+": "participant",
};

const MODES = {
    o: "owner",
    h: "admin",
    v: "participant",
};

function getNickFromServer(server) {
    return server.split(/^:/)[1].split("!")[0];
}

/**
 * A trailing IRC parameter may omit its leading colon when it contains no
 * spaces (RFC 1459). Ergo and other servers do that for a one-word PRIVMSG,
 * a NICK change, or a RPL_NAMREPLY listing a single nick. `content` is only
 * set when the colon form was used, so fall back to the positional parameter
 * that holds the same value.
 */
function trailingParam(content, positional) {
    return content !== undefined ? content : positional;
}

export function isChannelName(channelName, chantypes = DEFAULT_CHANTYPES) {
    if (typeof channelName !== "string" || channelName.length < 2) {
        return false;
    }
    const prefix = channelName[0];
    if (!chantypes.includes(prefix)) {
        return false;
    }
    const body = channelName.slice(1);
    // A comma separates channels in a command, so it is never part of a name.
    if (body.length === 0 || /[\s,]/.test(channelName)) {
        return false;
    }
    return true;
}

function parseIsupportChantypes(pos2, pos3, msg) {
    const tokens = [pos2, pos3, ...msg];
    for (const token of tokens) {
        if (typeof token !== "string" || token.startsWith(":")) {
            break;
        }
        const eq = token.indexOf("=");
        if (token === "-CHANTYPES") {
            return DEFAULT_CHANTYPES; // the server withdrew its earlier value
        }
        if (eq === -1) {
            continue;
        }
        const key = token.slice(0, eq);
        const value = token.slice(eq + 1);
        if (key === "CHANTYPES") {
            // Empty means the server has no channels at all.
            return value;
        }
    }
    return undefined;
}

export class IrcToActivityStreams {
    constructor(cfg) {
        const config = cfg || {};
        this.server = config.server;
        if (!Array.isArray(config.contexts) || config.contexts.length === 0) {
            throw new Error(
                "IrcToActivityStreams requires a non-empty contexts array",
            );
        }
        this.contexts = [...config.contexts];
        this.events = new events.EventEmitter();
        this.chantypes = DEFAULT_CHANTYPES;
        this.__buffer = {};
        this.__buffer[NAMES] = {};
        this.__listTruncated = false;
    }

    isChannelName(channelName) {
        return isChannelName(channelName, this.chantypes);
    }

    input(payload) {
        if (typeof payload !== "string") {
            return false;
        }
        if (payload.length < 3) {
            return false;
        }
        const incoming = payload.trim();
        // Keep the entire trailing parameter. Splitting and keeping only the
        // second piece drops everything after an embedded " :" (a message
        // such as "see :this" would arrive as "see").
        const colonAt = incoming.indexOf(" :");
        const metadata = colonAt === -1 ? incoming : incoming.slice(0, colonAt);
        const content =
            colonAt === -1 ? undefined : incoming.slice(colonAt + 2);
        const [server, code, pos1, pos2, pos3, ...msg] = metadata.split(" ");
        const channel =
            typeof pos1 === "string" && this.isChannelName(pos1)
                ? pos1
                : typeof pos2 === "string" && this.isChannelName(pos2)
                  ? pos2
                  : typeof pos3 === "string" && this.isChannelName(pos3)
                    ? pos3
                    : undefined;
        if (metadata === PING) {
            this.events.emit(EVENT_PING, `${Date.now()}`);
            return true;
        }
        this.__processIRCCodes(
            code,
            server,
            channel,
            pos1,
            pos2,
            pos3,
            content,
            msg,
            incoming,
        );
    }

    __processIRCCodes(
        code,
        server,
        channel,
        pos1,
        pos2,
        pos3,
        content,
        msg,
        incoming,
    ) {
        const ase = new ASEmitter(
            this.events,
            this.server,
            this.contexts,
            (name) => this.isChannelName(name),
        );
        let nick;
        let type;
        let role;

        switch (code) {
            /** */
            case ERR_CHAN_PRIVS:
            case ERR_NOT_INVITED:
            case ERR_BADMODE:
            case ERR_INVITE_ONLY:
            case ERR_BANNED:
            case ERR_BADKEY:
            case ERR_BADMASK:
            case ERR_NOCHANMODES:
            case ERR_BANLISTFULL:
                ase.channelError(channel, pos1, content);
                break;

            /** */
            case ERR_NICK_IN_USE: // nick conflict
            case ERR_BAD_NICK:
            case ERR_NICK_COLLISION:
            case ERR_NICK_TOO_FAST:
                // A nick change completes only on the NICK echo or on an
                // error event. Leaving these as unprocessed drops the
                // rejection on the floor and the command waits forever.
                ase.serviceError(pos2, trailingParam(content, pos3));
                break;

            /** */
            case ERR_NO_NICK_GIVEN:
                // `431 <client> :reason`: no nick parameter, so the client
                // comes first and the reason follows it.
                ase.serviceError(pos1, trailingParam(content, pos2));
                break;

            /** */
            case ERR_NO_CHANNEL: // no such channel
                ase.joinError(pos2);
                break;

            // PRIVMSG/NOTICE rejections, and TOPIC while not on the channel.
            // These used to be unprocessed, so the PONG after the command
            // completed the send or topic change as success.
            case ERR_NO_SUCH_NICK:
            case ERR_NO_SUCH_SERVER:
            case ERR_CANNOT_SEND_TO_CHAN:
            case ERR_TOO_MANY_TARGETS:
            case ERR_NO_RECIPIENT:
            case ERR_NO_TEXT_TO_SEND:
            case ERR_NOT_ON_CHANNEL:
                ase.serviceError(
                    pos2 || pos1,
                    trailingParam(content, pos3) ||
                        trailingParam(content, pos2) ||
                        "message rejected",
                );
                break;

            /** */
            case ERR_TEMP_UNAVAIL: // nick conflict
                ase.nickError(pos2, content);
                break;

            /** */
            case JOIN: {
                // UnrealIRCd sends `JOIN :#channel` to clients that have not
                // negotiated extended-join, so the channel is only the trailing
                // parameter. The positional scan never sees it, and the join
                // is emitted with no room. A trailing realname (extended-join)
                // must not replace a channel that is already positional.
                const joined =
                    channel ||
                    (this.isChannelName(content) ? content : undefined);
                ase.joinRoom(joined, getNickFromServer(server));
                break;
            }

            /** */
            case RPL_ISUPPORT: {
                const chantypes = parseIsupportChantypes(pos2, pos3, msg);
                if (chantypes !== undefined) {
                    this.chantypes = chantypes;
                }
                break;
            }

            case LIST_START:
                this.__buffer[LIST] = [];
                this.__listTruncated = false;
                break;
            case LIST: {
                // :server 322 nick #channel <members> :topic
                // A one-word topic omits the leading colon (RFC 1459). Ergo
                // does this; a format string that always writes " :" does not.
                // Rows outside the server's CHANTYPES are skipped so the
                // aggregated response stays schema-valid.
                if (!this.__buffer[LIST]) {
                    this.__buffer[LIST] = [];
                }
                if (!this.isChannelName(pos2)) {
                    break;
                }
                const id = `${pos2}@${this.server}`;
                if (this.__buffer[LIST].length >= LIST_MAX_ITEMS) {
                    this.__listTruncated = true;
                    break;
                }
                const summary = trailingParam(content, msg[msg.length - 1]);
                this.__buffer[LIST].push({
                    type: "room",
                    id,
                    name: pos2,
                    members: Number.parseInt(pos3, 10) || 0,
                    summary: typeof summary === "string" ? summary : "",
                });
                break;
            }
            case LIST_END: {
                // One message for the whole list: a full LIST on a large
                // network is thousands of channels.
                const listObject = {
                    type: "channels",
                    items: this.__buffer[LIST] ?? [],
                };
                if (this.__listTruncated) {
                    listObject.truncated = true;
                }
                ase.emitEvent(EVENT_INCOMING, {
                    "@context": this.contexts,
                    type: "query",
                    actor: {
                        type: "service",
                        id: this.server,
                        name: this.server,
                    },
                    object: listObject,
                });
                delete this.__buffer[LIST];
                this.__listTruncated = false;
                break;
            }

            // custom event indicating a channel mode has been updated, used to re-query user or channel
            case MODE: {
                const user_mode = pos2 || content;
                // A user mode such as `+i` is not a channel, even on a server
                // where `+` is a channel prefix.
                if (!channel || channel !== pos1) {
                    break;
                } // don't handle cases with no channel defined
                if (!pos3) {
                    break;
                } // we need target user
                role = MODES[user_mode[1]] || "member";
                type = "add";
                if (user_mode[0] === "-") {
                    type = "remove";
                }
                ase.role(type, getNickFromServer(server), pos3, role, channel);
                break;
            }

            /** */
            case MOTD: // MOTD
                if (!this.__buffer[MOTD]) {
                    this.__buffer[MOTD] = {
                        "@context": this.contexts,
                        type: "update",
                        actor: {
                            type: "service",
                            id: this.server,
                            name: this.server,
                        },
                        object: {
                            type: "topic",
                            content: trailingParam(content, pos2),
                        },
                    };
                } else {
                    this.__buffer[MOTD].object.content +=
                        ` ${trailingParam(content, pos2)}`;
                }
                break;
            case MOTD_END: // end of MOTD
                if (!this.__buffer[MOTD]) {
                    break;
                }
                ase.emitEvent(EVENT_INCOMING, this.__buffer[MOTD]);
                delete this.__buffer[MOTD];
                break;

            /** */
            case NAMES: {
                // user list. A single nick has no spaces, so servers may omit
                // the trailing colon; `content` is then undefined and calling
                // `.split` on it throws, which kills the platform process.
                // Buffered per channel; one attendance message is emitted on
                // NAMES_END (see sockethub/sockethub#277).
                if (!channel) {
                    break; // channel prefixes outside CHANTYPES are not routed
                }
                const names = trailingParam(content, msg.join(" "));
                if (typeof names !== "string" || names.length === 0) {
                    break;
                }
                const list = this.__buffer[NAMES][channel] || {
                    members: [],
                    roles: [],
                };
                for (const entry of names.split(" ")) {
                    const nick = entry.replace(NICK_PREFIXES, "");
                    if (!nick) {
                        continue; // empty, or prefixes with no nick
                    }
                    list.members.push(nick);
                    for (const prefix of entry.slice(0, -nick.length)) {
                        if (PREFIX_ROLE[prefix]) {
                            list.roles.push([nick, PREFIX_ROLE[prefix]]);
                            break; // highest prefix comes first
                        }
                    }
                }
                this.__buffer[NAMES][channel] = list;
                break;
            }

            /** */
            case NAMES_END: {
                if (!channel) {
                    break;
                }
                const list = this.__buffer[NAMES][channel] || {
                    members: [],
                    roles: [],
                };
                // fromEntries defines own properties, so a nick named
                // `__proto__` keeps its role instead of setting the prototype.
                ase.attendance(
                    channel,
                    pos1,
                    list.members,
                    Object.fromEntries(list.roles),
                );
                delete this.__buffer[NAMES][channel];
                break;
            }

            /** */
            case NICK: // nick change
                // log(`- 2 nick: ${nick} from content: ${content}`);
                ase.nickChange(
                    getNickFromServer(server),
                    trailingParam(content, pos1),
                );
                break;

            /** */
            case NOTICE: // notice
                ase.notice(
                    pos1,
                    trailingParam(content, pos2),
                    getNickFromServer(server),
                    // nick!user@host is a user; a bare prefix is the server.
                    server.includes("!"),
                );
                break;

            /** */
            case PART: // leaving
                ase.userPart(channel, getNickFromServer(server));
                break;

            /** */
            case PONG: // ping response received
                this.events.emit(EVENT_PONG, `${Date.now()}`);
                break;

            /** */
            case PRIVMSG: // msg
                ase.privMsg(
                    getNickFromServer(server),
                    pos1,
                    trailingParam(content, pos2),
                );
                break;

            /** */
            case QUIT: // quit user
                ase.userQuit(getNickFromServer(server));
                break;

            /** */
            case TOPIC_CHANGE: // topic changed now
                ase.topicChange(
                    channel,
                    getNickFromServer(server),
                    trailingParam(content, pos2),
                );
                break;

            /** */
            case TOPIC_IS: // topic currently set to
                this.__buffer[TOPIC_IS] = {
                    "@context": this.contexts,
                    type: "update",
                    actor: undefined,
                    target: {
                        type: "room",
                        id: `${channel}@${this.server}`,
                        name: channel,
                    },
                    object: {
                        type: "topic",
                        content: trailingParam(content, pos3),
                    },
                };
                break;
            case TOPIC_SET_BY: {
                // current topic set by
                if (!this.__buffer[TOPIC_IS]) {
                    break;
                }
                nick = pos3.split("!")[0];
                this.__buffer[TOPIC_IS].actor = {
                    type: "person",
                    id: `${nick}@${this.server}`,
                    name: nick,
                };
                // IRC RPL_TOPICWHOTIME (333) timestamp is Unix epoch seconds; normalize when valid
                const topicSetEpochSeconds = Number.parseInt(msg[0], 10);
                if (Number.isFinite(topicSetEpochSeconds)) {
                    this.__buffer[TOPIC_IS].published = new Date(
                        topicSetEpochSeconds * 1000,
                    ).toISOString();
                }
                ase.emitEvent(EVENT_INCOMING, this.__buffer[TOPIC_IS]);
                delete this.__buffer[TOPIC_IS];
                break;
            }

            /** */
            case WHO:
            case WHO_OLD:
                nick = msg[3].length <= 2 ? msg[2] : msg[3];
                if (nick === "undefined") {
                    break;
                }
                role = MODES[pos2[1]] || "member";
                ase.presence(nick, role, channel);
                break;

            /** */
            default:
                this.events.emit(EVENT_UNPROCESSED, incoming);
                break;
        }
    }
}
