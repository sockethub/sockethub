const IRC_LINE_BREAK = /[\r\n]/;

/**
 * IRC commands are CRLF-terminated lines, so a client-supplied value with a
 * CR or LF would start a second command. Returns the error to report when
 * any string value contains one.
 */
export function ircLineBreakError(values: Array<unknown>): string | undefined {
    if (
        values.some(
            (value) => typeof value === "string" && IRC_LINE_BREAK.test(value),
        )
    ) {
        return "IRC values must not contain CR or LF characters";
    }
}
