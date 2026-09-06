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
        const run = this.tail.then(task, task);

        this.tail = run.catch(() => {});

        return run;
    }
}
