import type { CompletedJobHandler } from "@sockethub/schemas";
import { getPlatformId } from "@sockethub/util/crypto";
import type { IInitObject } from "./bootstrap/init.js";
import config from "./config.js";
import {
    type ConnectionScope,
    rememberAnonymousScope,
    resolveConnectionScope,
} from "./connection-scope.js";
import PlatformInstance, {
    type PlatformInstanceParams,
    platformInstances,
} from "./platform-instance.js";
import type { MessageToPlatformChild } from "./platform-ipc.js";

class ProcessManager {
    private readonly parentId: string;
    private readonly parentSecret1: string;
    private readonly parentSecret2: string;
    private init: IInitObject;
    // per-identifier serialization of ensureProcess runs; see ensureProcess()
    private readonly ensureChains = new Map<string, Promise<void>>();
    // persistent instance starts per client IP in the current minute
    private readonly startsPerIp = new Map<string, number>();
    private startsWindowBegan = 0;

    constructor(
        parentId: string,
        parentSecret1: string,
        parentSecret2: string,
        init: IInitObject,
    ) {
        this.parentId = parentId;
        this.parentSecret1 = parentSecret1;
        this.parentSecret2 = parentSecret2;
        this.init = init;
    }

    /**
     * @param sessionId socket id to register with the instance; absent for HTTP
     * @param credentialSessionId session the credentials were submitted under.
     *   Defaults to `sessionId`; HTTP passes its own single-use session, which
     *   is not a socket.
     * @param onPersistentQueue registers the HTTP request when admitted to a
     *   persistent worker, before a concurrent disconnect can inspect it.
     */
    async get(
        platform: string,
        actorId: string,
        sessionId?: string,
        sessionIp?: string,
        credentialSessionId?: string,
        onPersistentQueue?: (queueId: string) => void,
    ): Promise<PlatformInstance> {
        const platformDetails = this.init.platforms.get(platform);
        // A persistent instance is selected by actor *and* a server-derived
        // scope, so a client-supplied actor id on its own can neither reach
        // another session's connection nor reveal that one exists. Rejects
        // when this session's credentials failed to store.
        const connectionScope = platformDetails.config.persist
            ? await resolveConnectionScope(platform, actorId, {
                  credentialSessionId: credentialSessionId ?? sessionId,
                  socketSessionId: sessionId,
                  sessionIp,
                  shareConnections: platformDetails.config.shareConnections,
              })
            : undefined;
        const pi = platformDetails.config.persist
            ? // ensure process is started - one for each actor
              await this.ensureProcess(
                  platform,
                  sessionId,
                  actorId,
                  sessionIp,
                  connectionScope,
                  onPersistentQueue,
              )
            : // ensure process is started - one for all jobs
              await this.ensureProcess(platform);
        pi.config = platformDetails.config;
        pi.contextUrl = platformDetails.contextUrl;
        return pi;
    }

    private createPlatformInstance(
        identifier: string,
        platform: string,
        actor?: string,
        scope?: string,
        queueId?: string,
    ): PlatformInstance {
        const secrets: MessageToPlatformChild = [
            "secrets",
            {
                parentSecret1: this.parentSecret1,
                parentSecret2: this.parentSecret2,
            },
        ];
        const platformInstanceConfig: PlatformInstanceParams = {
            identifier: identifier,
            platform: platform,
            parentId: this.parentId,
            parentSecret1: this.parentSecret1,
            actor: actor,
            scope: scope,
            queueId: queueId,
        };
        const platformInstance = new PlatformInstance(platformInstanceConfig);
        platformInstance.initQueue(this.parentSecret1 + this.parentSecret2);
        platformInstance.process.send(secrets);
        return platformInstance;
    }

    /**
     * ensureProcessNow() yields the event loop while awaiting a dead
     * predecessor's teardown, so two concurrent messages for the same
     * identifier could otherwise both find no live instance and each fork
     * a replacement child. Chain runs per identifier so only one is
     * inspecting or creating that identifier's instance at a time.
     */
    private ensureProcess(
        platform: string,
        sessionId?: string,
        actor?: string,
        sessionIp?: string,
        connectionScope?: ConnectionScope,
        onPersistentQueue?: (queueId: string) => void,
    ): Promise<PlatformInstance> {
        const identifier = getPlatformId(
            platform,
            actor,
            connectionScope?.scope,
        );
        const platformConfig = this.init.platforms.get(platform).config;
        const privateSession =
            platformConfig.persist &&
            platformConfig.shareConnections === false &&
            sessionId;
        const chainKey = privateSession
            ? JSON.stringify([platform, actor, sessionId])
            : identifier;
        const prior = this.ensureChains.get(chainKey) ?? Promise.resolve();
        const run = prior.then(() =>
            this.ensureProcessNow(
                identifier,
                platform,
                sessionId,
                actor,
                sessionIp,
                connectionScope,
                onPersistentQueue,
            ),
        );
        // Park a settled (never-rejecting) copy for the next caller, and
        // drop it once the chain drains so the map doesn't grow unboundedly.
        const settled = run.then(
            (): undefined => undefined,
            (): undefined => undefined,
        );
        this.ensureChains.set(chainKey, settled);
        settled.then(() => {
            if (this.ensureChains.get(chainKey) === settled) {
                this.ensureChains.delete(chainKey);
            }
        });
        return run;
    }

