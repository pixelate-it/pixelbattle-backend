import { describe, expect, test } from "bun:test";
import sharp from "sharp";
import { Heatmap } from "./heatmap";

/** Reads one pixel's RGB back out of a rendered heatmap. */
async function pixelAt(png: Buffer, id: number) {
    const { data, info } = await sharp(png)
        .raw()
        .toBuffer({ resolveWithObject: true });

    const index = id * info.channels;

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
     * A cut moves the surviving area towards the origin, so the offset is
     * negative - and an x past the new width still lands inside the array, one
     * row down in the first columns. Unchecked that does not drop the count of
     * a destroyed pixel, it smears it along the left edge of the map.
     */
    test("drops the counts of pixels a cut destroyed", () => {
        const heat = new Heatmap();
        heat.reset(8, 8);

        // Middle survives a centred cut to 4x4.
        heat.record(4 * 8 + 4);

        /* Just past the right edge of what survives, and on a row that does.
         * Unchecked, `movedX` of 4 against a width of 4 folds into the first
         * column of the row below - an index that is still inside the array,
         * so nothing errors and the count simply appears somewhere it never
         * happened. The far corner is the harmless case: it lands past the end
         * of the array and is dropped either way. */
        heat.record(4 * 8 + 6);
        heat.record(7 * 8 + 7);

        heat.resize(4, 4, { x: -2, y: -2 });

        expect(heat.width).toBe(4);
        expect(heat.counts[2 * 4 + 2]).toBe(1);
        // The only count left is the one whose pixel is still there.
        expect([...heat.counts].filter(Boolean)).toEqual([1]);
    });

    test("counts placements per pixel and tracks the peak", () => {
        const heat = new Heatmap();
        heat.reset(2, 2);

        heat.record(0);
        heat.record(0);
        heat.record(3);

        expect(heat.counts[0]).toBe(2);
        expect(heat.counts[3]).toBe(1);
        expect(heat.peak).toBe(2);
    });

    test("ignores ids outside the canvas", () => {
        const heat = new Heatmap();
        heat.reset(2, 2);

        heat.record(99);
        heat.record(-1);

        expect(heat.peak).toBe(0);
    });

    test("gives never-painted pixels the background, not a ramp color", async () => {
        const heat = new Heatmap();
        heat.reset(2, 2);
        heat.record(0);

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
        heat.record(0);

        const { channels } = await sharp(await heat.render()).metadata();

        expect(channels).toBe(3);
    });

    test("renders a once-painted pixel as the coldest color", async () => {
        /* The bug this pins down: with log1p and a small peak, a single
         * placement landed mid-ramp and the whole canvas read as contested. */
        const heat = new Heatmap();
        heat.reset(2, 2);

        heat.record(0);
        for (let i = 0; i < 4; i++) heat.record(1);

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

        heat.record(0);
        for (let i = 0; i < 8; i++) heat.record(1);

        const rendered = await heat.render();
        const cold = await pixelAt(rendered, 0);
        const hot = await pixelAt(rendered, 1);

        expect(cold.b).toBeGreaterThan(cold.r);
        expect(hot.r).toBeGreaterThan(hot.b);
    });

    test("a canvas where everything was painted once has no false hotspots", async () => {
        const heat = new Heatmap();
        heat.reset(2, 2);

        for (let id = 0; id < 4; id++) heat.record(id);

        const rendered = await heat.render();

        // Nothing is contested, so nothing may render hot.
        for (let id = 0; id < 4; id++) {
            const { r, b } = await pixelAt(rendered, id);
            expect(b).toBeGreaterThan(r);
        }
    });

    test("remaps counts across an expansion instead of losing them", () => {
        const heat = new Heatmap();
        heat.reset(2, 2);

        // Pixel (1,1) on the 2x2 canvas.
        heat.record(3);
        heat.record(3);

        // Grown to 4x4 with the old art moved one pixel right and down.
        heat.resize(4, 4, { x: 1, y: 1 });

        // (1,1) + (1,1) = (2,2) on the new canvas -> id 10.
        expect(heat.counts[10]).toBe(2);
        expect(heat.counts.length).toBe(16);
        expect(heat.width).toBe(4);
    });

    test("reset clears the counts for a new season", () => {
        const heat = new Heatmap();
        heat.reset(2, 2);
        heat.record(0);

        heat.reset(2, 2);

        expect(heat.peak).toBe(0);
        expect(heat.counts[0]).toBe(0);
    });
});
