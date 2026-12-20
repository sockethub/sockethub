export interface XmppElement {
    name: string;
    attrs: Record<string, string | undefined>;
    children: Array<XmppElement | string>;
    is(name: string, xmlns?: string): boolean;
    getText(): string;
    toString(): string;
    getChild(name: string, xmlns?: string): XmppElement | undefined;
    getChildren(name: string, xmlns?: string): XmppElement[];
    getChildText(name: string): string | null;
}

declare module "@xmpp/client" {
    export interface XmppElement {
        name: string;
        attrs: Record<string, string | undefined>;
        children: Array<XmppElement | string>;
        is(name: string, xmlns?: string): boolean;
        getText(): string;
        toString(): string;
        getChild(name: string, xmlns?: string): XmppElement | undefined;
        getChildren(name: string, xmlns?: string): XmppElement[];
        getChildText(name: string): string | null;
    }

    export interface XmppSocket {
        writable: boolean;
        socket?: unknown;
        url?: string;
    }

    export interface XmppTransport {
        prototype: {
            socketParameters(service: string): unknown;
        };
    }

    export interface XmppIqCalleeContext {
        element?: XmppElement;
        stanza: XmppElement;
        type: string;
    }

    export interface XmppIqCallee {
        get(
            namespace: string,
            name: string,
            handler: (
                ctx: XmppIqCalleeContext,
            ) => XmppElement | Promise<XmppElement>,
        ): void;
    }

    export interface XmppClientInstance {
        socket?: XmppSocket | null;
        transports: XmppTransport[];
        status: string;
        iqCallee: XmppIqCallee;
        sasl2?: {
            use(
                namespace: string,
                request: (element: XmppElement) => unknown,
                response: (element: XmppElement) => unknown,
            ): void;
        };
        on(event: string, handler: (...args: unknown[]) => void): void;
        listeners(event: string): Array<(...args: unknown[]) => void>;
        removeListener(
            event: string,
            handler: (...args: unknown[]) => void,
        ): void;
        removeAllListeners(event?: string): void;
        start(): Promise<void>;
        stop(): Promise<void>;
        send(element: XmppElement): Promise<void>;
    }

    export interface XmppClientOptions {
        service: string;
        domain?: string;
        credentials: (
            authenticate: (
                credentials: {
                    username: string;
                    password: string;
                },
                mechanism: string,
            ) => Promise<unknown>,
            mechanisms: string[],
        ) => Promise<void>;
        resource?: string;
        timeout?: number;
    }

    export function client(options: XmppClientOptions): XmppClientInstance;
    export function xml(
        name: string,
        attrs?: Record<string, string | undefined>,
        ...children: (XmppElement | undefined)[]
    ): XmppElement;
}

declare module "@xmpp/xml/lib/parse.js" {
    import type { XmppElement } from "@xmpp/client";
    function parse(xml: string): XmppElement;
    export default parse;
}
