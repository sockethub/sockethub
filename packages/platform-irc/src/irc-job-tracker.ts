import type { Logger } from "@sockethub/schemas";

/**
 * The server event that acknowledges a pending command.
 *
 * - `pong`: the command is followed by a PING. A server handles one
 *   connection's lines in order, so the PONG means it processed the command.
 *   Joins, sends, and topic changes wait on this.
 * - `nickAck`: a nick change. It completes when the server echoes the NICK
 *   for this connection. Its trailing PING is still answered, and that PONG
 *   completes nothing.
 */
export type IrcJobAck = "pong" | "nickAck";

/** Called once when a command completes, with the error when it failed. */
export type IrcJobHandler = (err?: string) => void | Promise<void>;

interface PendingJob {
    ack: IrcJobAck;
    handler: IrcJobHandler;
    /**
     * The PING sent after a nick change was already answered. Completion
     * must not also skip a later PONG, or the next command never finishes.
     */
    pongSeen?: boolean;
}

/**
 * Commands sent to the IRC server that are waiting for an acknowledgement.
 *
 * IRC replies carry no request id, so commands complete in the order they
 * were sent, oldest first:
 *
 * - `pong()` completes the oldest command if it waits on `pong`.
 * - `nickChanged()` completes the oldest command if it waits on `nickAck`.
 * - `error()` fails the oldest command, whatever it waits on: a numeric
 *   error reply is the server refusing it.
 *
 * Each acknowledged command is followed by one PING. When a command
 * completes before its PONG arrives (an error reply, or a nick echo), that
 * PONG is still on its way. It is skipped so it cannot acknowledge the
 * command that runs next.
 *
 * Nothing here times out. A command whose acknowledgement never arrives
 * stays pending. `reset()` on disconnect forgets the PONGs still on their
 * way and leaves pending commands unanswered. `failAll()` on an unexpected
 * socket drop fails those commands so a later PONG cannot complete them.
 */
export class IrcJobTracker {
    private readonly log: Logger;
    private readonly pending: Array<PendingJob> = [];
    private pongsToSkip = 0;

    constructor(log: Logger) {
        this.log = log;
    }

    /** Number of commands waiting for an acknowledgement. */
    get size(): number {
        return this.pending.length;
    }

    /** Wait for the PONG to the PING sent after this command. */
    awaitPong(handler: IrcJobHandler): void {
        this.pending.push({ ack: "pong", handler });
    }

    /** Wait for the server to echo this connection's nick change. */
    awaitNickAck(handler: IrcJobHandler): void {
        this.pending.push({ ack: "nickAck", handler });
    }

    /** The server answered a PING. */
    pong(): void {
        if (this.pongsToSkip > 0) {
            this.pongsToSkip -= 1;
            return;
        }
        const next = this.pending[0];
        // A nick change completes on the echo, not this PONG. Remember that
        // the trailing PING was already answered so the echo does not skip
        // the next command's PONG.
        if (next?.ack === "nickAck") {
            next.pongSeen = true;
            return;
        }
        if (next?.ack === "pong") {
            this.completeNext();
        }
    }

    /**
     * The server echoed a nick change for this connection.
     *
     * @returns false when no nick change is waiting, so the echo is a
     *   rename the server forced on this connection.
     */
    nickChanged(): boolean {
        const next = this.pending[0];
        if (next?.ack !== "nickAck") {
            return false;
        }
        // NICK is followed by a PING, but this echo completes the job before
        // that PONG arrives. The next command can already be waiting on a
        // PONG of its own; leaving this one outstanding would acknowledge
        // that command with success. Same leftover-PONG race as a numeric
        // error. A bouncer that answers PING locally can deliver that PONG
        // before the upstream echo. It was ignored because this job is not
        // waiting on a PONG, so skipping another one would drop the next
        // command's acknowledgement.
        if (!next.pongSeen) {
            this.pongsToSkip += 1;
        }
        this.completeNext();
        return true;
    }

    /** A numeric error reply arrived. Fails the oldest pending command. */
    error(message: string): void {
        const next = this.pending[0];
        if (!next) {
            return;
        }
        // join, send, topic, and nick each write a PING after queueing. The
        // numeric reply arrives first, so this PONG is still in flight. On a
        // remote server it lands after the worker has already started the
        // next queued command, and it would complete that command with
        // success. A nick change that already observed its PONG must not
        // skip a second one.
        if (!next.pongSeen) {
            this.pongsToSkip += 1;
        }
        this.completeNext(message);
    }

    /** Complete the oldest pending command, failing it when `err` is set. */
    completeNext(err?: string): void {
        this.log.debug(`completing job, queue count: ${this.pending.length}`);
        const job = this.pending.shift();
        if (job) {
            void job.handler(err);
        } else {
            this.log.debug(
                "WARNING: job completion event received with an empty job queue.",
            );
        }
    }

    /** The connection closed. PONGs still on their way will not arrive. */
    reset(): void {
        this.pongsToSkip = 0;
    }

    /**
     * The socket dropped. Commands waiting on that connection cannot be
     * acknowledged, and a later PONG on a new socket must not complete them.
     */
    failAll(err: string): void {
        this.pongsToSkip = 0;
        const jobs = this.pending.splice(0);
        for (const job of jobs) {
            void job.handler(err);
        }
    }
}
