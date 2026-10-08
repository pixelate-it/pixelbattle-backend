import sharp from "sharp";

/** What `Heatmap.capture` hands back for `restore`. */
export interface HeatmapSnapshot {
    counts: Uint32Array;
    width: number;
    height: number;
    minX: number;
    minY: number;
    peak: number;
}

/**
 * Per-pixel placement counts - how contested each part of the canvas is.
 *
 * A `Uint32Array`, not a Map: one flat counter per pixel is 4 bytes, so even
 * at the MAX_CANVAS_AREA cap this is 6 MB, and a contested pixel in a long
 * season can be repainted far past what 16 bits would hold.
 *
 * A coordinate is stable across a resize; a *slot in a flat array* is not, so
 * the counts are re-laid-out rather than reset - losing the history of the
 * busiest area at the exact moment a season gets interesting would defeat the
 * point. That is the same trade the canvas makes with `colors`, and for the
 * same reason: this has to render as an image, and an image is a rectangle.
 *
 * Both directions, since a `relocates` mode cuts the canvas as part of how its
 * season is played. Counts for pixels that were cut away are dropped, which is
 * the truth: there is no such pixel any more.
 */
export class Heatmap {
    public counts: Uint32Array = new Uint32Array(0);
    public width = 0;
    public height = 0;

    /** The map's top-left corner, in the coordinates a pixel is named by. */
    public minX = 0;
    public minY = 0;

    /** Highest count seen, so rendering does not have to rescan to normalise. */
    public peak = 0;

    /**
     * Bumped on every recorded placement.
     *
     * Lets a cache tell "nothing has happened" from "the window elapsed": a
     * quiet canvas can serve the same render indefinitely, while a busy one
     * re-renders as soon as its window is up.
     */
    public version = 0;

    /**
     * The map as it stands, for `restore` to put back.
     *
     * No copy: `reset` and `resize` swap in a fresh array rather than clearing
     * this one, so after either the old array is no longer written to.
     */
    public capture(): HeatmapSnapshot {
        return {
            counts: this.counts,
            width: this.width,
            height: this.height,
            minX: this.minX,
            minY: this.minY,
            peak: this.peak,
        };
    }

    public restore(snapshot: HeatmapSnapshot) {
        this.counts = snapshot.counts;
        this.width = snapshot.width;
        this.height = snapshot.height;
        this.minX = snapshot.minX;
        this.minY = snapshot.minY;
        this.peak = snapshot.peak;
        this.version++;
    }

    public reset(width: number, height: number, minX = 0, minY = 0) {
        this.width = width;
        this.height = height;
        this.minX = minX;
        this.minY = minY;
        this.counts = new Uint32Array(width * height);
        this.peak = 0;
        this.version++;
    }

    /**
     * Moves the counts onto a canvas of a new size and position, keeping every
     * one that is still on it.
     *
     * Takes the window the canvas now has - corner and size both - rather than
     * how far it moved. A corner is a fact the caller can read off the canvas
     * at any time; a displacement is something it has to have been watching
     * for, and getting it from the wrong side of a resize is a whole class of
     * bug this cannot have.
     */
    public resize(width: number, height: number, minX = 0, minY = 0) {
        if (
            width === this.width &&
            height === this.height &&
            minX === this.minX &&
            minY === this.minY
        )
            return;

        const counts = new Uint32Array(width * height);

        for (let row = 0; row < this.height; row++) {
            const y = this.minY + row;
            const movedY = y - minY;
            if (movedY < 0 || movedY >= height) continue;

            for (let column = 0; column < this.width; column++) {
                const x = this.minX + column;
                const movedX = x - minX;
                /* Bounds-checked per axis, and it has to be per *axis*: an x
                 * past the new width still lands inside the array - one row
                 * down, in the first columns. Left unchecked that does not
                 * drop the count, it smears it along the left edge. */
                if (movedX < 0 || movedX >= width) continue;

                const from = row * this.width + column;
                if (!this.counts[from]) continue;

                counts[movedY * width + movedX] = this.counts[from]!;
            }
        }

        this.width = width;
        this.height = height;
        this.minX = minX;
        this.minY = minY;
        this.counts = counts;
        this.version++;
    }

    /**
     * The slot a coordinate's count lives in, or -1 off the map - checked per
     * axis, since a column past the right edge is still a valid offset one
     * row down. One test for `record`, `add` and `subtract` alike.
     */
    private cellOf(x: number, y: number): number {
        const column = x - this.minX;
        const row = y - this.minY;

        if (column < 0 || row < 0 || column >= this.width || row >= this.height)
            return -1;

        return row * this.width + column;
    }

    public record(x: number, y: number) {
        const cell = this.cellOf(x, y);
        if (cell < 0) return;

        const next = (this.counts[cell] ?? 0) + 1;

        this.counts[cell] = next;
        this.version++;

        if (next > this.peak) this.peak = next;
    }

    /**
     * Every non-zero cell, as the coordinate it names and its count - what
     * `add` and `subtract` take, so one map can be folded into another
     * whatever window each of them covers.
     */
    public *cells(): Generator<readonly [x: number, y: number, count: number]> {
        for (let row = 0; row < this.height; row++) {
            for (let column = 0; column < this.width; column++) {
                const count = this.counts[row * this.width + column]!;
                if (count) yield [this.minX + column, this.minY + row, count];
            }
        }
    }