    private async ensureProcessNow(
        identifier: string,
        platform: string,
        sessionId?: string,
        actor?: string,
        sessionIp?: string,
        connectionScope?: ConnectionScope,
        onPersistentQueue?: (queueId: string) => void,
    ): Promise<PlatformInstance> {
        const platformConfig = this.init.platforms.get(platform).config;
        let existing = platformInstances.get(identifier);
        if (existing?.crashed) {
            // Still sending its crash report, and its connection may still be
            // open. Start afresh once it is gone.
            await existing.shutdown();
            existing = platformInstances.get(identifier);
        }
        // Check (without charging) before replacing credentials tears down
        // the old worker, so a rejected start leaves that connection in place.
        if (actor !== undefined && !(existing && this.isProcessAlive(existing)))
            this.assertStartRate(sessionIp, false);
        if (
            platformConfig.persist &&
            platformConfig.shareConnections === false &&
            sessionId
        ) {
            for (const previous of platformInstances.values()) {
                if (
                    previous.id === identifier ||
                    previous.name !== platform ||
                    previous.actorId !== actor ||
                    !previous.sessions.has(sessionId)
                )
                    continue;
                previous.deregisterSession(sessionId);
                if (!previous.sessions.size)
                    await previous.shutdown(
                        "credentials replaced; pending operation interrupted; message submission may already have succeeded; do not automatically retry sends",
                    );
            }
        }
        const reusable = existing && this.isProcessAlive(existing);
        this.assertInstanceCapacity(
            platform,
            identifier,
            actor === undefined,
            sessionId,
            sessionIp,
            !!reusable,
        );
        let inheritedQueueId: string | undefined;
        let pendingHandlers: Array<[string, CompletedJobHandler]> = [];
        if (existing && !reusable) {
            // The replacement created below shares `identifier` and the Redis
            // queue name the dead instance was using. Mark the dead instance as
            // replaced *before* teardown so a teardown started here leaves the
            // shared queue's jobs intact (#1166), and *await* the teardown so
            // one already in flight — a crash-close teardown pauses and
            // obliterates the queue — finishes before the replacement's queue
            // exists to be damaged by it.
            //
            // markReplaced() also makes the close handler skip its error
            // report, and this shutdown() is given no error, so neither path
            // answers callbacks for jobs still in the queue. Those callbacks
            // are moved onto the replacement below, once this start is
            // committed. A close that already answered them leaves nothing to
            // move, so the job is not delivered twice.
            //
            // shutdown() of a replaced worker leaves it in the map. The slot
            // has to stay taken until the replacement is committed: deleting
            // it here lets another start pass the cap during this yield, the
            // recheck below then refuses, and the callbacks and queue are
            // nobody's. Nothing retries that handoff, because this instance
            // is no longer findable.
            inheritedQueueId = existing.queueId;
            existing.markReplaced();
            await existing.shutdown();
            // A completion already awaiting its job record emits on this
            // queue. The replacement's event stream starts at the end and
            // will not see it, and disconnect() drops the listener, so the
            // handler would then delete the result with nobody waiting.
            // Deliver it now, while the callback is still registered here.
            // The slot stays taken across this yield, as it did for shutdown.
            await existing.settleQueueResults();
            try {
                // Still rechecked: a start that removed this entry (or a
                // per-session / per-address cap) can make the replacement
                // illegal. Refuse before forking, and do not leave the
                // preserved queue or its callbacks behind.
                this.assertInstanceCapacity(
                    platform,
                    identifier,
                    actor === undefined,
                    sessionId,
                    sessionIp,
                    false,
                );
                if (actor !== undefined) this.assertStartRate(sessionIp, true);
            } catch (err) {
                await existing.abandonReplacement();
                throw err;
            }
        } else if (!reusable && actor !== undefined) {
            // Charge only a start that is about to fork.
            this.assertStartRate(sessionIp, true);
        }
        // Synchronous from the checks above to the map commit below, so no
        // other start can pass the same caps in between.
        let platformInstance: PlatformInstance;
        try {
            platformInstance = reusable
                ? existing
                : this.createPlatformInstance(
                      identifier,
                      platform,
                      actor,
                      connectionScope?.scope,
                      inheritedQueueId,
                  );
        } catch (err) {
            if (existing && !reusable) await existing.abandonReplacement();
            throw err;
        }
        let released: Promise<void> | undefined;
        if (existing && !reusable) {
            pendingHandlers = existing.takePendingJobHandlers();
            // Only now that the replacement exists. Until then the old queue
            // object is the only handle that can obliterate the jobs.
            // An in-flight result was delivered before the callbacks moved.
            released = existing.releaseReplacedQueue().catch(() => undefined);
        }
        for (const [title, handler] of pendingHandlers) {
            platformInstance.registerCompletedJobHandler(title, handler);
        }
        if (sessionIp && !platformInstance.global) {
            platformInstance.ownerIps.add(sessionIp);
        }
        if (sessionId) {
            platformInstance.registerSession(sessionId, sessionIp);
        }
        // Attach both transports before yielding. A disconnect can resume
        // while this lookup is still returning through the promise chain.
        onPersistentQueue?.(platformInstance.queueId);
        platformInstances.set(identifier, platformInstance);
        // Session-derived scopes are recorded against the instance so a page
        // refresh can reclaim this connection. Cleared in
        // PlatformInstance.shutdown(), so it can never outlive the worker.
        if (connectionScope?.resumption && sessionId) {
            rememberAnonymousScope(
                connectionScope.resumption,
                connectionScope.scope,
                identifier,
                sessionId,
            );
        }
        await released;
        return platformInstance;
    }

