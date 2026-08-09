import Long from "long";
import type { PixelData } from "@proto";
import { pixelPlacedAt, type RecordingEvent } from "./reader";
import { placementTime, type PixelMeta } from "./types";

/** Color a pixel reverts to when the recording never saw it painted. */
export const BLANK_COLOR = 0xffffff;

/** One pixel restored to the state it held at the cutoff. */
export interface RestoredPixel {
    id: number;
    color: number;
    author: bigint | null;
    tag: bigint | null;
    /**
     * The restored art's own placement time, always as a *bound* (negative,
     * see `PixelMeta.placedAt`).
     *
     * Never exact, for two reasons. The honest one: the recording proves the
     * art existed by that moment, not that it was painted then. The practical
     * one: `offsetFrom` drops bounds, so the delta this rollback writes carries
     * no `PixelData.offset` - and an exact hours-old time would otherwise make
     * molten render the revert at the original paint time, retroactively
     * un-drawing art in the middle of the replay.
     */
    placedAt: number | null;
}

export interface RollbackPlan {
    restore: RestoredPixel[];
}

/**
 * Packs a canonical coordinate into one number, for keying.
 *
 * Canonical coordinates are signed - anything painted into space a resize
 * added on the left or top sits before the origin - and both axes are bounded
 * by the 4096-per-side canvas limit, so a biased pair fits comfortably in a
 * safe integer. A string key would be correct too and is what this started as;
 * it is called once per recorded pixel, which on a season's recording is
 * millions of allocations for a value that is thrown away immediately.
 */
const CANON_SPAN = 1 << 16;
const CANON_BIAS = 1 << 15;

const canonKey = (x: number, y: number) =>
    (x + CANON_BIAS) * CANON_SPAN + (y + CANON_BIAS);

const toBig = (value: Long | number | null | undefined): bigint | null => {
    if (value == null) return null;
    if (typeof value === "number") return value === 0 ? null : BigInt(value);

    const big = value.toBigInt();

    return big === 0n ? null : big;
};

/**
 * Pixels the live canvas says are currently `user`'s and were placed inside
 * the window.
 *
 * Read from the canvas rather than the recording because the canvas is
 * authoritative for the last few seconds - the recording only knows what has
 * been flushed. Pixels whose time is unknown or only bounded are skipped: both
 * cases mean the pixel predates an expansion, which is older than any window a
 * rollback can cover anyway.
 */
export function rollbackTargets(
    pixels: ReadonlyMap<number, PixelMeta>,
    user: bigint,
    since: number,
): Set<number> {
    const ids = new Set<number>();

    for (const [id, meta] of pixels) {
        if (meta.author !== user) continue;

        const time = placementTime(meta.placedAt);
        if (!time || !time.exact || time.at < since) continue;

        ids.add(id);
    }

    return ids;
}

/**
 * Works out what each targeted pixel looked like at `since`.
 *
 * The recording says what a pixel *became*, never what it was, so there is no
 * way to undo a placement in isolation - the only route to a past state is to
 * replay up to it. This walks the recording once, keeping the last state seen
 * at or before the cutoff for the targeted ids only, which is what keeps the
 * memory proportional to the offender's pixel count rather than the canvas.
 *
 * Targets that never appear were unpainted at the cutoff and revert to blank.
 */
export async function planRollback(
    events: AsyncIterable<RecordingEvent>,
    targets: ReadonlySet<number>,
    since: number,
    /** The canvas the target ids are addressed against - the live one. */
    current: { width: number; originX: number; originY: number },
): Promise<RollbackPlan> {
    /**
     * Targets by canonical coordinate, and back to the id to restore them at.
     *
     * This is what lets a rollback cross a resize. A pixel id is `y * width +
     * x`, so it names a different place on either side of one, and a plan that
     * tracked ids could only ever describe a canvas that had not changed size
     * since - which is why this used to refuse outright. A canonical
     * coordinate is fixed to the artwork instead of to the buffer, so both
     * sides of a resize convert into the same key and the question stops being
     * about addressing at all.
     */
    const wanted = new Map<number, number>();

    for (const id of targets) {
        const x = (id % current.width) - current.originX;
        const y = Math.floor(id / current.width) - current.originY;

        wanted.set(canonKey(x, y), id);
    }

    const state = new Map<number, RestoredPixel>();
    let sized = false;

    /* The addressing in force at this point of the replay. Every sized
     * keyframe replaces it, and everything between two of them - deltas and
     * plain keyframes alike - is addressed against the earlier one. */
    let width = 0;
    let originX = 0;
    let originY = 0;

    const record = (pixel: PixelData, at: number | null) => {
        if (pixel.id == null || !width) return;

        const x = (pixel.id % width) - originX;
        const y = Math.floor(pixel.id / width) - originY;

        const key = canonKey(x, y);
        const id = wanted.get(key);
        if (id === undefined) return;

        state.set(key, {
            id,
            color: pixel.color ?? BLANK_COLOR,
            author: toBig(pixel.author),
            tag: toBig(pixel.tag),
            // Always a bound - see RestoredPixel.placedAt.
            placedAt: at === null ? null : -Math.abs(at),
        });
    };

    for await (const event of events) {
        if (event.type === "resize") {
            /* Past the cutoff: this and everything after it belong to the
             * future of the moment being restored. Stopping is all that is
             * needed - what was collected before is keyed canonically and does
             * not care that the canvas has since changed shape. */
            if (event.at !== null && event.at > since) break;

            sized = true;
            width = event.width;
            originX = event.originX;
            originY = event.originY;

            /* A sized keyframe rebuilds the canvas from scratch and carries
             * everything that survived, so every earlier state is superseded -
             * including pixels a shrink destroyed, which are simply absent from
             * it and fall through to blank. */
            state.clear();
            for (const pixel of event.pixels) record(pixel, event.at);

            continue;
        }

        if (event.type === "keyframe") {
            // Belongs to the future of the cutoff; so does everything after it.
            if (event.at !== null && event.at > since) break;

            for (const pixel of event.pixels) record(pixel, event.at);
            continue;
        }

        if (event.type !== "delta") continue;

        for (const pixel of event.changes) {
            /* Per pixel rather than per chunk: a delta's timestamp is its
             * flush, so the window it covers straddles the cutoff and only
             * part of it belongs to the moment being restored. A pixel whose
             * time is unknown is older than any rollback window by
             * construction - the window is bounded in hours - so take it. */
            const at = pixelPlacedAt(event.at, pixel);
            if (at !== null && at > since) continue;

            record(pixel, at);
        }
    }

    const restore: RestoredPixel[] = [];

    for (const [key, id] of wanted) {
        /* A target the replay never reached was unpainted at the cutoff -
         * either nothing had been placed there yet, or the canvas of that
         * moment did not extend that far. Both revert to blank, and `sized`
         * marks the case where the recording never established an addressing
         * at all, which is the same answer for a different reason. */
        restore.push(
            state.get(key) ?? {
                id,
                color: BLANK_COLOR,
                author: null,
                tag: null,
                placedAt: null,
            },
        );
    }

    void sized;

    return { restore };
}
