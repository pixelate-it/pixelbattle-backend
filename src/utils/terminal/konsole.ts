// lol konsole is a reference to kde? xD

/**
 * Whether anyone is actually watching.
 *
 * Progress that rewrites a line means nothing in a log file, and its escape
 * codes are worse than meaningless there - they land in the file and every
 * reader after that sees `\033[2K\033[0G` in front of the message they wanted.
 */
export const interactive = Boolean(process.stdout.isTTY);

/**
 * Writes to stdout, in order.
 *
 * `process.stdout.write` rather than `Bun.write`: the latter is asynchronous
 * and returns a promise, so a caller that does not await it - and the boot
 * loop did not - gets its lines interleaved with each other and with anything
 * the plugins log while registering.
 */
export const write = (data: string) => process.stdout.write(data);

const CLEAR_LINE = "\u001b[2K";
const CURSOR_HOME = "\u001b[0G";

/** Replaces the current line with `text`. A no-op when not on a terminal. */
export const progress = (text: string) => {
    if (interactive) write(`${CLEAR_LINE}${CURSOR_HOME}${text}`);
};

/** Clears whatever `progress` left behind, so real output starts clean. */
export const endProgress = () => {
    if (interactive) write(`${CLEAR_LINE}${CURSOR_HOME}`);
};
