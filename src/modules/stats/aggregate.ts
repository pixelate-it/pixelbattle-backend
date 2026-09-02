import type { PixelData } from "@proto";
import { pixelPlacedAt, type RecordingEvent } from "@modules/canvas";
import { isSystemAuthor } from "@modules/modes";
import {
    emptyBehavior,
    recordColor,
    recordInterval,
    recordReclaim,
    recordTrajectory,
    type BehaviorAccumulator,
} from "./behavior";
import { Heatmap } from "./heatmap";

export {
    colorEntropy,
    stdDev,
    trajectoryCorrelation,
    type BehaviorAccumulator,
} from "./behavior";

export interface AuthorTally {
    placed: number;
    /** Pixels still theirs at the end. Filled in by the final ownership pass. */
    survived: number;
    /** Epoch ms of their first and last placement of the season. */
    firstAt: number;
    lastAt: number;
    /** Tag carried by their most recent placement - see MongoUserSeasonStats. */
    lastTag: bigint | null;

    /** The bot-detection accumulators - see `./behavior`. */
    behavior: BehaviorAccumulator;
}

/** A freshly-seen author's tally, every accumulator at its neutral start. */
function emptyTally(): AuthorTally {
    return {
        placed: 0,
        survived: 0,
        firstAt: 0,
        lastAt: 0,
        lastTag: null,
        behavior: emptyBehavior(),
    };
}

export interface TagTally {
    placed: number;
    survived: number;
}

export interface SeasonAggregate {
    authors: Map<bigint, AuthorTally>;
    tags: Map<bigint, TagTally>;
    /** Total placements across everyone. */
    totalPlaced: number;
    /** Pixels owned by *someone* at the end. */
    totalSurvived: number;
    width: number;
    height: number;
    /** How contested each pixel was over the whole season. */
    heat: Heatmap;
}

/* Sentinel for "no owner" in the flat ownership arrays. A real author is a
 * snowflake, which is never 0. */
const NONE = 0n;

/**
 * Folds a recording into per-player and per-tag season totals.
 *
 * Deliberately not built on `CanvasService`: tracking ownership needs two flat
 * arrays, where the canvas would allocate 1.5M `PixelMeta` objects for state
 * this never reads back. At the size cap that is ~24 MB here against ~290 MB
 * there (see BENCHMARKS.md section 2).
 *
 * A pure function over the event stream, so tests feed it a hand-built array
 * with no filesystem and no database.
 */
