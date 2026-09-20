import { describe, expect, test } from "bun:test";
import sharp from "sharp";
import { Heatmap } from "./heatmap";

/** Reads one cell's RGB back out of a rendered heatmap. */
async function pixelAt(png: Buffer, cell: number) {
    const { data, info } = await sharp(png)
        .raw()
        .toBuffer({ resolveWithObject: true });

    const index = cell * info.channels;

    return {
        r: data[index]!,
        g: data[index + 1]!,
        b: data[index + 2]!,
    };
}

/** The background never-painted pixels get - see Heatmap.render. */
const BACKGROUND = 0x14;

describe("Heatmap", () => {
    /**
     * A cut leaves the surviving pixels exactly where they were and moves only
     * the rectangle they are drawn into - but an x past the new right edge
     * still lands inside the array, one row down in the first columns.
     * Unchecked that does not drop the count of a destroyed pixel, it smears
     * it along the left edge of the map.
     */
    test("drops the counts of pixels a cut destroyed", () => {
        const heat = new Heatmap();
        heat.reset(8, 8);

        // Middle survives a centred cut to the (2, 2)..(5, 5) window.
        heat.record(4, 4);

        /* Just past the right edge of what survives, and on a row that does -
         * the case the per-axis check exists for. The far corner is the
         * harmless one: it lands past the end of the array and is dropped
         * either way. */
        heat.record(6, 4);
        heat.record(7, 7);

        heat.resize(4, 4, 2, 2);

        expect(heat.width).toBe(4);
        expect(heat.counts[2 * 4 + 2]).toBe(1);
        // The only count left is the one whose pixel is still there.
        expect([...heat.counts].filter(Boolean)).toEqual([1]);
    });

    test("counts placements per pixel and tracks the peak", () => {
        const heat = new Heatmap();
        heat.reset(2, 2);

        heat.record(0, 0);
        heat.record(0, 0);
        heat.record(1, 1);

        expect(heat.counts[0]).toBe(2);
        expect(heat.counts[3]).toBe(1);
        expect(heat.peak).toBe(2);
    });

    test("ignores coordinates outside the canvas", () => {
        const heat = new Heatmap();
        heat.reset(2, 2);

        heat.record(9, 9);
        heat.record(-1, 0);
        heat.record(0, -1);

        expect(heat.peak).toBe(0);
    });

    /* The counts are drawn as a rectangle, so they are indexed by row and
     * column - but a placement names a coordinate, and once a season has grown
     * leftwards those are not the same number. Reading one as the other put
     * every count in the wrong cell, or off the map entirely. */
    test("records against its own corner, not against the origin", () => {
        const heat = new Heatmap();
        heat.reset(4, 4, -2, -2);

        heat.record(-2, -2);
        heat.record(1, 1);

        expect(heat.counts[0]).toBe(1);
        expect(heat.counts[3 * 4 + 3]).toBe(1);
        expect(heat.peak).toBe(1);
    });

    test("gives never-painted pixels the background, not a ramp color", async () => {
        const heat = new Heatmap();
        heat.reset(2, 2);
        heat.record(0, 0);

        const png = await heat.render();
        const untouched = await pixelAt(png, 1);

        expect(untouched).toEqual({
            r: BACKGROUND,
            g: BACKGROUND,
            b: BACKGROUND,
        });

        // The painted one is a real color, not the background.
        expect((await pixelAt(png, 0)).b).toBeGreaterThan(BACKGROUND);
    });

    test("renders opaque, so it replaces the canvas rather than tinting it", async () => {
        /* It used to be a translucent overlay, which blended into whatever art
         * was underneath and made a once-placed pixel indistinguishable from a
         * genuinely blue one. */
        const heat = new Heatmap();
        heat.reset(2, 2);
        heat.record(0, 0);

        const { channels } = await sharp(await heat.render()).metadata();

        expect(channels).toBe(3);
    });

    test("renders a once-painted pixel as the coldest color", async () => {
        /* The bug this pins down: with log1p and a small peak, a single
         * placement landed mid-ramp and the whole canvas read as contested. */
        const heat = new Heatmap();
        heat.reset(2, 2);

        heat.record(0, 0);
        for (let i = 0; i < 4; i++) heat.record(1, 0);

        const rendered = await heat.render();
        const cold = await pixelAt(rendered, 0);
        const hot = await pixelAt(rendered, 1);

        // Cold end of the ramp is blue-dominant, hot end red-dominant.
        expect(cold.b).toBeGreaterThan(cold.r);
        expect(hot.r).toBeGreaterThan(hot.b);
    });

    test("hotter pixels move up the ramp, cold ones stay blue", async () => {
        const heat = new Heatmap();
        heat.reset(2, 2);

        heat.record(0, 0);
        for (let i = 0; i < 8; i++) heat.record(1, 0);

        const rendered = await heat.render();
        const cold = await pixelAt(rendered, 0);
        const hot = await pixelAt(rendered, 1);

        expect(cold.b).toBeGreaterThan(cold.r);
        expect(hot.r).toBeGreaterThan(hot.b);
    });

    test("a canvas where everything was painted once has no false hotspots", async () => {
        const heat = new Heatmap();
        heat.reset(2, 2);

        for (let y = 0; y < 2; y++)
            for (let x = 0; x < 2; x++) heat.record(x, y);

        const rendered = await heat.render();

        // Nothing is contested, so nothing may render hot.
        for (let cell = 0; cell < 4; cell++) {
            const { r, b } = await pixelAt(rendered, cell);
            expect(b).toBeGreaterThan(r);
        }
    });

    test("carries counts across an expansion instead of losing them", () => {
        const heat = new Heatmap();
        heat.reset(2, 2);

        heat.record(1, 1);
        heat.record(1, 1);

        // Grown to 4x4 around the old area, which now sits one in from the
        // top-left corner rather than on it.
        heat.resize(4, 4, -1, -1);

        // The pixel did not move; the cell it is drawn in did -> row 2, col 2.
        expect(heat.counts[2 * 4 + 2]).toBe(2);
        expect(heat.counts.length).toBe(16);
        expect(heat.width).toBe(4);
    });

    test("reset clears the counts for a new season", () => {
        const heat = new Heatmap();
        heat.reset(2, 2);
        heat.record(0, 0);

        heat.reset(2, 2);

        expect(heat.peak).toBe(0);
        expect(heat.counts[0]).toBe(0);
    });

    describe("subtract", () => {
        /* The only thing that ever lowers a count, and why: a rollback clears
         * the canvas but the map used to stay lit exactly where the erased
         * artwork had been, so it went on being legible after its removal. */
        test("takes the named windows off, and leaves the rest alone", () => {
            const heat = new Heatmap();
            heat.reset(2, 2);

            for (let i = 0; i < 3; i++) heat.record(0, 0);
            heat.record(1, 1);
            heat.record(1, 0);
            heat.record(1, 0);

            heat.subtract([
                [0, 0, 2],
                // (1, 1) is named for all it has - it cools to nothing.
                [1, 1, 1],
            ]);

            expect(heat.counts[0]).toBe(1);
            expect(heat.counts[3]).toBe(0);
            // Not named, so not touched: a difference, not a replacement.
            expect(heat.counts[1]).toBe(2);
            // Rescaled, or every remaining pixel renders against a peak that
            // belongs to a placement that no longer counts.
            expect(heat.peak).toBe(2);
        });

        /* The reason it is a difference. Replacing the map with what a replay
         * counted threw away every window recorded after the replay's own end,
         * which on a busy canvas is seconds of play. */
        test("keeps windows that were counted after what is being removed", () => {
            const heat = new Heatmap();
            heat.reset(2, 2);

            // Two windows the rewrite takes out, and three that came after.
            for (let i = 0; i < 5; i++) heat.record(0, 0);

            heat.subtract([[0, 0, 2]]);

            expect(heat.counts[0]).toBe(3);
        });

        test("never goes below zero", () => {
            const heat = new Heatmap();
            heat.reset(2, 2);
            heat.record(0, 0);

            heat.subtract([[0, 0, 5]]);

            expect(heat.counts[0]).toBe(0);
            expect(heat.peak).toBe(0);
        });

        test("bumps the version so the render cache re-renders", () => {
            const heat = new Heatmap();
            heat.reset(2, 2);
            const before = heat.version;

            heat.subtract([[0, 0, 2]]);

            expect(heat.version).toBeGreaterThan(before);
        });

        /* Same rule as `record`: the map is a rectangle, and a coordinate off
         * it has no cell. Per axis, because a column past the right edge is
         * still a valid offset one row down. */
        test("ignores a coordinate the window does not cover", () => {
            const heat = new Heatmap();
            heat.reset(2, 2, -1, -1);

            heat.record(-1, -1);
            heat.record(-1, -1);
            heat.record(-1, -1);
            heat.record(-1, -1);
            // One row down and one column in, were (1, -1) not checked per axis.
            heat.record(-1, 0);

            heat.subtract([
                [1, -1, 9],
                [5, -1, 7],
            ]);

            expect(heat.counts[0]).toBe(4);
            expect(heat.counts[2]).toBe(1);
            expect(heat.peak).toBe(4);
        });
    });
});
