declare module "irc-socket-sasl" {
    export interface IrcSocketInstance {
        end?: () => void;
        raw: (message: string) => void;
        once: (
            event: string,
            handler: (...args: Array<unknown>) => void,
        ) => void;
        on: (event: string, handler: (...args: Array<unknown>) => void) => void;
        connect: () => Promise<unknown>;
    }
    const IrcSocket: new (...args: Array<unknown>) => IrcSocketInstance;
    export default IrcSocket;
}

declare module "@sockethub/irc2as" {
    export const DEFAULT_CHANTYPES: string;
    export function isChannelName(
        channelName: string,
        chantypes?: string,
    ): boolean;

    interface IrcToActivityStreamsOptions {
        server: string;
        contexts?: Array<string>;
        context?: string;
    }

    export interface IncomingCtcp {
        kind: "request" | "reply";
        command: string;
        args: string;
        from: string;
        target: string;
    }

    export class IrcToActivityStreams {
        constructor(options: IrcToActivityStreamsOptions);
        input(data: unknown): void;
        isChannelName(channelName: string): boolean;
        events: {
            on(event: string, handler: (...args: Array<unknown>) => void): void;
        };
    }
}
