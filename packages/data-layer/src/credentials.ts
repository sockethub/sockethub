/**
 * The parts of credential handling that the server and its platform processes
 * share and that need no Redis client.
 */
export { buildCredentialsKey } from "./queue-id.js";

export class CredentialsMismatchError extends Error {
    constructor(message: string) {
        super(message);
        // Keep the legacy "Error: ..." string shape in existing callers/tests.
        this.name = "Error";
    }
}
