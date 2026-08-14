/** What a run that could not keep up looked like. */
export interface LagReport {
    /** How long the run that overran actually took. */
    ranMs: number;
    /** What it was supposed to fit into. */
    intervalMs: number;
    /** Cycles dropped since the last report because a run was still going. */
    skipped: number;
}

/**
 * Notices when a timed job stops fitting into its interval.
 *
 * Both timed jobs on this server skip a cycle rather than overlap - a sweep or
 * a tick that is still running when the next one is due simply does not happen
 * - and that is the right behaviour and completely silent. Silent is the
 * problem: a skipped sweep means every mode ticked slower than it declared, so
 * an infection spreads slower, a countdown runs long, and the season quietly
 * plays differently with nothing in the log to say so.
 *
 * Throttled, because the condition this catches is exactly the one that
 * repeats: a server that cannot keep up cannot keep up every cycle, and a
 * warning per cycle is a log that costs more than the problem.
 */
export class LagMonitor {
    private skipped = 0;
    /* Negative infinity rather than zero, so the first report is due whatever
     * clock the caller is on - with zero, the throttle silently swallowed
     * everything that happened in the first `reportEveryMs` of the epoch. */
    private reportedAt = -Infinity;

    constructor(
        private readonly intervalMs: number,
        private readonly reportEveryMs = 30_000,
    ) {}

    /** A cycle was dropped because the previous one had not finished. */
    public skip() {
        this.skipped++;
    }

    /**
     * Closes off a run, and answers with a report only if it is worth logging.
     *
     * "Worth logging" is an overrun *or* a cycle dropped: a run can finish
     * inside its interval and still have cost a cycle, if the one before it
     * was the slow one.
     */
    public done(startedAt: number, endedAt: number): LagReport | null {
        const ranMs = endedAt - startedAt;

        if (ranMs <= this.intervalMs && !this.skipped) return null;
        if (endedAt - this.reportedAt < this.reportEveryMs) return null;

        this.reportedAt = endedAt;

        const report = {
            ranMs,
            intervalMs: this.intervalMs,
            skipped: this.skipped,
        };

        /* Cleared with the report rather than on every run, so the count is
         * "since you were last told" instead of "since the last cycle". */
        this.skipped = 0;

        return report;
    }
}
