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
});
