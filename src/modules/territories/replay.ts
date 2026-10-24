import { pack, pixelPlacedAt, type RecordingEvent } from "@modules/canvas";
import type { PixelMeta } from "@modules/canvas";
import { fromLong } from "@utils";
import {
    TerritoryLedger,
    type PlayedFor,
    type TerritoryEligibility,
    type TerritoryRules,
    type TerritoryStanding,
    type TerritoryWindow,
} from "./ledger";

/**
 * Plays a recording into a `TerritoryLedger`, sampling at the same instants
 * the live season does.
 *
 * Samples fall on whole multiples of `sampleMs` - absolute ones, so a replay
 * and the live timer agree on *when* without having to agree on anything
 * else. Before each event, every sample instant earlier than it is taken.
 *
 * One known difference from the live side, and why it does not matter: a
 * delta is applied at its flush time, while live a placement lands when it is
 * made, up to a flush window earlier. A pixel placed inside that window is
 * still maturing either way - the window is seconds and maturity is minutes -
 * so the only thing that moves is *when a mature pixel painted over* stops
 * counting, by at most one flush window.
 */
export class TerritoryReplay {
    public readonly ledger: TerritoryLedger;

    /**
     * The tag each player last placed a pixel under, by `eligible`'s rule -
     * overwritten pixels included, which is what a canvas cannot say - and
     * when, so a caller can tell which of two sources is the later.
     */
    public readonly played = new Map<bigint, PlayedFor>();

    /** What the replay holds at each coordinate - `write` needs the old one. */
    private pixels = new Map<number, PixelMeta>();
    private window: TerritoryWindow | null = null;
    private nextSample: number | null = null;

    /**
     * @param active whether a tag may hold sectors at a given instant - see
     * `TerritoryLedger.sample`. Asked with the instant, so a tag disbanded
     * mid-season holds what it held up to its disband and nothing after.
     */
    constructor(
        rules: TerritoryRules,
        private readonly eligible: TerritoryEligibility,
        private readonly active: TerritoryStanding = () => true,
    ) {
        this.ledger = new TerritoryLedger(rules, eligible);
    }

    public apply(event: RecordingEvent) {
        if (event.type === "header") return;

        this.catchUp(event.at);

        if (event.type === "resize") {
            this.window = {
                minX: event.minX,
                minY: event.minY,
                width: event.width,
                height: event.height,
            };

            // A cut drops what it leaves outside, as `CanvasService.reframe` does.
            for (const [key, meta] of this.pixels) {
                if (this.inside(meta.x, meta.y)) continue;

                this.ledger.write(key, meta);
                this.pixels.delete(key);
            }

            return;
        }

        for (const pixel of event.changes) {
            if (pixel.x == null || pixel.y == null) continue;

            // Out of bounds for the window the file declared; recovery skips it too.
            if (!this.window || !this.inside(pixel.x, pixel.y)) continue;

            const key = pack(pixel.x, pixel.y);
            const next: PixelMeta = {
                x: pixel.x,
                y: pixel.y,
                author: fromLong(pixel.author),
                tag: fromLong(pixel.tag),
                placedAt: pixelPlacedAt(event.at, pixel),
            };

            this.ledger.write(key, this.pixels.get(key), next);
            this.pixels.set(key, next);

            const tag = this.eligible(next);
            if (tag === null || next.author === null) continue;

            /* By time rather than by arrival: a delta's pixels carry offsets
             * of their own, so within one chunk the last one written is not
             * necessarily the last one painted. */
            const at = next.placedAt ?? -Infinity;
            const known = this.played.get(next.author);
            if (!known || known.at <= at)
                this.played.set(next.author, { tag, at });
        }
    }

    /**
     * Takes every sample instant earlier than `until`. The season's end for
     * the aggregation; for a boot's replay, the first instant the live timer
     * will take itself.
     */
    public finish(until: number) {
        this.catchUp(until);
    }

    private catchUp(at: number | null) {
        if (at === null || !this.window) return;

        const period = this.ledger.rules.sampleMs;

        // The first instant is the first one at or after the season began.
        this.nextSample ??= Math.ceil(at / period) * period;

        while (this.nextSample < at) {
            const instant = this.nextSample;

            this.ledger.advance(instant);
            this.ledger.sample(this.window, (tag) => this.active(tag, instant));
            this.nextSample += period;
        }
    }

    private inside(x: number, y: number) {
        const w = this.window!;
        return (
            x >= w.minX &&
            y >= w.minY &&
            x < w.minX + w.width &&
            y < w.minY + w.height
        );
    }
}
