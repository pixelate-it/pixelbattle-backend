import Long from "long";
import type { PixelData } from "@proto";
import { pixelPlacedAt, type RecordingEvent } from "./reader";
import type { PixelMeta } from "./types";
import { pack, unpackX, unpackY } from "./coordinates";
import { RollbackTooLargeError } from "./errors";

/** Color a pixel reverts to when nothing was ever painted there. */
export const BLANK_COLOR = 0xffffff;

/** One pixel, as it would look had the offender never painted. */
export interface RestoredPixel {
    x: number;
    y: number;
    color: number;
    author: bigint | null;
    tag: bigint | null;
    /**
     * The restored art's own placement time, exactly as the recording has it.
     *
     * The dividend of replaying rather than reconstructing: this watches the
     * placement happen and keeps the moment it happened at, where asking "what
     * was the state at the cutoff" could only ever answer "no later than".
     * Null for a pixel the replay never saw painted.
     */
    placedAt: number | null;
    /**
     * What the live canvas actually held when this difference was found -
     * not the target above, but the reason this pixel is in the plan at all.
     *
     * The replay this plan comes from runs for as long as the recording is
     * long (~2.4 s/million deltas), during which real players keep placing
     * pixels the plan knows nothing about. A coordinate the recording ever
     * mentions can get a brand new, entirely legitimate placement in that
     * window, which reads as "the live canvas disagrees with the
     * counterfactual" exactly the same way the offender's damage does.
     * Carrying what was actually seen lets the write side tell the two apart
     * before it overwrites anything: if the canvas no longer looks like this,
     * someone touched the pixel since the plan was made, and clobbering it
     * would be the exact bug a rollback exists to fix, aimed at an innocent
     * placement instead.
     */
    observed: {
        color: number;
        author: bigint | null;
        tag: bigint | null;
    };
}

export interface RollbackPlan {
    restore: RestoredPixel[];
    /**
     * How many delta chunks mentioned each coordinate *because of* the
     * offender's reverted placements, keyed by `pack(x, y)` - the flush
     * windows a rewrite of the recording takes out.
     *
     * The heat map counts flush windows, not placements (see
     * `LiveStats.recordWindow`), and it only ever goes up - so a reverted
     * pixel stayed as hot as the vandalism that put it there, and the artwork
     * a moderator had just erased was still legible on `heatmap.png`. This is
     * what to take back off it.
     *
     * A difference, not the counts a replay would end with. Those were used
     * once, and they were only as good as the replay: it stops at the offset
     * the plan was measured at, so every window the live map had gone on to
     * count since - seconds of play, on a busy canvas - was overwritten with
     * nothing. Subtracting what the plan omitted leaves those alone.
     */
    omittedWindows: () => Iterable<readonly [number, number]>;
    /**
     * The coordinates the window reaches, keyed by `pack(x, y)` - where the
     * plan falls back past *every* placement of the offender's, not only the
     * ones inside the window (see `Cell`).
     *
     * `RecordingService.compact` needs it to take out exactly what the plan
     * left out. Filtering by the window alone kept the offender's earlier
     * work on these coordinates in the file while the canvas was restored to
     * what lies under it, unrecorded - so a restart, the history scrubber and
     * the season stats all brought the earlier artwork back.
     */
    reaches: ReadonlySet<number>;
}

/**
 * Whether a rollback leaves a placement out, as one predicate - what
 * `RecordingService.compact` filters by.
 *
 * The offender's work inside the window, and all of it - however old, or with
 * no time at all - on a coordinate the window reaches.
 *
 * `planRollback` cannot call it: `reaches` is only known once its replay is
 * over, so the plan gets the same answer in two steps - the window test in
 * `apply`, then `Cell.foreign` for every coordinate in `touched`. A change to
 * either step has to land here too; two rules that disagree is how the
 * canvas and the file came apart once already.
 */
export function omitsPlacement(
    offender: bigint,
    since: number,
    reaches: ReadonlySet<number>,
) {
    return (
        author: bigint | null,
        x: number,
        y: number,
        placedAt: number | null,
    ) =>
        author === offender &&
        ((placedAt !== null && placedAt >= since) || reaches.has(pack(x, y)));
}

/** What the rollback compares its replay against. `CanvasService` satisfies it. */
export interface LiveCanvas {
    contains(x: number, y: number): boolean;
    getColor(x: number, y: number): number;
    getPixel(x: number, y: number): PixelMeta | undefined;
}

/**
 * An author or tag id, where zero means nobody.
 *
 * Deliberately *not* `@utils`' `fromLong`, and this is the one place the
 * difference matters enough to say out loud: `fromLong` decodes a number and
 * hands back `0n` for zero, because deciding what a number means is the call
 * site's job. Here zero is what an unauthored pixel carries - a moderator fill,
 * a mode release - and the whole plan turns on "is this the offender's", so it
 * has to read as null rather than as author 0. `aggregate.ts` states the same
 * rule the other way round, with an explicit `NONE = 0n` sentinel it compares
 * against.
 */
