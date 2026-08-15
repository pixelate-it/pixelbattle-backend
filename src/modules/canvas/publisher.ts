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
        private readonly intervalMs: number,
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

    /** How many pixels are waiting. For metrics. */
    public get size() {
        return this.pending.size;
    }
}
