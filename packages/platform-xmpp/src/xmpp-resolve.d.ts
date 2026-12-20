declare module "@xmpp/resolve/lib/dns.js" {
    export function resolve(
        domain: string,
        options?: { srv?: Array<{ service: string; protocol: string }> },
    ): Promise<Array<{ uri: string }>>;
}
