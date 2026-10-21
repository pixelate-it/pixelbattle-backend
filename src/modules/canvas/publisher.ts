import { chunk, throttle, type ThrottledFunction } from "es-toolkit";
import { Envelope } from "@proto";
import { LagMonitor, metrics } from "@utils";
import { broadcast } from "@core/websocket";
import { unpackX, unpackY } from "./coordinates";
import { BROADCAST_CHUNK } from "./types";
import type { CanvasService } from "./service";
import type { FastifyBaseLogger } from "fastify";

/**
 * Collects placed pixels and sends them to everybody as one `Batch` per tick.
 *
 * One envelope per pixel costs one `send()` per connected client per placement,
 * which is ~11.5 µs each and is what actually runs out first: at 1000 viewers
 * the server delivers 87 of 200 placements a second and, since the send loop
 * has no `await` in it, stops returning to the event loop entirely while it
 * fails to (see BENCHMARKS.md §8). One `Batch` per tick carries the same
 * season at a third of a core.
 *
 * `throttle` rather than an interval, and with its default leading edge: on a
 * quiet canvas the first placement goes out immediately, and coalescing starts
 * on its own exactly when placements arrive faster than the window. That is
 * what makes a threshold ("batch only past N players") unnecessary - the
 * adaptation is continuous and by the rate that actually costs, rather than a
 * step at a client count. It also means nothing runs while nothing happens,
 * which between seasons is the whole time.
 */
export class PlacementPublisher {
    /** Pixel ids awaiting their frame. Ids, not colours - see `flush`. */
    private pending = new Set<number>();
    private readonly throttled: ThrottledFunction<() => void>;

    /* A flush that outruns its own window means the fanout now costs more than
     * the tick it was sized for. Silent otherwise - see LagMonitor. */
    private readonly lag: LagMonitor;

    public logger?: FastifyBaseLogger;

    constructor(
        private readonly canvas: CanvasService,
        intervalMs: number,
    ) {
        this.lag = new LagMonitor(intervalMs);
        this.throttled = throttle(() => this.flush(), intervalMs);
    }

    /** Queues a pixel the whole canvas should hear about. */
    public add(id: number) {
        this.pending.add(id);
        this.throttled();
    }

    /**
     * Sends what has accumulated, and empties the queue.
     *
     * The colour is read from the canvas here rather than remembered at `add`
     * time, which is why `pending` is a set of ids: two placements onto one
     * pixel inside a tick then collapse to the colour that is actually on the
     * canvas, instead of whichever of them was recorded first.
     */
    public flush() {
        if (!this.pending.size) return;

        const startedAt = Date.now();
        const ids = [...this.pending];
        this.pending.clear();

        try {
            for (const frame of chunk(ids, BROADCAST_CHUNK)) {
                broadcast(
                    Envelope.encode({
                        id: 0,
                        timestamp: Date.now(),
                        server: {
                            batch: {
                                pixels: frame.map((key) => {
                                    const x = unpackX(key);
                                    const y = unpackY(key);

                                    return {
                                        x,
                                        y,
                                        color: this.canvas.getColor(x, y),
                                    };
                                }),
                            },
                        },
                    }).finish(),
                );
            }
        } catch (err) {
            /* Whatever this tick did not manage to send must not be lost with
             * the queue it was already cleared out of - throttle() runs this
             * on its own timer with nobody to catch a rethrow, so a bug in
             * `Envelope.encode` or a transport failure partway through the
             * loop would otherwise drop the rest of the batch for good, with
             * no retry and nothing distinguishing it from a quiet tick. Put
             * the whole snapshot back rather than tracking which chunks
             * already went out - flush() has no `await` in it, so nothing
             * else can have queued a pixel in between, and resending an
             * already-delivered chunk next tick is exactly as harmless as
             * the author already seeing their own placement twice. */
            for (const id of ids) this.pending.add(id);

            /* And ask for another tick. Putting the ids back is only half a
             * retry: nothing runs `flush()` except this throttle, and the only
             * thing that arms the throttle is `add()` - so a batch that failed
             * on the last placement before a lull sat in `pending` until somebody
             * somewhere painted again. Re-arming here makes the retry the
             * queue's own business rather than the next player's.
             *
             * From a microtask, not from here: es-toolkit's throttle clears its
             * pending call *after* this function returns, so re-arming from
             * inside it did nothing on the leading edge - the common case on a
             * quiet canvas, and exactly the one with no next placement coming. */
            queueMicrotask(() => this.throttled());

            this.logger?.warn({ err }, "canvas.broadcast_flush_failed");
            return;
        }

        const endedAt = Date.now();
        metrics.canvas.flushSeconds.observe((endedAt - startedAt) / 1000);

        const behind = this.lag.done(startedAt, endedAt);
        if (behind) this.logger?.warn(behind, "canvas.fanout_behind");
    }

    /**
     * Throws the queue away without sending it.
     *
     * For when the queue stops describing anything worth sending: a new season
     * blanks the canvas, so what is pending belongs to artwork that no longer
     * exists. A *resize* used to need this too, back when a queued id would
     * name a different pixel on the far side of one - it does not any more,
     * which is the point of naming a pixel by a coordinate.
     */
    public clear() {
        this.throttled.cancel();
        this.pending.clear();
    }

    /**
     * Drops any pending id the canvas no longer covers.
     *
     * A grow never needs this - a coordinate survives a `resize()`, which is
     * the point of naming a pixel by one - but `contract()` can cut a pixel
     * that is still queued for this tick's own broadcast, and `flush()` reads
     * its colour from the canvas with no bounds check of its own (`getColor`
     * trusts every caller to have checked `contains()` first). Left alone,
     * that reads a stale offset into the just-shrunk buffer - the wrong
     * pixel's colour, or worse - instead of dropping the pixel the way
     * `reframe()` already drops it from `pixels`/`changes`. Call this right
     * after a contract, while still holding `exclusive()`, so nothing can add
     * a pixel against the old window in between.
     */
    public prune() {
        for (const id of this.pending) {
            if (!this.canvas.contains(unpackX(id), unpackY(id))) {
                this.pending.delete(id);
            }
        }
    }

    /** How many pixels are waiting. For metrics. */
    public get size() {
        return this.pending.size;
    }
}
