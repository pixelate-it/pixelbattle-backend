/**
 * Runs tasks one at a time, in the order they arrive, regardless of how long
 * an earlier one takes or how it settles.
 *
 * The same three-line promise chain used to be implemented independently
 * three times - `CanvasService.exclusive`, `RecordingService.exclusiveCompaction`
 * and `ReplaySession.render`'s own `tail` - so a bug fix or a behaviour
 * change (cancellation, a timeout, queue-depth metrics) had to be found and
 * applied in three places by hand, with nothing to say if one was missed.
 * This is the one copy all three now share.
 */
export class SerialQueue {
    private tail: Promise<unknown> = Promise.resolve();

    private outstanding = 0;

    /**
     * Tasks queued and not yet settled, this one included while it runs.
     *
     * Exposed because a queue with no depth limit is only as bounded as
     * whatever feeds it. The per-connection queue in `core/websocket/lifecycle`
     * is fed by a client whose send rate is capped and drained by a handler
     * whose speed is not - a slow `authorize()` round trip is enough for arrival
     * to outpace completion - so that caller checks this before enqueueing. The
     * canvas' own `exclusive()` has one feeder per timer and needs no such
     * check.
     */
    public get depth() {
        return this.outstanding;
    }

    /**
     * Queues `task` behind everything already queued.
     *
     * Chained with `task` as both the fulfillment and rejection handler, so a
     * throwing task still runs in its turn rather than being skipped - and
     * the queue's own tail is kept alive with `.catch(() => {})` regardless of
     * how `task` settles, so one failure can never wedge every task queued
     * after it.
     */
    public run<T>(task: () => Promise<T> | T): Promise<T> {
        this.outstanding++;

        const run = this.tail.then(task, task);

        /* Decremented on the queue's own continuation rather than on `run`, so
         * the count drops whether the task fulfilled or threw and without
         * attaching a second handler the caller could observe. */
        this.tail = run.then(
            () => {
                this.outstanding--;
            },
            () => {
                this.outstanding--;
            },
        );

        return run;
    }
}