export async function aggregateSeason(
    events: AsyncIterable<RecordingEvent>,
): Promise<SeasonAggregate> {
    const authors = new Map<bigint, AuthorTally>();
    const tags = new Map<bigint, TagTally>();
    const heat = new Heatmap();

    /* Final owner (and tag) per pixel id. Flat typed arrays rather than a Map:
     * 8 bytes per pixel instead of an object plus a Map entry. */
    let owner = new BigUint64Array(0);
    let ownerTag = new BigUint64Array(0);

    /* Who owned this pixel just before its current owner, and when the
     * current owner took it - together these are what let a later placement
     * be recognised as a *reclaim* rather than an ordinary paint. Same
     * flat-array reasoning as `owner`/`ownerTag`: one more Map here would be
     * an object and a Map entry per contested pixel instead of 16 bytes. */
    let previousOwner = new BigUint64Array(0);
    let takenAt = new Float64Array(0);

    let width = 0;
    let height = 0;
    let totalPlaced = 0;

    /* The arrays are still flat - the memory argument above has not changed -
     * so a coordinate has to become an index, and the canvas' own corner is
     * what turns one into the other. It arrives on the resize event, because a
     * size on its own does not say where the canvas is and a sparse keyframe's
     * pixels cannot imply it. */
    let minX = 0;
    let minY = 0;

    const index = (pixel: PixelData) => {
        if (pixel.x == null || pixel.y == null) return null;

        const x = pixel.x - minX;
        const y = pixel.y - minY;

        if (x < 0 || y < 0 || x >= width || y >= height) return null;

        return y * width + x;
    };

    /**
     * Records ownership only - placements are counted separately.
     *
     * Runs for every change regardless of authorship, same as before: the
     * ownership arrays have to reflect reality (including a moderator fill)
     * whether or not this pixel ends up in anyone's reclaim statistics.
     */
    const own = (id: number, pixel: PixelData, author: bigint, at: number | null) => {
        const oldOwner = owner[id]!;

        if (author !== oldOwner) {
            previousOwner[id] = oldOwner;
            /* NaN, not left alone - `at === null` here means this specific
             * ownership change has no known time, and leaving takenAt[id] at
             * whatever it held before would silently keep a timestamp from a
             * completely different, earlier change of ownership. A later
             * reclaim reads this value expecting it to belong to `oldOwner`;
             * NaN is what tells it that pairing does not exist. */
            takenAt[id] = at ?? NaN;
        }

        owner[id] = author;
        ownerTag[id] = pixel.tag == null ? NONE : toBig(pixel.tag);
    };

    for await (const event of events) {
        if (event.type === "resize") {
            /* Moved onto the new window, not rebuilt into it. A Resize chunk
             * carries no pixels, because every pixel already counted keeps its
             * coordinate - only the rectangle it is recorded in moves. */
            const nextOwner = new BigUint64Array(event.width * event.height);
            const nextTag = new BigUint64Array(event.width * event.height);
            const nextPreviousOwner = new BigUint64Array(
                event.width * event.height,
            );
            const nextTakenAt = new Float64Array(event.width * event.height);

            const shiftX = minX - event.minX;
            const shiftY = minY - event.minY;

            for (let row = 0; row < height; row++) {
                const movedRow = row + shiftY;
                if (movedRow < 0 || movedRow >= event.height) continue;

                for (let column = 0; column < width; column++) {
                    const movedColumn = column + shiftX;
                    /* Per axis: a column past the right edge is still a valid
                     * index one row down, so one bounds test would smear a cut
                     * along the left edge rather than dropping it. */
                    if (movedColumn < 0 || movedColumn >= event.width) continue;

                    const from = row * width + column;
                    if (!nextOwner.length || !owner[from]) continue;

                    const to = movedRow * event.width + movedColumn;
                    nextOwner[to] = owner[from]!;
                    nextTag[to] = ownerTag[from]!;
                    // Carried alongside owner/ownerTag for the same reason -
                    // a reclaim across a resize is still a reclaim.
                    nextPreviousOwner[to] = previousOwner[from]!;
                    nextTakenAt[to] = takenAt[from]!;
                }
            }

            width = event.width;
            height = event.height;
            minX = event.minX;
            minY = event.minY;
            owner = nextOwner;
            ownerTag = nextTag;
            previousOwner = nextPreviousOwner;
            takenAt = nextTakenAt;

            /* Same move, same reason - and already written this way, since a
             * heat map is a rectangle that has to be drawn. */
            heat.resize(width, height, minX, minY);

            continue;
        }

        if (event.type !== "delta") continue;

        for (const pixel of event.changes) {
            const id = index(pixel);
            if (id == null) continue;

            const author = pixel.author == null ? NONE : toBig(pixel.author);
            /* Per pixel, not per chunk: the delta's own timestamp is the
             * flush, so without the offset every placement in a 15s window
             * would share one instant and firstAt/lastAt would quantise to
             * it. Also what a reclaim's latency is measured against, so it
             * is read once here rather than once per signal below. */
            const at = pixelPlacedAt(event.at, pixel);

            /* Peeked before own() overwrites them - a reclaim is judged
             * against what this pixel's ownership was a moment ago. */
            const oldOwner = owner[id]!;
            const oldPreviousOwner = previousOwner[id]!;
            const oldTakenAt = takenAt[id]!;

            own(id, pixel, author, at);

            /* Counted for every change, authored or not: a moderator fill is
             * still activity on that pixel, and the heatmap is about where the
             * canvas is contested rather than who won it. */
            heat.record(pixel.x!, pixel.y!);

            /* An unauthored change is a moderator fill or a legacy record -
             * it still owns the pixel, but belongs to nobody's total. */
            if (author === NONE) continue;
            /* A mode's pixels are not a player's. Left out of every tally: a
             * season's Infection out-places every human on the canvas, and it
             * is the weather, not a contender. */
            if (isSystemAuthor(author)) continue;

            const tag = pixel.tag == null ? null : toBig(pixel.tag);

            totalPlaced++;

            let tally = authors.get(author);
            if (!tally) {
                tally = emptyTally();
                authors.set(author, tally);
            }

            tally.placed++;
            tally.lastTag = tag;

            if (at !== null) {
                if (!tally.firstAt) tally.firstAt = at;
                tally.lastAt = at;
            }

            // Behaviour signals (plans/unsteady-hand-plan.md Phase 1-3) - the
            // math lives in ./behavior, shared with live.ts's incremental
            // mirror. Only the reclaim detection stays here: it needs the
            // per-pixel ownership state above, which the two replays keep in
            // different shapes (flat rectangle arrays here, a packed-key Map
            // in live.ts) and so cannot share.
            recordColor(tally.behavior, pixel.color);
            recordInterval(tally.behavior, at);

            /* This author owned the pixel, a DIFFERENT real author took it,
             * and now this author has it back. A moderator fill sitting in
             * the middle does not count - every player it painted over would
             * "reclaim" the instant they repainted, which is everyone doing
             * the same ordinary thing at once, not a tell about any one of
             * them. */
            if (
                at !== null &&
                author !== oldOwner &&
                author === oldPreviousOwner &&
                oldOwner !== NONE &&
                !isSystemAuthor(oldOwner)
            ) {
                // oldTakenAt belongs to oldOwner's own acquisition - NaN
                // means own() never learned when that happened. Still a
                // reclaim (recordReclaim counts it regardless), just one
                // whose latency nothing here can compute.
                recordReclaim(
                    tally.behavior,
                    Number.isNaN(oldTakenAt) ? null : at - oldTakenAt,
                );
            }

            recordTrajectory(tally.behavior, pixel.x!, pixel.y!);

            if (tag !== null) {
                const current = tags.get(tag);

                if (current) current.placed++;
                else tags.set(tag, { placed: 1, survived: 0 });
            }
        }
    }

    // Survival is whatever the final ownership arrays say.
    let totalSurvived = 0;

    for (let id = 0; id < owner.length; id++) {
        const author = owner[id]!;
        if (author === NONE) continue;
        if (isSystemAuthor(author)) continue;

        totalSurvived++;

        const tally = authors.get(author);

        /* A pixel can be owned by someone with no placements in this season -
         * they painted it before a keyframe that carried it forward. Give them
         * a row anyway, or their surviving art belongs to nobody. */
        if (tally) tally.survived++;
        else {
            const fresh = emptyTally();
            fresh.survived = 1;
            authors.set(author, fresh);
        }

        const tag = ownerTag[id]!;
        if (tag === NONE) continue;

        const tagTally = tags.get(tag);

        if (tagTally) tagTally.survived++;
        else tags.set(tag, { placed: 0, survived: 1 });
    }

    return { authors, tags, totalPlaced, totalSurvived, width, height, heat };
}

const toBig = (value: { toBigInt(): bigint } | number | bigint): bigint => {
    if (typeof value === "bigint") return value;
    if (typeof value === "number") return BigInt(value);
    return value.toBigInt();
};
