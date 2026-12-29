/**
 * This is a platform for Sockethub implementing IRC functionality.
 *
 * Developed by Nick Jennings (https://github.com/silverbucket)
 *
 * Sockethub is licensed under the LGPLv3.
 * See the LICENSE file for details.
 *
 * The latest version of this module can be found here:
 *   git://github.com/sockethub/sockethub.git
 *
 * For more information about Sockethub visit http://sockethub.org/.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.
 */

import type {
    ActivityStream,
    Logger,
    PersistentPlatformConfig,
    PersistentPlatformInterface,
    PlatformCallback,
    PlatformPrepareActorUpdate,
    PlatformSchemaStruct,
    PlatformSendToClient,
    PlatformSession,
    PlatformUpdateActor,
} from "@sockethub/schemas";
import { buildCanonicalContext } from "@sockethub/schemas/context";
import { IrcActions } from "./irc-actions.js";
import { IrcIncoming } from "./irc-incoming.js";
import { IrcJobTracker, MAX_UNHANDLED_COMMANDS } from "./irc-job-tracker.js";
import { IrcSession } from "./irc-session.js";
import { PlatformIrcSchema } from "./schema.js";
import type { PlatformIrcCredentialsObject } from "./types.js";

export type { IrcSocketInstance } from "irc-socket-sasl";
export {
    flattenConnectOptions,
    type GetClientCallback,
} from "./irc-session.js";
export type { PlatformIrcCredentialsObject } from "./types.js";

/**
 * Handles all actions related to communication via the IRC protocol.
 *
 * The work is split across:
 * - {@link IrcSession}: the socket, its registration, and the nick it holds.
 * - {@link IrcActions}: the Sockethub verbs and joined channels.
 * - {@link IrcJobTracker}: commands waiting for the server to acknowledge.
 * - {@link IrcIncoming}: server lines, as acknowledgements or client messages.
 */
export class IRC implements PersistentPlatformInterface {
    private readonly log: Logger;
    public credentialsHash: string | undefined;
    config: PersistentPlatformConfig = {
        persist: true,
        // A send whose worker lost its job may already be on the server. Other
        // interrupted commands fail too, and are safe for a client to repeat.
        retryStalledJobs: false,
        requireCredentials: ["connect", "update"],
        concurrentTypes: ["send"],
        concurrency: MAX_UNHANDLED_COMMANDS,
        connectTimeoutMs: 30000,
        allowPrivateAddresses: false,
    };
    private readonly updateActor: PlatformUpdateActor;
    private readonly prepareActorUpdate?: PlatformPrepareActorUpdate;
    private readonly sendToClient: PlatformSendToClient;
    private readonly jobs: IrcJobTracker;
    private readonly session: IrcSession;
    private readonly actions: IrcActions;
    private readonly incoming: IrcIncoming;

    constructor(session: PlatformSession) {
        this.log = session.log;
        this.sendToClient = session.sendToClient;
        this.updateActor = session.updateActor;
        this.prepareActorUpdate = session.prepareActorUpdate;

        // Sockethub replaces `config` after construction, so the units read
        // it, and the session callbacks, through this instance.
        this.jobs = new IrcJobTracker(this.log, () =>
            Math.max(MAX_UNHANDLED_COMMANDS, this.config.concurrency ?? 1),
        );
        this.session = new IrcSession({
            log: this.log,
            config: () => this.config,
            onConnected: (client, server, isupport) =>
                this.incoming.attach(client, server, isupport),
            onDisconnected: () => {
                this.jobs.failAll("IRC connection closed");
                this.actions.connectionLost();
                this.sendStatus(
                    { status: "reconnecting", condition: "network" },
                    "Connection lost. Attempting automatic reconnection...",
                );
            },
            onReconnected: () =>
                this.actions.rejoin(
                    (channel, err) => this.sendRejoinRefused(channel, err),
                    () => this.sendStatus({ status: "online" }),
                ),
            onReconnectFailed: (err) => {
                this.actions.forgetLostChannels();
                this.sendStatus(
                    { status: "failed", condition: "not-authorized" },
                    `Connection failed: ${err}. Manual reconnection required.`,
                );
            },
        });
        this.incoming = new IrcIncoming({
            log: this.log,
            session: this.session,
            jobs: this.jobs,
            sendToClient: (msg, special) => this.sendToClient(msg, special),
            updateActor: (credentials) => this.updateActor(credentials),
        });
        this.actions = new IrcActions({
            log: this.log,
            session: this.session,
            jobs: this.jobs,
            updateActor: (credentials) => this.updateActor(credentials),
            prepareActorUpdate: () => this.prepareActorUpdate?.bind(this),
            isChannelName: (channelName) =>
                this.incoming.isChannelName(channelName),
        });
    }

