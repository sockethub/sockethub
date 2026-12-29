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
    /** Unset once the command completed. */
    handler?: IrcJobHandler;
    /** The PING sent after this command was answered. */
    pongSeen: boolean;
    /** This command, and those without a PING sent since the one before it. */
    commands: number;
}

interface WaitingSend {
    line: string;
    write: () => void;
    handler: IrcJobHandler;
}

/**
 * Commands the server may have left to handle at once. Servers slow a busy
 * client down by leaving its lines unread, and close the connection when too
 * many pile up: Solanum above 20 lines, InspIRCd above 10 KiB. A command and
 * its PING are two lines, so this stays at half of the lowest of those.
 */
export const MAX_UNHANDLED_COMMANDS = 5;

/** The longest line IRC allows. A longer one counts as several commands. */
const MAX_LINE_BYTES = 512;

/** How many commands a line counts as. */
function commandsIn(line: string): number {
    return Math.max(1, Math.ceil(Buffer.byteLength(line) / MAX_LINE_BYTES));
}

/**
 * Commands sent to the IRC server that are waiting for an acknowledgement.
 *
 * IRC replies carry no request id, but a server handles one connection's
 * lines in order and each command here is followed by one PING. So every
 * reply that arrives before a command's PONG belongs to that command, and a
 * command stays in the list until its PONG arrived, even when it completed
 * earlier:
 *
 * - `error()` fails the oldest command, whatever it waits on: a numeric
 *   error reply is the server refusing it. More numerics for the same
 *   command change nothing, and cannot fail the command sent after it.
 * - `pong()` ends the oldest command whose PING is unanswered, and completes
 *   it if it waits on `pong`.
 * - `nickChanged()` completes the oldest command if it waits on `nickAck`.
 *
 * The unanswered PINGs also tell how much the server has left to handle, so
 * `whenRoom()` and `hasRoom()` keep that below what a server puts up with.
 *
 * Nothing here times out. A command whose acknowledgement never arrives
 * stays pending. `reset()` on disconnect forgets the PONGs still on their
 * way and leaves pending commands unanswered. `failAll()` on an unexpected
 * socket drop fails those commands so a later PONG cannot complete them.
 */
export class IrcJobTracker {
    private readonly log: Logger;
    private readonly maxUnhandled: () => number;
    private pending: Array<PendingJob> = [];
    private readonly waiting: Array<WaitingSend> = [];
    private withoutPing = 0;

    constructor(log: Logger, maxUnhandled = () => MAX_UNHANDLED_COMMANDS) {
        this.log = log;
        this.maxUnhandled = maxUnhandled;
    }

    /** Number of commands waiting for an acknowledgement. */
    get size(): number {
        return this.pending.filter((job) => job.handler).length;
    }

    /** Wait for the PONG to the PING sent after this command. */
    awaitPong(handler: IrcJobHandler, line = ""): void {
        this.push("pong", handler, commandsIn(line));
    }

    /** Wait for the server to echo this connection's nick change. */
    awaitNickAck(handler: IrcJobHandler): void {
        this.push("nickAck", handler, 1);
    }

    /** A command was sent that no PING follows. */
    sentWithoutPing(): void {
        this.withoutPing += 1;
    }

    /**
     * Whether an extra command is safe to send now. Never while a send waits:
     * a long one needs more room, and extra commands would keep taking it.
     */
    hasRoom(): boolean {
        return this.waiting.length === 0 && this.fits("");
    }

    /**
     * Call `write` when there is room for `line`, in the order of these calls.
     * If the socket drops first, `handler` gets the error instead.
     */
    whenRoom(line: string, write: () => void, handler: IrcJobHandler): void {
        this.waiting.push({ line, write, handler });
        this.writeWaiting();
    }

    /** The server answered a PING. */
    pong(): void {
        const job = this.pending.find(({ pongSeen }) => !pongSeen);
        if (!job) {
            return;
        }
        job.pongSeen = true;
        // A nick change completes on the echo, not this PONG. A bouncer that
        // answers PING locally can deliver the PONG before the upstream echo.
        if (job.ack === "pong") {
            this.complete(job);
        }
        this.dropFinished();
        this.writeWaiting();
    }

    /**
     * The server echoed a nick change for this connection.
     *
     * @returns false when no nick change is waiting, so the echo is a
     *   rename the server forced on this connection.
     */
    nickChanged(): boolean {
        const [job] = this.pending;
        if (job?.ack !== "nickAck" || !job.handler) {
            return false;
        }
        this.complete(job);
        this.dropFinished();
        return true;
    }

    /** A numeric error reply arrived. Fails the oldest pending command. */
    error(message: string): void {
        const [job] = this.pending;
        if (job) {
            this.complete(job, message);
            this.dropFinished();
        }
    }

    /** The connection closed. PONGs still on their way will not arrive. */
    reset(): void {
        this.pending = this.pending.filter((job) => job.handler);
        this.withoutPing = 0;
    }

    /**
     * The socket dropped. Commands waiting on that connection cannot be
     * acknowledged, and a later PONG on a new socket must not complete them.
     */
    failAll(err: string): void {
        this.withoutPing = 0;
        const waiting = this.waiting.splice(0);
        for (const job of this.pending.splice(0)) {
            this.complete(job, err);
        }
        for (const { handler } of waiting) {
            void handler(err);
        }
    }

    private push(ack: IrcJobAck, handler: IrcJobHandler, size: number): void {
        const commands = size + this.withoutPing;
        this.withoutPing = 0;
        this.pending.push({ ack, handler, pongSeen: false, commands });
    }

    /** Always, when no PING is unanswered: nothing would tell when to go on. */
    private fits(line: string): boolean {
        const unanswered = this.pending.filter(({ pongSeen }) => !pongSeen);
        const unhandled = unanswered.reduce(
            (total, { commands }) => total + commands,
            this.withoutPing,
        );
        return (
            unanswered.length === 0 ||
            unhandled + commandsIn(line) <= this.maxUnhandled()
        );
    }

    private writeWaiting(): void {
        while (this.waiting.length > 0 && this.fits(this.waiting[0].line)) {
            this.waiting.shift().write();
        }
    }

    /** Report the result of a command, once. */
    private complete(job: PendingJob, err?: string): void {
        const { handler } = job;
        if (!handler) {
            return;
        }
        job.handler = undefined;
        this.log.debug(`completing job, queue count: ${this.pending.length}`);
        void handler(err);
    }

    private dropFinished(): void {
        this.pending = this.pending.filter(
            (job) => job.handler || !job.pongSeen,
        );
    }
}
