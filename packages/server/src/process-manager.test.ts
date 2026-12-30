import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as sinon from "sinon";

import config from "./config.js";
import {
    beginCredentialScope,
    resetConnectionScopes,
} from "./connection-scope.js";
import { registerHttpSession, unregisterHttpSession } from "./http/session-registry.js";
import listener from "./listener.js";
import PlatformInstance, { platformInstances } from "./platform-instance.js";
import ProcessManager from "./process-manager.js";

describe("ProcessManager", () => {
    let sandbox: sinon.SinonSandbox;
    let maxPlatformInstances: number;
    let maxInstancesPerSession: number;
    let maxInstancesPerIp: number;
    let maxStartsPerIpPerMinute: number;
    let manager: ProcessManager;

    function fakePlatforms(persist: boolean) {
        const platforms = new Map();
        platforms.set("fakeplatform", {
            config: { persist },
            contextUrl: "https://sockethub.org/ns/context/platform/fakeplatform/v1.jsonld",
        });
        return platforms;
    }

    // Marks the instance's forked child process as alive (isProcessAlive
    // sends signal 0 to this pid; the test runner's own pid always exists)
    // or dead (falsy pid short-circuits isProcessAlive to false).
    function setAlive(pi: PlatformInstance, alive: boolean) {
        pi.process = {
            ...pi.process,
            pid: alive ? process.pid : undefined,
            exitCode: null,
        } as never;
    }

    beforeEach(() => {
        sandbox = sinon.createSandbox();
        platformInstances.clear();
        maxPlatformInstances = 0;
        maxInstancesPerSession = 0;
        maxInstancesPerIp = 0;
        maxStartsPerIpPerMinute = 0;

        sandbox
            .stub(PlatformInstance.prototype, "createQueue")
            .callsFake(function (this: PlatformInstance) {
                this.JobQueue = sandbox.stub().returns({
                    shutdown: sandbox.stub().resolves(),
                    disconnect: sandbox.stub().resolves(),
                    on: sandbox.stub(),
                }) as never;
            });
        sandbox
            .stub(PlatformInstance.prototype, "initProcess")
            .callsFake(function (this: PlatformInstance) {
                this.process = {
                    pid: process.pid,
                    exitCode: null,
                    on: sandbox.spy(),
                    removeListener: sandbox.spy(),
                    removeAllListeners: sandbox.spy(),
                    unref: sandbox.spy(),
                    kill: sandbox.spy(),
                    send: sandbox.spy(),
                } as never;
            });
        sandbox
            .stub(PlatformInstance.prototype, "createGetSocket")
            .callsFake(function (this: PlatformInstance) {
                this.getSocket = sandbox.stub() as never;
            });

        const realGet = config.get;
        sandbox.stub(config, "get").callsFake((key: string) => {
            if (key === "limits:maxPlatformInstances") {
                return maxPlatformInstances;
            }
            if (key === "limits:maxInstancesPerSession") return maxInstancesPerSession;
            if (key === "limits:maxInstancesPerIp") return maxInstancesPerIp;
            if (key === "limits:maxStartsPerIpPerMinute") return maxStartsPerIpPerMinute;
            return realGet(key);
        });

        manager = new ProcessManager(
            "parent id",
            "parent secret 1",
            "parent secret 2",
            { version: "0.0.0", platforms: fakePlatforms(true) },
        );
    });

    afterEach(() => {
        sandbox.restore();
        platformInstances.clear();
        resetConnectionScopes();
    });

    // Stands in for the credentials event: registers what a session submitted
    // for an actor, which is what the instance key is derived from.
    function submitCredentials(
        sessionId: string,
        actor: string,
        object: Record<string, unknown>,
    ) {
        beginCredentialScope(sessionId, "fakeplatform", actor).resolve({
            "@context": [],
            type: "credentials",
            actor: { id: actor, type: "person" },
            object: { type: "credentials", ...object },
        } as never);
    }

    it("attaches an admitted HTTP caller before a concurrent disconnect checks for peers", async () => {
        submitCredentials("socket", "actor", { password: "same-secret" });
        submitCredentials("http:req", "actor", { password: "same-secret" });
        const pi = await manager.get("fakeplatform", "actor", "socket");
        try {
            // The disconnect resumes while the HTTP lookup is returning.
            const disconnect = manager.get("fakeplatform", "actor", "socket")
                .then((worker) => worker.hasOtherSessions("socket"));
            const request = manager.get(
                "fakeplatform", "actor", undefined, "192.0.2.1", "http:req",
                (queueId) => registerHttpSession(queueId, "http:req"),
            );
            const [hasPeer, worker] = await Promise.all([disconnect, request]);
            expect(worker).toBe(pi);
            expect(hasPeer).toBeTrue();
        } finally {
            unregisterHttpSession(pi.queueId, "http:req");
        }
    });

    it("keeps session-owned platform connections separate", async () => {
        const platforms = fakePlatforms(true);
        platforms.get("fakeplatform").config.shareConnections = false;
        const privateManager = new ProcessManager("parent", "secret1", "secret2", {
            version: "0.0.0", platforms,
        });
        submitCredentials("session-a", "actor", { password: "same-secret" });
        submitCredentials("session-b", "actor", { password: "same-secret" });
        const first = await privateManager.get("fakeplatform", "actor", "session-a");
        const second = await privateManager.get("fakeplatform", "actor", "session-b");
        const again = await privateManager.get("fakeplatform", "actor", "session-a");
        expect(first).not.toBe(second);
        expect(first).toBe(again);
        expect(platformInstances.size).toBe(2);
    });

    it("retires a previous private worker when its session replaces credentials", async () => {
        const platforms = fakePlatforms(true);
        platforms.get("fakeplatform").config.shareConnections = false;
        const privateManager = new ProcessManager("parent", "secret1", "secret2", { version: "0.0.0", platforms });
        submitCredentials("session-a", "actor", { imap: { token: "old-token" } });
        submitCredentials("session-b", "actor", { imap: { token: "old-token" } });
        const previous = await privateManager.get("fakeplatform", "actor", "session-a");
        const peer = await privateManager.get("fakeplatform", "actor", "session-b");
        const otherActor = await privateManager.get("fakeplatform", "other", "session-a");
        const pending = sandbox.spy();
        previous.registerCompletedJobHandler("pending-send", pending);
        submitCredentials("session-a", "actor", { imap: { token: "new-token" } });
        const replacement = await privateManager.get("fakeplatform", "actor", "session-a");
        sinon.assert.calledOnce(pending);
        expect(pending.firstCall.args[0].error).toContain("submission may already have succeeded");
        expect(previous.completedJobHandlers.size).toBe(0);
        expect(replacement).not.toBe(previous);
        expect(previous.sessions.has("session-a")).toBeFalse();
        expect(platformInstances.has(previous.id)).toBeFalse();
        sinon.assert.calledOnce(previous.process.kill);
        expect(peer.sessions.has("session-b")).toBeTrue();
        expect(otherActor.sessions.has("session-a")).toBeTrue();
        expect(platformInstances.size).toBe(3);
    });

    it("serializes private scope replacements and frees capacity before starting a new worker", async () => {
        maxPlatformInstances = 1;
        maxInstancesPerSession = 1;
        const platforms = fakePlatforms(true);
        platforms.get("fakeplatform").config.shareConnections = false;
        const privateManager = new ProcessManager("parent", "secret1", "secret2", { version: "0.0.0", platforms });
        submitCredentials("session-a", "actor", { token: "old-token" });
        const previous = await privateManager.get("fakeplatform", "actor", "session-a");
        submitCredentials("session-a", "actor", { token: "new-token" });
        const [first, second] = await Promise.all([
            privateManager.get("fakeplatform", "actor", "session-a"),
            privateManager.get("fakeplatform", "actor", "session-a"),
        ]);
        expect(first).not.toBe(previous);
        expect(first).toBe(second);
        expect(platformInstances.size).toBe(1);
        sinon.assert.calledOnce(previous.process.kill);
    });

    it("disabled cap (0) allows unbounded instance creation", async () => {
        maxPlatformInstances = 0;
        for (let i = 0; i < 5; i++) {
            await manager.get("fakeplatform", `actor-${i}`, "session-a");
        }
        expect(platformInstances.size).toEqual(5);
    });

    it("blocks a new actor once the cap is reached", async () => {
        maxPlatformInstances = 1;
        await manager.get("fakeplatform", "actor-a", "session-a");
        await expect(manager.get("fakeplatform", "actor-b", "session-a")).rejects.toThrow(
            /platform instance limit reached/,
        );
        expect(platformInstances.size).toEqual(1);
    });

    it("always allows reusing a live instance regardless of the cap", async () => {
        maxPlatformInstances = 1;
        const first = await manager.get("fakeplatform", "actor-a", "session-a");
        setAlive(first, true);
        const second = await manager.get("fakeplatform", "actor-a", "session-a");
        expect(second).toBe(first);
        expect(platformInstances.size).toEqual(1);
    });

    it("allows the same actor to replace its own dead instance at the cap", async () => {
        maxPlatformInstances = 1;
        const first = await manager.get("fakeplatform", "actor-a", "session-a");
        setAlive(first, false);
        await manager.get("fakeplatform", "actor-a", "session-a");
        expect(platformInstances.size).toEqual(1);
    });

    it("moves in-flight job callbacks onto the worker that replaces a dead one", async () => {
        const first = await manager.get("fakeplatform", "actor-a", "session-a");
        const pending = sandbox.spy();
        first.registerCompletedJobHandler("running-send", pending);
        setAlive(first, false);
        const second = await manager.get("fakeplatform", "actor-a", "session-a");
        expect(second).not.toBe(first);
        expect(second.queueId).toEqual(first.queueId);
        sinon.assert.notCalled(pending);
        expect(first.completedJobHandlers.size).toBe(0);
        expect(second.completedJobHandlers.get("running-send")).toBe(pending);
    });

    it("marks a dead instance as replaced before shutting it down", async () => {
        const first = await manager.get("fakeplatform", "actor-a", "session-a");
        setAlive(first, false);
        const markReplaced = sandbox.spy(first, "markReplaced");
        const shutdown = sandbox.stub(first, "shutdown").resolves();
        const second = await manager.get("fakeplatform", "actor-a", "session-a");
        expect(second).not.toBe(first);
        sinon.assert.calledOnce(markReplaced);
        sinon.assert.calledOnce(shutdown);
        expect(markReplaced.calledBefore(shutdown)).toEqual(true);
    });

    it("the dead instance's teardown does not evict the replacement from the map", async () => {
        const first = await manager.get("fakeplatform", "actor-a", "session-a");
        setAlive(first, false);
        const second = await manager.get("fakeplatform", "actor-a", "session-a");
        expect(second).not.toBe(first);
        expect(platformInstances.get(second.id)).toBe(second);
    });

    it("replacement inherits the dead instance queue id", async () => {
        const first = await manager.get("fakeplatform", "actor-a", "session-a");
        const queueId = first.queueId;
        setAlive(first, false);
        const second = await manager.get("fakeplatform", "actor-a", "session-a");
        expect(second).not.toBe(first);
        expect(second.queueId).toEqual(queueId);
    });

    it("does not shut down a live instance when reusing it", async () => {
        const first = await manager.get("fakeplatform", "actor-a", "session-a");
        setAlive(first, true);
        const markReplaced = sandbox.spy(first, "markReplaced");
        const shutdown = sandbox.stub(first, "shutdown").resolves();
        const second = await manager.get("fakeplatform", "actor-a", "session-a");
        expect(second).toBe(first);
        sinon.assert.notCalled(markReplaced);
        sinon.assert.notCalled(shutdown);
    });

    it("waits for the dead instance's in-flight teardown before creating the replacement", async () => {
        const first = await manager.get("fakeplatform", "actor-a", "session-a");
        setAlive(first, false);
        let releaseTeardown: () => void;
        const teardown = new Promise<void>((resolve) => {
            releaseTeardown = resolve;
        });
        sandbox.stub(first, "shutdown").returns(teardown);
        let second: PlatformInstance | undefined;
        const pending = manager.get("fakeplatform", "actor-a", "session-a").then((pi) => {
            second = pi;
            return pi;
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        // The replacement (and its queue, which shares the dead instance's
        // Redis queue name) must not exist while the old teardown — which
        // may be obliterating that queue — is still running; jobs added to
        // the replacement's queue in that window would be destroyed.
        expect(second).toBeUndefined();
        releaseTeardown();
        const replacement = await pending;
        expect(replacement).not.toBe(first);
        expect(platformInstances.get(replacement.id)).toBe(replacement);
    });

    it("waits for a crashed process to go before starting afresh", async () => {
        const first = await manager.get("fakeplatform", "actor-a", "session-a");
        // Still running, to send its crash report.
        first.crashed = true;
        let exit: () => void;
        sandbox.stub(first, "shutdown").callsFake(async () => {
            await new Promise<void>((resolve) => {
                exit = resolve;
            });
            platformInstances.delete(first.id);
        });
        let second: PlatformInstance | undefined;
        const pending = manager
            .get("fakeplatform", "actor-a", "session-a")
            .then((pi) => {
                second = pi;
            });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(second).toBeUndefined();
        exit();
        await pending;
        expect(second).not.toBe(first);
        // The crashed process's jobs were answered; they must not run again.
        expect(second.queueId).not.toEqual(first.queueId);
    });

    it("concurrent requests for the same dead instance produce a single replacement", async () => {
        const first = await manager.get("fakeplatform", "actor-a", "session-a");
        setAlive(first, false);
        const [a, b] = await Promise.all([
            manager.get("fakeplatform", "actor-a", "session-a"),
            manager.get("fakeplatform", "actor-a", "session-a"),
        ]);
        expect(a).toBe(b);
        expect(platformInstances.size).toEqual(1);
    });

    it("rechecks capacity after a dead worker finishes teardown", async () => {
        maxPlatformInstances = 1;
        const first = await manager.get("fakeplatform", "a", "a");
        const queue = first.queue;
        const pending = sandbox.spy();
        first.registerCompletedJobHandler("running-send", pending);
        setAlive(first, false);
        let release: () => void = () => {};
        const teardown = new Promise<void>((resolve) => { release = resolve; });
        sandbox.stub(first, "shutdown").callsFake(async () => {
            platformInstances.delete(first.id);
            await teardown;
        });
        const replacement = manager.get("fakeplatform", "a", "a");
        await new Promise((resolve) => setTimeout(resolve, 0));
        await manager.get("fakeplatform", "b", "b");
        release();
        await expect(replacement).rejects.toThrow("platform instance limit reached");
        expect(platformInstances.size).toBe(1);
        // The refused handoff must answer the dead worker's jobs. Leaving
        // them registered answers nothing: the instance is gone, and the
        // next start of this actor opens a different queue.
        sandbox.assert.calledOnce(pending);
        expect(pending.firstCall.args[0].error).toContain("could not be restarted");
        sandbox.assert.calledOnce(queue.shutdown);
    });

    it("holds a dead worker's slot until its replacement is committed", async () => {
        maxPlatformInstances = 1;
        const first = await manager.get("fakeplatform", "a", "a");
        const queue = first.queue;
        const pending = sandbox.spy();
        first.registerCompletedJobHandler("running-send", pending);
        setAlive(first, false);
        let release: () => void = () => {};
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const shutdown = first.shutdown.bind(first);
        sandbox.stub(first, "shutdown").callsFake(async () => {
            await shutdown();
            await gate;
        });
        const replacementPromise = manager.get("fakeplatform", "a", "a");
        await new Promise((resolve) => setTimeout(resolve, 0));
        // Teardown has finished and still holds the only slot, so a second
        // actor cannot take it out from under the replacement.
        await expect(manager.get("fakeplatform", "b", "b")).rejects.toThrow(
            /platform instance limit reached/,
        );
        release();
        const replacement = await replacementPromise;
        expect(replacement).not.toBe(first);
        expect(replacement.queueId).toEqual(first.queueId);
        expect(platformInstances.get(replacement.id)).toBe(replacement);
        expect(platformInstances.size).toBe(1);
        sinon.assert.notCalled(pending);
        expect(replacement.completedJobHandlers.get("running-send")).toBe(pending);
        sandbox.assert.notCalled(queue.shutdown);
        sandbox.assert.called(queue.disconnect);
    });

    it("delivers an in-flight result before moving the dead worker's callbacks", async () => {
        const first = await manager.get("fakeplatform", "a", "a");
        const pending = sandbox.spy();
        first.registerCompletedJobHandler("running-send", pending);
        setAlive(first, false);
        const order: Array<string> = [];
        first.queue.settleResults = sandbox.stub().callsFake(async () => {
            order.push("settle");
            // The callback must still be here: the result handler emits on
            // this instance, and the replacement never reads the old event.
            expect(first.completedJobHandlers.has("running-send")).toBe(true);
        });
        first.queue.disconnect = sandbox.stub().callsFake(async () => {
            order.push("disconnect");
        });
        const replacement = await manager.get("fakeplatform", "a", "a");
        expect(order).toEqual(["settle", "disconnect"]);
        expect(replacement).not.toBe(first);
        expect(replacement.completedJobHandlers.get("running-send")).toBe(
            pending,
        );
        sinon.assert.notCalled(pending);
    });

    it("commits a replacement before the old queue finishes closing", async () => {
        maxInstancesPerIp = 1;
        for (const session of ["s1", "s2"]) {
            submitCredentials(session, "a", { password: "shared" });
        }
        const first = await manager.get("fakeplatform", "a", "s1", "10.0.0.1");
        setAlive(first, false);
        let release: () => void = () => {};
        first.queue.disconnect.returns(
            new Promise<void>((resolve) => {
                release = resolve;
            }),
        );
        // Another address restarts the shared worker. While the dead worker's
        // queue is still closing, that address must already be charged for it.
        const replacementPromise = manager.get("fakeplatform", "a", "s2", "10.0.0.2");
        await new Promise((resolve) => setTimeout(resolve, 0));
        await expect(manager.get("fakeplatform", "b", "s2", "10.0.0.2")).rejects.toThrow("per-address");
        release();
        const replacement = await replacementPromise;
        expect(replacement).not.toBe(first);
        expect(replacement.id).toBe(first.id);
        expect(platformInstances.get(replacement.id)).toBe(replacement);
        expect(platformInstances.size).toBe(1);
    });

    it("answers a dead worker's jobs and frees its slot when the replacement fails to start", async () => {
        maxPlatformInstances = 1;
        const first = await manager.get("fakeplatform", "a", "a");
        const queue = first.queue;
        const pending = sandbox.spy();
        first.registerCompletedJobHandler("running-send", pending);
        setAlive(first, false);
        // biome-ignore lint/suspicious/noExplicitAny: private factory
        const create = sandbox.stub(manager as any, "createPlatformInstance").throws(new Error("fork failed"));
        await expect(manager.get("fakeplatform", "a", "a")).rejects.toThrow("fork failed");
        sandbox.assert.calledOnce(pending);
        expect(pending.firstCall.args[0].error).toContain("could not be restarted");
        sandbox.assert.calledOnce(queue.shutdown);
        expect(platformInstances.size).toBe(0);
        create.restore();
        await manager.get("fakeplatform", "b", "b");
    });

    it("bounds concurrent actor churn per session while admitting another client", async () => {
        maxPlatformInstances = 3;
        maxInstancesPerSession = 1;
        const results = await Promise.allSettled([
            manager.get("fakeplatform", "a", "attacker"),
            manager.get("fakeplatform", "b", "attacker"),
        ]);
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
        await manager.get("fakeplatform", "c", "victim");
        expect(platformInstances.size).toBe(2);
    });

    it("bounds multiple sockets and HTTP sessions at one IP", async () => {
        maxInstancesPerIp = 1;
        const first = await manager.get("fakeplatform", "a", undefined, "10.0.0.1", "http-a");
        await expect(manager.get("fakeplatform", "b", "socket-b", "10.0.0.1")).rejects.toThrow("per-address");
        await expect(manager.get("fakeplatform", "c", undefined, "10.0.0.1", "http-c")).rejects.toThrow("per-address");
        await manager.get("fakeplatform", "d", "socket-d", "10.0.0.2");
        await first.shutdown();
        await manager.get("fakeplatform", "e", "socket-e", "10.0.0.1");
    });

    it("bounds per-IP start churn even when nothing stays running", async () => {
        maxStartsPerIpPerMinute = 2;
        const a = await manager.get("fakeplatform", "a", "s1", "10.0.0.1");
        expect(await manager.get("fakeplatform", "a", "s1", "10.0.0.1")).toBe(a);
        await a.shutdown();
        const b = await manager.get("fakeplatform", "b", "s2", "10.0.0.1");
        await b.shutdown();
        await expect(manager.get("fakeplatform", "c", "s3", "10.0.0.1")).rejects.toThrow("start rate");
        await manager.get("fakeplatform", "c", "s4", "10.0.0.2");
        const clock = sandbox.useFakeTimers({ now: Date.now() + 60_000, toFake: ["Date"] });
        await manager.get("fakeplatform", "c", "s3", "10.0.0.1");
        clock.restore();
    });

    it("does not charge the start budget for requests rejected by instance caps", async () => {
        maxStartsPerIpPerMinute = 2;
        maxInstancesPerIp = 1;
        const a = await manager.get("fakeplatform", "a", "s1", "10.0.0.1");
        for (const actor of ["b", "c", "d"]) {
            await expect(manager.get("fakeplatform", actor, "s1", "10.0.0.1")).rejects.toThrow("per-address");
        }
        await a.shutdown();
        await manager.get("fakeplatform", "e", "s1", "10.0.0.1");
    });

    it("keeps the old worker when a credential replacement is over the start budget", async () => {
        maxStartsPerIpPerMinute = 1;
        const platforms = fakePlatforms(true);
        platforms.get("fakeplatform").config.shareConnections = false;
        const privateManager = new ProcessManager("parent", "secret1", "secret2", {
            version: "0.0.0", platforms,
        });
        submitCredentials("s1", "a", { password: "one" });
        const old = await privateManager.get("fakeplatform", "a", "s1", "10.0.0.1");
        submitCredentials("s1", "a", { password: "two" });
        await expect(privateManager.get("fakeplatform", "a", "s1", "10.0.0.1")).rejects.toThrow("start rate");
        expect(platformInstances.get(old.id)).toBe(old);
        expect(old.sessions.has("s1")).toBe(true);
    });

    it("charges shared instances to each attached session and IP", async () => {
        maxInstancesPerSession = 1;
        maxInstancesPerIp = 1;
        for (const session of ["a", "b"]) {
            submitCredentials(session, "shared", { password: "shared" });
        }
        const shared = await manager.get("fakeplatform", "shared", "a", "10.0.0.1");
        await manager.get("fakeplatform", "shared", "b", "10.0.0.2");
        await expect(manager.get("fakeplatform", "other", "b", "10.0.0.2")).rejects.toThrow("per-session");
        await expect(manager.get("fakeplatform", "other", "c", "10.0.0.2")).rejects.toThrow("per-address");
        expect(await manager.get("fakeplatform", "shared", "b", "10.0.0.2")).toBe(shared);
    });

    it("checks owner limits before joining an existing shared instance", async () => {
        maxInstancesPerSession = 1;
        await manager.get("fakeplatform", "own", "b");
        for (const session of ["a", "b"]) submitCredentials(session, "shared", { password: "shared" });
        const shared = await manager.get("fakeplatform", "shared", "a");
        await expect(manager.get("fakeplatform", "shared", "b")).rejects.toThrow("per-session");
        expect(shared.sessions.has("b")).toBe(false);
    });

    it("starts and restarts stateless workers at the persistent cap", async () => {
        maxPlatformInstances = 1;
        const stateless = new ProcessManager("parent", "secret1", "secret2", {
            version: "0.0.0", platforms: fakePlatforms(false),
        });
        const first = await stateless.get("fakeplatform", "feed");
        await manager.get("fakeplatform", "a", "a");
        setAlive(first, false);
        const second = await stateless.get("fakeplatform", "feed");
        expect(second).not.toBe(first);
        expect(platformInstances.size).toBe(2);
    });

    describe("connection scope", () => {
        const originalIo = (listener as unknown as { io: unknown }).io;
        afterEach(() => {
            (listener as unknown as { io: unknown }).io = originalIo;
        });

        it("a different session with different credentials gets its own instance", async () => {
            submitCredentials("session-a", "actor-a", { password: "correct" });
            submitCredentials("session-b", "actor-a", { password: "guessed" });

            const mine = await manager.get(
                "fakeplatform",
                "actor-a",
                "session-a",
            );
            const theirs = await manager.get(
                "fakeplatform",
                "actor-a",
                "session-b",
            );

            expect(theirs).not.toBe(mine);
            expect(platformInstances.size).toEqual(2);
        });

        it("a session with matching credentials shares the instance", async () => {
            submitCredentials("session-a", "actor-a", { password: "shared" });
            submitCredentials("session-b", "actor-a", { password: "shared" });

            const first = await manager.get(
                "fakeplatform",
                "actor-a",
                "session-a",
            );
            const second = await manager.get(
                "fakeplatform",
                "actor-a",
                "session-b",
            );

            expect(second).toBe(first);
            expect(platformInstances.size).toEqual(1);
        });

        it("knowing the actor id alone reaches nothing", async () => {
            submitCredentials("session-a", "actor-a", { password: "correct" });
            const mine = await manager.get(
                "fakeplatform",
                "actor-a",
                "session-a",
            );

            // No credentials submitted: an actor id is all this session has.
            const probe = await manager.get(
                "fakeplatform",
                "actor-a",
                "session-b",
            );

            expect(probe).not.toBe(mine);
        });

        it("two anonymous sessions on one actor stay separate", async () => {
            const first = await manager.get(
                "fakeplatform",
                "actor-a",
                "session-a",
                "10.0.0.1",
            );
            const second = await manager.get(
                "fakeplatform",
                "actor-a",
                "session-b",
                "10.0.0.2",
            );

            expect(second).not.toBe(first);
        });

        it("an anonymous refresh from the same ip reuses the instance", async () => {
            // socket-1 is connected for the first call, then goes away.
            (listener as unknown as { io: unknown }).io = {
                sockets: { sockets: new Map([["socket-1", {}]]) },
            };
            const first = await manager.get(
                "fakeplatform",
                "actor-a",
                "socket-1",
                "127.0.0.1",
            );
            // socket-1 has gone away; the refreshed page arrives as socket-2.
            (listener as unknown as { io: unknown }).io = {
                sockets: { sockets: new Map([["socket-2", {}]]) },
            };
            const second = await manager.get(
                "fakeplatform",
                "actor-a",
                "socket-2",
                "127.0.0.1",
            );
            expect(second).toBe(first);
            expect(platformInstances.size).toEqual(1);
        });

        it("a credentials failure fails the action", async () => {
            const handle = beginCredentialScope(
                "session-a",
                "fakeplatform",
                "actor-a",
            );
            const pending = manager.get(
                "fakeplatform",
                "actor-a",
                "session-a",
            );
            handle.reject(new Error("credentials store unavailable"));

            await expect(pending).rejects.toThrow(
                "credentials store unavailable",
            );
            expect(platformInstances.size).toEqual(0);
        });
    });
});