    /**
     * JSON schema defining the types this platform accepts.
     *
     * `password` and `token` are mutually exclusive. Both default to SASL
     * PLAIN; set `saslMechanism: 'OAUTHBEARER'` explicitly for OAuth 2.0
     * bearer tokens (RFC 7628). See the package README for canonical
     * credentials payload examples.
     */
    get schema(): PlatformSchemaStruct {
        return PlatformIrcSchema;
    }

    /**
     * Returns whether the platform is ready to handle jobs.
     * For IRC, this means we have successfully connected to the server.
     * Remains true while a dropped connection is being replaced.
     */
    isInitialized(): boolean {
        return this.session.initialized || this.session.reconnecting;
    }

    /** Tell every session on this connection that its state changed. */
    private sendStatus(
        state: { status: string; condition?: string },
        error?: string,
    ) {
        const person = {
            id: this.session.credentials.actor.id,
            type: "person" as const,
        };
        this.sendToClient({
            "@context": buildCanonicalContext(this.schema.contextUrl),
            type: "connect",
            actor: person,
            target: person,
            ...(error && { error }),
            object: { type: "connect", ...state },
        });
    }

    /** The server refused a channel this connection was in before it dropped. */
    private sendRejoinRefused(channel: string, error: string) {
        const { actor, object } = this.session.credentials;
        this.sendToClient({
            "@context": buildCanonicalContext(this.schema.contextUrl),
            type: "join",
            actor: { id: actor.id, type: "person" },
            target: {
                id: `${channel}@${object.server}`,
                type: "room",
                name: channel,
            },
            error,
        });
    }

    /**
     * Function: connect
     *
     * Connect to an IRC server.
     *
     * @param {object} job activity streams object
     * @param {object} credentials credentials object
     * @param {object} done callback when job is done
     */
    connect(
        job: ActivityStream,
        credentials: PlatformIrcCredentialsObject,
        done: PlatformCallback,
    ) {
        this.session.getClient(job.actor.id, credentials, (err) => {
            if (err) {
                return done(err);
            }
            return done();
        });
    }

    /**
     * Function: join
     *
     * Join a room or private conversation.
     *
     * @param {object} job activity streams object
     * @param {object} done callback when job is done
     */
    join(job: ActivityStream, done: PlatformCallback) {
        this.actions.join(job, done);
    }

    /**
     * Function leave
     *
     * Leave a room or private conversation.
     *
     * @param {object} job activity streams object
     * @param {object} done callback when job is done
     */
    leave(job: ActivityStream, done: PlatformCallback) {
        this.actions.leave(job, done);
    }

    /**
     * Function: send
     *
     * Send a message to a room or private conversation.
     *
     * @param {object} job activity streams object
     * @param {object} done callback when job is done
     */
    send(job: ActivityStream, done: PlatformCallback) {
        this.actions.send(job, done);
    }

    /**
     * Function: update
     *
     * Indicate a change (i.e. room topic update, or nickname change).
     *
     * @param {object} job activity streams object
     * @param {object} credentials credentials to verify this user is the right one
     * @param {object} done callback when job is done
     */
    update(
        job: ActivityStream,
        credentials: PlatformIrcCredentialsObject,
        done: PlatformCallback,
    ) {
        this.actions.update(job, credentials, done);
    }

    /**
     * Function: query
     *
     * Indicate an intent to query something (e.g. get a list of users in a room).
     *
     * @param {object} job activity streams object
     * @param {object} done callback when job is done
     */
    query(job: ActivityStream, done: PlatformCallback) {
        this.actions.query(job, done);
    }

    /**
     * Disconnect IRC client
     * @param {object} job activity streams object
     * @param done
     */
    disconnect(job: ActivityStream, done: PlatformCallback) {
        this.log.debug(`disconnect called for ${job.actor.id}`);
        this.cleanup(done);
    }

    cleanup(done: PlatformCallback) {
        this.log.debug("cleanup() called");
        this.jobs.reset();
        this.session.end();
        this.actions.connectionClosed();
        return done();
    }
}

export default IRC;
