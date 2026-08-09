import Long from "long";
import type { PixelData } from "@proto";
import { pixelPlacedAt, type RecordingEvent } from "./reader";
import type { PixelMeta } from "./types";

/** Color a pixel reverts to when nothing was ever painted there. */
export const BLANK_COLOR = 0xffffff;

/** One pixel, as it would look had the offender never painted. */
export interface RestoredPixel {
    id: number;
    color: number;
    author: bigint | null;
    tag: bigint | null;
    /**
     * The restored art's own placement time, exactly as the recording has it.
     *
     * Real rather than a bound, which is the quiet dividend of replaying: the
     * old plan reconstructed "the state at the cutoff" and could only ever say
     * "no later than", where this one watches the placement happen and keeps
     * the time it happened at.
     */
    placedAt: number | null;
}

export interface RollbackPlan {
    restore: RestoredPixel[];
}

/** What the rollback compares its replay against. `CanvasService` satisfies it. */
export interface LiveCanvas {
    width: number;
    height: number;
    getColor(id: number): number;
    getPixel(id: number): PixelMeta | undefined;
}

const toBig = (value: Long | number | null | undefined): bigint | null => {
    if (value == null) return null;
    if (typeof value === "number") return value === 0 ? null : BigInt(value);

    const big = value.toBigInt();

    return big === 0n ? null : big;
};

/**
 * The canvas as it is being rebuilt, in flat arrays.
 *
 * Flat rather than a `Map` of `PixelMeta` for the same reason the stats job
 * uses them: this holds one entry per addressable pixel for the length of a
 * replay, and objects would cost ~190 B each against 28 B here. See
 * BENCHMARKS.md §6.
 */
interface Frame {
    width: number;
    height: number;
    originX: number;
    originY: number;
    colors: Uint32Array;
    authors: BigUint64Array;
    tags: BigUint64Array;
    /** Epoch ms, or 0 for "never painted". */
    times: Float64Array;
}

function blankFrame(
    width: number,
    height: number,
    originX: number,
    originY: number,
): Frame {
    const area = width * height;

    return {
        width,
        height,
        originX,
        originY,
        colors: new Uint32Array(area).fill(BLANK_COLOR),
        authors: new BigUint64Array(area),
        tags: new BigUint64Array(area),
        times: new Float64Array(area),
    };
}

/**
 * Moves a frame into a new size, keeping every pixel where the artwork is.
 *
 * A resize keyframe restates the whole canvas, but restating it here would
 * import the offender's pixels straight back - the keyframe is a snapshot, not
 * a diff, and there is nothing in it to subtract. So the geometry comes from
 * the keyframe and the *contents* stay ours: `canonical = local - origin`, so
 * the shift each pixel takes is exactly the change in origin, which the
 * keyframe carries.
 */
function reframe(
    from: Frame,
    width: number,
    height: number,
    originX: number,
    originY: number,
): Frame {
    const to = blankFrame(width, height, originX, originY);

    const dx = originX - from.originX;
    const dy = originY - from.originY;

    for (let y = 0; y < from.height; y++) {
        const movedY = y + dy;
        if (movedY < 0 || movedY >= height) continue;

        for (let x = 0; x < from.width; x++) {
            const movedX = x + dx;
            if (movedX < 0 || movedX >= width) continue;

            const at = y * from.width + x;
            if (!from.times[at] && from.colors[at] === BLANK_COLOR) continue;

            const moved = movedY * width + movedX;

            to.colors[moved] = from.colors[at]!;
            to.authors[moved] = from.authors[at]!;
            to.tags[moved] = from.tags[at]!;
            to.times[moved] = from.times[at]!;
        }
    }

    return to;
}