    /**
     * Adds `count` windows to each cell `cells` names.
     *
     * For `LiveStats.seed()`, which replays into a map of its own and folds it
     * in at the end. Coordinates outside the current window are ignored, which
     * is what `record` does with them too.
     */
    public add(
        cells: Iterable<readonly [x: number, y: number, count: number]>,
    ) {
        for (const [x, y, count] of cells) {
            if (count <= 0) continue;

            const cell = this.cellOf(x, y);
            if (cell < 0) continue;

            const next = (this.counts[cell] ?? 0) + count;

            this.counts[cell] = next;
            if (next > this.peak) this.peak = next;
        }

        this.version++;
    }

    /**
     * Takes `count` windows off each cell `cells` names, never below zero.
     *
     * The one thing that ever lowers a count. Heat is otherwise cumulative on
     * purpose - a pixel that was fought over stays as hot as the fight - but a
     * rollback declares a stretch of placements void, and a map still lit
     * where the canvas has been cleared is the vandalism surviving its own
     * removal. What is subtracted is the number of flush windows the rewritten
     * recording no longer contains (`planRollback`'s `omittedWindows`), so what
     * is left is what a replay of that recording produces.
     *
     * A difference and not a replacement. This used to overwrite the whole map
     * with what a replay of the recording counted, and that replay only reaches
     * as far as the offset the rollback was planned at - so every window the
     * live map had counted since was thrown away with the rest.
     *
     * Coordinates outside the current window are ignored, which is what
     * `record` does with them too.
     *
     * Only for a rollback that rewrote the recording. One that appended its
     * repair left the reverted placements in the file, and the map has to keep
     * agreeing with what `LiveStats.seed()` will count from it at the next
     * boot.
     */
    public subtract(
        cells: Iterable<readonly [x: number, y: number, count: number]>,
    ) {
        for (const [x, y, count] of cells) {
            if (count <= 0) continue;

            const cell = this.cellOf(x, y);
            if (cell < 0) continue;

            this.counts[cell] = Math.max(0, (this.counts[cell] ?? 0) - count);
        }

        // Whatever held the peak may have just gone.
        this.peak = 0;
        for (const count of this.counts)
            if (count > this.peak) this.peak = count;

        this.version++;
    }

    public get total() {
        return this.counts.length;
    }

    /**
     * Renders the heat as an opaque RGB PNG - a *view* of the canvas, not a
     * layer over it.
     *
     * It started as a translucent overlay and that was a mistake: blending a
     * hue ramp over arbitrary artwork produced colors belonging to neither,
     * and a freshly placed pixel (the coldest heat, blue) was impossible to
     * tell from a genuinely blue pixel underneath. Replacing the canvas
     * outright means every color on screen means exactly one thing.
     *
     * Heat runs cold-to-hot through blue, green, yellow, red - a hue ramp
     * rather than a single-color fade, so neighbouring intensities stay
     * distinguishable. Never-painted pixels get a dark background, which both
     * reads as "nothing happened here" and keeps the cold end legible.
     *
     * The scale is logarithmic: placement counts are heavily skewed (a handful
     * of contested pixels see hundreds of repaints while most see one), and a
     * linear ramp would render all but the worst few as the same cold blue.
     */
    public async render(): Promise<Buffer> {
        const rgb = Buffer.alloc(this.counts.length * 3);

        // Dark, but not pure black - the coldest ramp stop still has to show.
        rgb.fill(0x14);

        /* Anchored so a pixel painted *once* is the coldest color and the
         * most-repainted one is the hottest - `log`, not `log1p`, precisely
         * because log(1) is 0. log1p put a single placement at 0.43 of the
         * ramp on a canvas whose peak was 4, painting almost everything the
         * same mid-green and hiding the handful of genuinely contested spots.
         *
         * That makes the scale relative to this season: "hot" means contested
         * compared to the rest of this canvas, not against an absolute count. */
        const scale = this.peak > 1 ? Math.log(this.peak) : 0;

        for (let id = 0; id < this.counts.length; id++) {
            const count = this.counts[id]!;
            if (!count) continue;

            const heat = scale ? Math.min(Math.log(count) / scale, 1) : 0;
            const [r, g, b] = ramp(heat);
            const index = id * 3;

            rgb[index] = r;
            rgb[index + 1] = g;
            rgb[index + 2] = b;
        }

        return sharp(rgb, {
            raw: { width: this.width, height: this.height, channels: 3 },
        })
            .png({ compressionLevel: 6, adaptiveFiltering: false })
            .toBuffer();
    }
}

/** Blue → cyan → green → yellow → red, for `heat` in [0, 1]. */
function ramp(heat: number): [number, number, number] {
    const stops: [number, [number, number, number]][] = [
        [0, [40, 60, 220]],
        [0.25, [0, 190, 220]],
        [0.5, [40, 200, 70]],
        [0.75, [240, 210, 40]],
        [1, [230, 40, 40]],
    ];

    for (let i = 1; i < stops.length; i++) {
        const [toStop, to] = stops[i]!;
        if (heat > toStop) continue;

        const [fromStop, from] = stops[i - 1]!;
        const span = toStop - fromStop || 1;
        const t = (heat - fromStop) / span;

        return [
            Math.round(from[0] + (to[0] - from[0]) * t),
            Math.round(from[1] + (to[1] - from[1]) * t),
            Math.round(from[2] + (to[2] - from[2]) * t),
        ];
    }

    return stops.at(-1)![1];
}