const toBig = (value: Long | number | null | undefined): bigint | null => {
    if (value == null) return null;
    if (typeof value === "number") return value === 0 ? null : BigInt(value);

    const big = value.toBigInt();

    return big === 0n ? null : big;
};

/** One pixel as the replay last saw it. */
interface Recorded {
    color: number;
    author: bigint | null;
    tag: bigint | null;
    /** Epoch ms, or null when the recording carried no time for it. */
    at: number | null;
}

/**
 * One coordinate, as the two counterfactuals the plan needs see it.
 *
 * There are two because "the offender did not paint in the last N hours" and
 * "the offender never painted here" are different canvases, and a rollback
 * wants the first everywhere except on the coordinates it is actually
 * reverting, where it wants the second.
 *
 * Keeping only the first is what made the window read as if it did nothing. A
 * bot that repaints its own artwork has painted every one of its coordinates
 * both inside the window and before it, so omitting the recent placements left
 * the earlier ones standing - the same pixels, usually the same colours - and
 * the plan found nothing to put back. The count that came out was identical
 * for one hour and for three, and stayed identical until the window happened
 * to reach past the bot's very first pass, at which point the whole drawing
 * appeared at once. Neither number was wrong about what it measured; it just
 * was not the question the moderator asked.
 */
interface Cell {
    /** With the offender's in-window placements left out. */
    current: Recorded;
    /**
     * With every placement of the offender's left out, whenever it happened.
     * Null when nobody else has ever painted this coordinate, which reads as
     * blank - the same answer, arrived at by having no answer.
     */
    foreign: Recorded | null;
}

/**
 * The canvas as the recording says it was, keyed by coordinate.
 *
 * Flat typed arrays used to be worth it here - one entry per addressable pixel
 * for the length of a replay, at 28 B against ~190 B for an object. They are
 * gone because what they bought is gone with them: an array has to be indexed
 * by a local offset, and a local offset moves on every resize, which is what
 * `reframe` existed to undo. A map keyed by coordinate needs no such thing,
 * and it is sparse - only what the recording actually mentions - so on any
 * real season it holds far fewer entries than the canvas has pixels.
 */
