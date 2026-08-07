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
    /**
     * True when the canvas was expanded after the cutoff.
     *
     * Pixel ids are `y * width + x`, so an expansion re-addresses every pixel.
     * The live canvas' ids are post-expansion while the state at the cutoff is
     * in the old addressing, and nothing in the recording says which anchor was
     * used - so the two cannot be lined up. The caller refuses rather than
     * restoring art to scattered coordinates.
     */
    expandedAfterCutoff: boolean;
}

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
): Promise<RollbackPlan> {
    const state = new Map<number, RestoredPixel>();
    let expandedAfterCutoff = false;
    let sized = false;

    const record = (pixel: PixelData, at: number | null) => {
        if (pixel.id == null || !targets.has(pixel.id)) return;

        state.set(pixel.id, {
            id: pixel.id,
            color: pixel.color ?? BLANK_COLOR,
            author: toBig(pixel.author),
            tag: toBig(pixel.tag),
            // Always a bound - see RestoredPixel.placedAt.
            placedAt: at === null ? null : -Math.abs(at),
        });
    };

    for await (const event of events) {
        if (event.type === "resize") {
            if (event.at !== null && event.at > since) {
                /* Every recording opens with a sizing keyframe, so the first
                 * one is the addressing rather than a change to it. A window
                 * reaching back past the start of the season lands here - the
                 * hour a game begins, any window at all does - and reading that
                 * as an expansion refused the whole rollback, count and all.
                 *
                 * Nothing in the recording predates the cutoff, so every target
                 * falls through to blank below. That answer is the same in any
                 * addressing, which is what makes stopping here safe even if
                 * the canvas was expanded later on. */
                if (!sized) break;

                expandedAfterCutoff = true;
                break;
            }

            sized = true;

            /* A sized keyframe rebuilds the canvas from scratch and carries
             * everything that survived, so every earlier state is superseded -
             * and, crucially, re-addressed. Dropping what came before is what
             * makes tracking a fixed id set correct across an expansion. */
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

    for (const id of targets) {
        restore.push(
            state.get(id) ?? {
                id,
                color: BLANK_COLOR,
                author: null,
                tag: null,
                placedAt: null,
            },
        );
    }

    return { restore, expandedAfterCutoff };
}
