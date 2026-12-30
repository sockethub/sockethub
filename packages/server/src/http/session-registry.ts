/**
 * Track requests by queue ID, which survives an actor rename and follows
 * pending jobs when a worker is replaced.
 */
const httpSessions = new Map<string, Set<string>>();

export function registerHttpSession(queueId: string, sessionId: string): void {
    let sessions = httpSessions.get(queueId);
    if (!sessions) {
        sessions = new Set();
        httpSessions.set(queueId, sessions);
    }
    sessions.add(sessionId);
}

export function unregisterHttpSession(
    queueId: string,
    sessionId: string,
): void {
    const sessions = httpSessions.get(queueId);
    if (sessions?.delete(sessionId) && sessions.size === 0) {
        httpSessions.delete(queueId);
    }
}

export function hasHttpSessions(
    queueId: string,
    exceptSessionId?: string,
): boolean {
    const sessions = httpSessions.get(queueId);
    if (!sessions) return false;
    for (const id of sessions) {
        if (id !== exceptSessionId) return true;
    }
    return false;
}