type Frame = Map<number, Cell>;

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
 * BENCHMARKS.md §1) and a map holding whatever the file mentioned. Both are
 * affordable for something a moderator does once in a while, and neither grows
 * with how much damage there is to undo.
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
    maxPixels?: number,
): Promise<RollbackPlan> {
    let frame: Frame | null = null;

    /**
     * Coordinates the offender painted inside the window, and in how many
     * delta chunks each one turned up.
     *
     * Kept because the frame is sparse, and a pixel they painted onto blank
     * canvas is left out of it entirely - so walking the frame alone would
     * revert everything they painted *over* and nothing they painted *on*,
     * which on a fresh canvas is most of the damage. The old implementation
     * had no such gap only because it held an entry per addressable pixel,
     * blank ones included, and paid a canvas-sized allocation for it.
     *
     * The count is the flush windows their placements added to the heat map,
     * which is what `omittedWindows` reports.
     */
    const touched = new Map<number, number>();

    /**
     * The touched coordinates that are certain to need restoring, which is
     * what the size limit can honestly be measured against before the replay
     * has finished.
     *
     * `touched.size` is not that number. A coordinate the offender painted and
     * somebody else has since painted over needs nothing - the replay will
     * find it already showing what it should - so a plan could be refused as
     * too large on a count that most of its coordinates never contribute to.
     * A coordinate whose live pixel is *still* the offender's is different:
     * what it falls back to is never theirs (`Cell.foreign` leaves them out),
     * so it differs from what is there whatever the rest of the file says.
     */
    const definite = new Set<number>();

    /**
     * The offender's placements from before the window, in how many delta
     * chunks each coordinate turned up.
     *
     * Wherever the window reaches, the plan falls back past these as well, so
     * the rewrite takes them out of the file too - and the heat map has to
     * give their windows back with the rest. Elsewhere they stand and are
     * never reported.
     */
    const earlier = new Map<number, number>();

    const apply = (pixel: PixelData, at: number | null) => {
        if (!frame || pixel.x == null || pixel.y == null) return;

        const key = pack(pixel.x, pixel.y);
        const mine = toBig(pixel.author) === offender;

        /* The offender's own work, inside the window - left out, which is the
         * whole mechanism. A pixel with no time at all predates any window a
         * rollback can cover, since the window is bounded in hours, so it
         * stays.
         *
         * Counted, too, for the heat map: the coordinate is about to stop
         * showing what this placement put there, and a heat map still lit
         * where the canvas has been cleared is the artwork surviving its own
         * removal. */
        if (mine && at !== null && at >= since) {
            touched.set(key, (touched.get(key) ?? 0) + 1);

            /* Bails out of the replay itself rather than waiting for the
             * final walk to reject an oversized plan. Without this, an
             * offender whose own work alone already exceeds the cap still
             * paid for a full replay of the rest of the season only to be
             * refused at the end - the exact cost a moderator's own preview
             * slider (up to 6 calls/10s, most of them previews) would keep
             * paying on every drag.
             *
             * Measured against `definite`, not everything they touched: only
             * a coordinate still showing their pixel is certain to end up in
             * the plan, so this is a floor on the final count and can never
             * refuse a plan the walk below would have accepted. */
            if (
                maxPixels !== undefined &&
                !definite.has(key) &&
                live.getPixel(pixel.x, pixel.y)?.author === offender
            ) {
                definite.add(key);

                if (definite.size > maxPixels)
                    throw new RollbackTooLargeError(definite.size, maxPixels);
            }

            return;
        }

        if (mine) earlier.set(key, (earlier.get(key) ?? 0) + 1);

        const record: Recorded = {
            color: pixel.color ?? BLANK_COLOR,
            author: toBig(pixel.author),
            tag: toBig(pixel.tag),
            at,
        };

        const cell = frame.get(key);

        if (!cell) {
            frame.set(key, {
                current: record,
                foreign: mine ? null : record,
            });

            return;
        }

        cell.current = record;

        // The offender's own older work is not what a coordinate they are
        // being reverted on should fall back to - see `Cell`.
        if (!mine) cell.foreign = record;
    };

    for await (const event of events) {
        if (event.type === "resize") {
            frame ??= new Map();

            /* A cut is the only thing a resize can do to a replay: the pixels
             * outside the new window no longer exist, so restoring them would
             * paint onto a canvas that has no such place. Everything inside
             * keeps its coordinate and needs no attention at all.
             *
             * This used to be the awkward part of a rollback. A resize was a
             * keyframe restating the whole canvas, so it carried the
             * offender's work straight back in, and the replay had to filter
             * it out a second time on the way past - correct, but only by an
             * argument nobody should have to reconstruct. There is nothing to
             * filter now because there is nothing to restate. */
            const outside = (key: number) => {
                const x = unpackX(key);
                const y = unpackY(key);

                return (
                    x < event.minX ||
                    y < event.minY ||
                    x >= event.minX + event.width ||
                    y >= event.minY + event.height
                );
            };

            for (const key of frame.keys()) if (outside(key)) frame.delete(key);

            /* What the offender touched out there is gone with it - and so is
             * the heat it added, which `Heatmap.resize` dropped along with the
             * pixel. Left in, `omittedWindows` would take those windows off a
             * count that never held them, once the canvas grew back over the
             * spot and started counting again. */
            for (const key of touched.keys())
                if (outside(key)) touched.delete(key);
            for (const key of definite) if (outside(key)) definite.delete(key);
            for (const key of earlier.keys())
                if (outside(key)) earlier.delete(key);

            continue;
        }

        if (event.type !== "delta") continue;

        for (const pixel of event.changes)
            apply(pixel, pixelPlacedAt(event.at, pixel));
    }

    /* The offender's earlier windows on a coordinate the window reaches go
     * with the rest: the rewrite takes those placements out as well. */
    const omittedWindows = function* (): Iterable<readonly [number, number]> {
        for (const [key, windows] of touched)
            yield [key, windows + (earlier.get(key) ?? 0)] as const;
    };

    const reaches: ReadonlySet<number> = new Set(touched.keys());

    if (!frame) return { restore: [], omittedWindows, reaches };

    const restore: RestoredPixel[] = [];

    /** What a coordinate the replay never painted should end up as. */
    const BLANK: Recorded = {
        color: BLANK_COLOR,
        author: null,
        tag: null,
        at: null,
    };

    /* Walks what the recording mentioned rather than every addressable pixel:
     * the frame is sparse, and a pixel the file never mentions is one nobody
     * painted, which the live canvas agrees about by definition. The
     * offender's own coordinates are walked alongside it because the replay
     * deliberately holds nothing for them - blank is the answer there, and it
     * is an answer, not an absence. */
    for (const key of new Set([...frame.keys(), ...touched.keys()])) {
        const cell = frame.get(key);

        /* A coordinate being reverted falls back past the offender's own
         * earlier work; every other one keeps whatever the replay left there.
         * Absent either way means nobody painted here, which is blank. */
        const want =
            (touched.has(key) ? cell?.foreign : cell?.current) ?? BLANK;

        const x = unpackX(key);
        const y = unpackY(key);

        /* Outside the canvas as it stands - a season that was cut, or a file
         * belonging to somewhere else. Nothing to restore onto. */
        if (!live.contains(x, y)) continue;

        const meta = live.getPixel(x, y);
        const observedColor = live.getColor(x, y);
        const observedAuthor = meta?.author ?? null;
        const observedTag = meta?.tag ?? null;

        if (
            observedColor === want.color &&
            observedAuthor === want.author &&
            observedTag === want.tag
        )
            continue;

        restore.push({
            x,
            y,
            color: want.color,
            author: want.author,
            tag: want.tag,
            placedAt: want.at,
            observed: {
                color: observedColor,
                author: observedAuthor,
                tag: observedTag,
            },
        });
    }

    return { restore, omittedWindows, reaches };
}