/**
 * Rebuilds the canvas as it would be had one author never painted, and reports
 * where that differs from the canvas as it actually is.
 *
 * **Nothing is reconstructed pixel by pixel.** The plan this replaced asked,
 * for each pixel the offender currently owns, what had been underneath it at
 * the cutoff - and that answer is wrong whenever somebody else painted the
 * same spot in between. A bot paints over red, a player paints blue on top,
 * the bot paints again: the state at the cutoff is red, but had the bot never
 * existed the player's blue would still be there, and restoring red quietly
 * deletes a legitimate placement.
 *
 * So the recording is replayed in full with the offender's placements simply
 * left out. Everyone else's work lands exactly as it did, in the order it did,
 * and what comes out is the canvas that would have existed - no arithmetic, no
 * guessing what was underneath, and correct through any number of resizes,
 * because the replay is following the same events the canvas itself followed.
 *
 * The cost is a full pass over the recording (~2.4 s at a million deltas, see
 * BENCHMARKS.md §1) and a canvas-sized set of flat arrays. Both are affordable
 * for something a moderator does once in a while, and neither grows with how
 * much damage there is to undo.
 *
 * The recording has to be flushed first: anything placed since the last delta
 * is on the live canvas but not in the file, and would read as a difference to
 * undo.
 */
export async function planRollback(
    events: AsyncIterable<RecordingEvent>,
    offender: bigint,
    since: number,
    live: LiveCanvas,
): Promise<RollbackPlan> {
    let frame: Frame | null = null;

    const apply = (pixel: PixelData, at: number | null) => {
        if (!frame || pixel.id == null) return;
        if (pixel.id < 0 || pixel.id >= frame.colors.length) return;

        /* The offender's own work, inside the window - left out, which is the
         * whole mechanism. A pixel with no time at all predates any window a
         * rollback can cover, since the window is bounded in hours, so it
         * stays. */
        if (toBig(pixel.author) === offender && at !== null && at >= since)
            return;

        frame.colors[pixel.id] = pixel.color ?? BLANK_COLOR;
        frame.authors[pixel.id] = toBig(pixel.author) ?? 0n;
        frame.tags[pixel.id] = toBig(pixel.tag) ?? 0n;
        frame.times[pixel.id] = at ?? 0;
    };

    for await (const event of events) {
        if (event.type === "resize") {
            frame = frame
                ? reframe(
                      frame,
                      event.width,
                      event.height,
                      event.originX,
                      event.originY,
                  )
                : blankFrame(
                      event.width,
                      event.height,
                      event.originX,
                      event.originY,
                  );

            /* Applied over the reframed contents rather than instead of them.
             * For everyone but the offender this is a no-op - the keyframe
             * says what our own replay already says - which is exactly what
             * makes it a free correction wherever the two disagree. */
            for (const pixel of event.pixels)
                apply(pixel, pixelPlacedAt(event.at, pixel));

            continue;
        }

        if (event.type === "keyframe") {
            for (const pixel of event.pixels)
                apply(pixel, pixelPlacedAt(event.at, pixel));

            continue;
        }

        if (event.type !== "delta") continue;

        for (const pixel of event.changes)
            apply(pixel, pixelPlacedAt(event.at, pixel));
    }

    if (!frame) return { restore: [] };

    /* A recording always ends at the size the canvas is - every resize writes
     * a keyframe - so a mismatch means a truncated file or one belonging to
     * another season, and diffing two different canvases would "restore" every
     * pixel on it to nonsense. */
    if (frame.width !== live.width || frame.height !== live.height)
        return { restore: [] };

    const restore: RestoredPixel[] = [];

    for (let id = 0; id < frame.colors.length; id++) {
        const meta = live.getPixel(id);

        const wantAuthor = frame.authors[id] || null;
        const wantTag = frame.tags[id] || null;
        const wantColor = frame.colors[id]!;

        if (
            live.getColor(id) === wantColor &&
            (meta?.author ?? null) === wantAuthor &&
            (meta?.tag ?? null) === wantTag
        )
            continue;

        restore.push({
            id,
            color: wantColor,
            author: wantAuthor,
            tag: wantTag,
            placedAt: frame.times[id] || null,
        });
    }

    return { restore };
}