    /** Stateless workers are bounded by the enabled platform count, independently
     * of client occupancy. Check owners even when attaching to a shared worker.
     */
    private assertInstanceCapacity(
        platform: string,
        identifier: string,
        global: boolean,
        sessionId?: string,
        sessionIp?: string,
        reusable = false,
    ): void {
        if (global) return;
        const others = [...platformInstances.values()].filter(
            (pi) => pi.id !== identifier && !pi.global,
        );
        const max = Number(config.get("limits:maxPlatformInstances") ?? 0);
        if (!reusable && max > 0 && others.length >= max) {
            throw new Error(
                `platform instance limit reached (${max}); cannot start new ${platform} instance`,
            );
        }
        const perSession = Number(
            config.get("limits:maxInstancesPerSession") ?? 0,
        );
        if (
            perSession > 0 &&
            sessionId &&
            others.filter((pi) => pi.sessions.has(sessionId)).length >=
                perSession
        ) {
            throw new Error(
                `per-session platform instance limit reached (${perSession})`,
            );
        }
        const perIp = Number(config.get("limits:maxInstancesPerIp") ?? 0);
        if (
            perIp > 0 &&
            sessionIp &&
            others.filter((pi) => pi.ownerIps.has(sessionIp)).length >= perIp
        ) {
            throw new Error(
                `per-address platform instance limit reached (${perIp})`,
            );
        }
    }

    /**
     * Instance caps bound how many workers run at once, not how fast a client
     * can churn them (e.g. replacing credentials forks a fresh worker each
     * time). Budget new persistent starts per IP, the one key a client cannot
     * rotate.
     * shortcut: fixed one-minute window allows a 2x burst at the boundary;
     * switch to a sliding window if that burst matters.
     */
    private assertStartRate(
        sessionIp: string | undefined,
        charge: boolean,
    ): void {
        const max = Number(config.get("limits:maxStartsPerIpPerMinute") ?? 0);
        if (!(max > 0) || !sessionIp) return;
        const now = Date.now();
        if (now - this.startsWindowBegan >= 60_000) {
            this.startsPerIp.clear();
            this.startsWindowBegan = now;
        }
        const starts = this.startsPerIp.get(sessionIp) ?? 0;
        if (starts >= max) {
            throw new Error(
                `per-address platform start rate limit reached (${max} per minute)`,
            );
        }
        if (charge) this.startsPerIp.set(sessionIp, starts + 1);
    }

    private isProcessAlive(platformInstance: PlatformInstance): boolean {
        const pid = platformInstance.process?.pid;
        if (!pid) {
            return false;
        }
        if (platformInstance.process.exitCode !== null) {
            return false;
        }
        try {
            process.kill(pid, 0);
            return true;
        } catch (error) {
            const err = error as NodeJS.ErrnoException;
            if (err && err.code === "EPERM") {
                return true;
            }
            return false;
        }
    }
}

export default ProcessManager;
