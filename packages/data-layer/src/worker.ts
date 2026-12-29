/**
 * What a platform process needs from the data layer: take jobs off its queue
 * and read a session's credentials. Built without BullMQ's queue side, so
 * import the package root to add jobs. The server must not import this; it
 * would load BullMQ twice.
 */
export {
    CredentialsStore,
    type CredentialsStoreInterface,
    type CredentialsStoreOptions,
} from "./credentials-store.js";
export { JobWorker, type JobWorkerOptions } from "./job-worker.js";
export type * from "./types.js";
