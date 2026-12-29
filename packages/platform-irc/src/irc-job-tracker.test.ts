import { beforeEach, describe, expect, it } from "bun:test";

import { IrcJobTracker } from "./irc-job-tracker";

const log = {
    error: () => {},
    warn: () => {},
    info: () => {},
    debug: () => {},
};

describe("IrcJobTracker", () => {
    let jobs: IrcJobTracker;
    let results: Array<[string, string | undefined]>;
    const record = (name: string) => (err?: string) => {
        results.push([name, err]);
    };

    beforeEach(() => {
        jobs = new IrcJobTracker(log);
        results = [];
    });

    it("completes pong commands in the order they were sent", () => {
        jobs.awaitPong(record("join"));
        jobs.awaitPong(record("send"));
        expect(jobs.size).toEqual(2);

        jobs.pong();
        expect(results).toEqual([["join", undefined]]);
        jobs.pong();
        expect(results).toEqual([
            ["join", undefined],
            ["send", undefined],
        ]);
        expect(jobs.size).toEqual(0);
    });

    it("ignores a PONG when nothing is pending", () => {
        jobs.pong();
        jobs.awaitPong(record("send"));
        expect(results).toEqual([]);
        jobs.pong();
        expect(results).toEqual([["send", undefined]]);
    });

    it("fails the oldest command on an error reply and skips its PONG", () => {
        jobs.awaitPong(record("join"));
        jobs.awaitPong(record("send"));

        jobs.error("Cannot join channel (+i)");
        expect(results).toEqual([["join", "Cannot join channel (+i)"]]);

        // The failed join's PONG must not acknowledge the send.
        jobs.pong();
        expect(results).toHaveLength(1);
        jobs.pong();
        expect(results).toEqual([
            ["join", "Cannot join channel (+i)"],
            ["send", undefined],
        ]);
    });

    it("does not pass a command's second error reply on to the next one", () => {
        jobs.awaitPong(record("send 1"));
        jobs.awaitPong(record("send 2"));
        jobs.awaitPong(record("send 3"));

        // `PRIVMSG gone,away` draws one 401 for each nick.
        jobs.error("gone: No such nick");
        jobs.error("away: No such nick");
        jobs.pong();
        jobs.pong();
        jobs.error("Cannot send to channel");
        jobs.pong();
        expect(results).toEqual([
            ["send 1", "gone: No such nick"],
            ["send 2", undefined],
            ["send 3", "Cannot send to channel"],
        ]);
    });

    it("ignores an error reply when nothing is pending", () => {
        jobs.error("No such nick");
        jobs.awaitPong(record("send"));
        jobs.pong();
        expect(results).toEqual([["send", undefined]]);
    });

    it("does not complete a nick change on PONG", () => {
        jobs.awaitNickAck(record("nick"));
        jobs.pong();
        expect(results).toEqual([]);
        expect(jobs.size).toEqual(1);
    });

    it("completes a nick change on its echo and skips the PONG still owed", () => {
        jobs.awaitNickAck(record("nick"));
        jobs.awaitPong(record("send"));

        expect(jobs.nickChanged()).toEqual(true);
        expect(results).toEqual([["nick", undefined]]);

        // The PING sent after NICK is answered now; the send is not done.
        jobs.pong();
        expect(results).toHaveLength(1);
        jobs.pong();
        expect(results).toEqual([
            ["nick", undefined],
            ["send", undefined],
        ]);
    });

    it("skips nothing when the nick change's PONG came before its echo", () => {
        jobs.awaitNickAck(record("nick"));
        jobs.pong();
        jobs.awaitPong(record("send"));

        expect(jobs.nickChanged()).toEqual(true);
        jobs.pong();
        expect(results).toEqual([
            ["nick", undefined],
            ["send", undefined],
        ]);
    });

    it("matches a PONG that arrives before the echo to the command after the nick change", () => {
        jobs.awaitNickAck(record("nick"));
        jobs.awaitPong(record("ctcp reply"));
        jobs.pong();
        jobs.pong();
        expect(results).toEqual([["ctcp reply", undefined]]);

        expect(jobs.nickChanged()).toEqual(true);
        jobs.awaitPong(record("send"));
        jobs.pong();
        expect(results).toEqual([
            ["ctcp reply", undefined],
            ["nick", undefined],
            ["send", undefined],
        ]);
    });

    it("fails a nick change on an error reply", () => {
        jobs.awaitNickAck(record("nick"));
        jobs.awaitPong(record("send"));

        jobs.error("Nickname is already in use");
        jobs.pong();
        expect(results).toEqual([["nick", "Nickname is already in use"]]);
        jobs.pong();
        expect(results).toEqual([
            ["nick", "Nickname is already in use"],
            ["send", undefined],
        ]);
    });

    it("does not skip a PONG for a nick change that already saw its PONG and then failed", () => {
        jobs.awaitNickAck(record("nick"));
        jobs.pong();
        jobs.awaitPong(record("send"));

        jobs.error("Nickname is already in use");
        jobs.pong();
        expect(results).toEqual([
            ["nick", "Nickname is already in use"],
            ["send", undefined],
        ]);
    });

    it("reports a nick echo with no pending nick change as unmatched", () => {
        expect(jobs.nickChanged()).toEqual(false);

        jobs.awaitPong(record("send"));
        expect(jobs.nickChanged()).toEqual(false);
        expect(jobs.size).toEqual(1);

        // An unmatched echo owes no PONG.
        jobs.pong();
        expect(results).toEqual([["send", undefined]]);
    });

    it("forgets owed PONGs on reset and leaves pending commands waiting", () => {
        jobs.awaitPong(record("join"));
        jobs.error("Cannot join channel (+i)");
        jobs.awaitPong(record("send"));

        jobs.reset();
        expect(jobs.size).toEqual(1);
        expect(results).toEqual([["join", "Cannot join channel (+i)"]]);

        jobs.pong();
        expect(results).toEqual([
            ["join", "Cannot join channel (+i)"],
            ["send", undefined],
        ]);
    });

    it("fails every pending command when the socket drops", () => {
        jobs.awaitPong(record("join"));
        jobs.awaitNickAck(record("nick"));

        jobs.failAll("IRC connection closed");
        expect(jobs.size).toEqual(0);
        expect(results).toEqual([
            ["join", "IRC connection closed"],
            ["nick", "IRC connection closed"],
        ]);

        jobs.awaitPong(record("send"));
        jobs.pong();
        expect(results).toEqual([
            ["join", "IRC connection closed"],
            ["nick", "IRC connection closed"],
            ["send", undefined],
        ]);
    });

    describe("room for more commands", () => {
        const send = (name: string, line = "") =>
            jobs.whenRoom(
                line,
                () => {
                    results.push([`write ${name}`, undefined]);
                    jobs.awaitPong(() => {}, line);
                },
                record(name),
            );
        const written = () => results.map(([name]) => name);

        beforeEach(() => {
            jobs = new IrcJobTracker(log, () => 2);
        });

        it("holds sends back until the server handled earlier ones", () => {
            for (const name of ["a", "b", "c", "d"]) send(name);
            expect(written()).toEqual(["write a", "write b"]);
            jobs.pong();
            expect(written()).toEqual(["write a", "write b", "write c"]);
            jobs.pong();
            expect(written()).toHaveLength(4);
        });

        it("counts commands other than sends", () => {
            jobs.awaitPong(() => {}); // a leave, or an answered CTCP request
            send("a");
            send("b");
            expect(written()).toEqual(["write a"]);
            expect(jobs.hasRoom()).toEqual(false);
        });

        it("counts commands without a PING until a later PONG", () => {
            for (let i = 0; i < 3; i++) jobs.sentWithoutPing();
            // Nothing is on its way that could make room, so do not wait.
            send("a");
            send("b");
            expect(written()).toEqual(["write a"]);
            jobs.pong();
            expect(written()).toEqual(["write a", "write b"]);
            expect(jobs.hasRoom()).toEqual(true);
        });

        it("counts a line longer than IRC allows as several commands", () => {
            send("a", "x".repeat(2000));
            send("b");
            expect(written()).toEqual(["write a"]);
            jobs.pong();
            send("c", "x".repeat(2000));
            expect(written()).toEqual(["write a", "write b"]);
            jobs.pong();
            expect(written()).toEqual(["write a", "write b", "write c"]);
        });

        it("keeps free room for a long send that waits", () => {
            send("a");
            send("long", "x".repeat(1000));
            expect(written()).toEqual(["write a"]);
            expect(jobs.hasRoom()).toEqual(false);
            jobs.pong();
            expect(written()).toEqual(["write a", "write long"]);
        });

        it("fails a send that still waits when the socket drops", () => {
            for (const name of ["a", "b", "c"]) send(name);
            jobs.failAll("IRC connection closed");
            expect(results.at(-1)).toEqual(["c", "IRC connection closed"]);
            jobs.pong();
            expect(written()).toEqual(["write a", "write b", "c"]);
        });
    });
});
