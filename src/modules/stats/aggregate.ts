import type { PixelData } from "@proto";
import { pixelPlacedAt, type RecordingEvent } from "@modules/canvas/reader";
import { isSystemAuthor } from "@modules/modes/authors";
import { Heatmap } from "./heatmap";

export interface AuthorTally {
    placed: number;
    /** Pixels still theirs at the end. Filled in by the final ownership pass. */
    survived: number;
    /** Epoch ms of their first and last placement of the season. */
    firstAt: number;
    lastAt: number;
    /** Tag carried by their most recent placement - see MongoUserSeasonStats. */
    lastTag: bigint | null;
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

    /** Records ownership only - placements are counted separately. */
    const own = (pixel: PixelData) => {
        const id = index(pixel);
        if (id == null) return;

        owner[id] = pixel.author == null ? NONE : toBig(pixel.author);
        ownerTag[id] = pixel.tag == null ? NONE : toBig(pixel.tag);
    };

    for await (const event of events) {
        if (event.type === "resize") {
            /* Moved onto the new window, not rebuilt into it. A Resize chunk
             * carries no pixels, because every pixel already counted keeps its
             * coordinate - only the rectangle it is recorded in moves. */
            const nextOwner = new BigUint64Array(event.width * event.height);
            const nextTag = new BigUint64Array(event.width * event.height);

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
                }
            }

            width = event.width;
            height = event.height;
            minX = event.minX;
            minY = event.minY;
            owner = nextOwner;
            ownerTag = nextTag;

            /* Same move, same reason - and already written this way, since a
             * heat map is a rectangle that has to be drawn. */
            heat.resize(width, height, minX, minY);

            continue;
        }

        if (event.type === "keyframe") {
            for (const pixel of event.pixels) own(pixel);
            continue;
        }

        if (event.type !== "delta") continue;

        for (const pixel of event.changes) {
            if (index(pixel) == null) continue;

            own(pixel);

            /* Counted for every change, authored or not: a moderator fill is
             * still activity on that pixel, and the heatmap is about where the
             * canvas is contested rather than who won it. */
            heat.record(pixel.x!, pixel.y!);

            /* An unauthored change is a moderator fill or a legacy record -
             * it still owns the pixel, but belongs to nobody's total. */
            if (pixel.author == null) continue;

            const author = toBig(pixel.author);
            if (author === NONE) continue;
            /* A mode's pixels are not a player's. Left out of every tally: a
             * season's Infection out-places every human on the canvas, and it
             * is the weather, not a contender. */
            if (isSystemAuthor(author)) continue;

            const tag = pixel.tag == null ? null : toBig(pixel.tag);
            /* Per pixel, not per chunk: the delta's own timestamp is the
             * flush, so without the offset every placement in a 15s window
             * would share one instant and firstAt/lastAt would quantise to
             * it. */
            const at = pixelPlacedAt(event.at, pixel);

            totalPlaced++;

            const tally = authors.get(author);

            if (!tally) {
                authors.set(author, {
                    placed: 1,
                    survived: 0,
                    /* A delta whose timestamp is unknown leaves these at 0;
                     * the caller substitutes the season's own bounds. */
                    firstAt: at ?? 0,
                    lastAt: at ?? 0,
                    lastTag: tag,
                });
            } else {
                tally.placed++;
                tally.lastTag = tag;

                if (at !== null) {
                    if (!tally.firstAt) tally.firstAt = at;
                    tally.lastAt = at;
                }
            }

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
            authors.set(author, {
                placed: 0,
                survived: 1,
                firstAt: 0,
                lastAt: 0,
                lastTag: null,
            });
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
