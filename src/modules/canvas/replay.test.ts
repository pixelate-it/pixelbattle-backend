import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import Long from "long";
import sharp from "sharp";
import { RecordingChunk } from "@proto";
import { config } from "@core/config";
import { ReplaySession } from "./replay";

const NOW = 1_700_000_000_000;
const MINUTE = 60_000;

let dir: string;
let previousDir: string;

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pixelbattle-replay-"));
    previousDir = config.recording.dir;
    config.recording.dir = dir;
});

afterEach(async () => {
    config.recording.dir = previousDir;
    await rm(dir, { recursive: true, force: true });
});

const px = (x: number, y: number, color: number) => ({ x, y, color });

async function write(name: string, chunks: RecordingChunk[]): Promise<string> {
    const buffer = Buffer.concat(
        chunks.map((chunk) => {
            const body = RecordingChunk.encode(chunk).finish();
            const prefix = Buffer.allocUnsafe(4);
            prefix.writeUInt32BE(body.byteLength);
            return Buffer.concat([prefix, Buffer.from(body)]);
        }),
    );

    await writeFile(join(dir, name), buffer);

    return name;
}

const header = () =>
    RecordingChunk.create({
        header: {
            version: 3,
            name: "Season",
            startedAt: Long.fromNumber(NOW),
        },
    });

/* `at` defaults to the season start, which is right for the sizing keyframe.
 * A resize keyframe must be stamped when the expansion actually happened -
 * writeResize() uses Date.now() - or a rewind to before it would still see it. */
const sized = (
    width: number,
    height: number,
    pixels: object[] = [],
    at: number = NOW,
) =>
    RecordingChunk.create({
        keyframe: {
            timestamp: Long.fromNumber(at),
            width,
            height,
            pixels: pixels as never,
        },
    });

/* Pixels carrying an offset back from the delta's own timestamp - what
 * writeDelta emits now that placement times are recorded per pixel. */
const timed = (x: number, y: number, color: number, offset: number) => ({
    x,
    y,
    color,
    offset,
});

const delta = (at: number, changes: object[]) =>
    RecordingChunk.create({
        delta: {
            timestamp: Long.fromNumber(at),
            changes: changes as never,
        },
    });

/** Reads one pixel's RGB back out of a rendered PNG. */
async function pixelAt(png: Buffer, x: number, y: number, width: number) {
    const { data } = await sharp(png)
        .raw()
        .toBuffer({ resolveWithObject: true });

    const index = (y * width + x) * 3;

    return [data[index], data[index + 1], data[index + 2]];
}

describe("ReplaySession", () => {
    /* 2x2 canvas. Pixel 0 is painted red, then green, then blue, a minute
     * apart - so each moment has a distinguishable answer. */
    const threeSteps = () =>
        write("a.mltn", [
            header(),
            sized(2, 2),
            delta(NOW + MINUTE, [px(0, 0, 0xff0000)]),
            delta(NOW + 2 * MINUTE, [px(0, 0, 0x00ff00)]),
            delta(NOW + 3 * MINUTE, [px(0, 0, 0x0000ff)]),
        ]);

    test("renders the canvas as it was at a moment, not as it ended", async () => {
        const session = ReplaySession.open(await threeSteps());

        expect(
            await pixelAt(await session.render(NOW + MINUTE), 0, 0, 2),
        ).toEqual([255, 0, 0]);
    });

    test("stops before a delta stamped after the target", async () => {
        const session = ReplaySession.open(await threeSteps());

        // Half a minute before the green delta - still red.
        expect(
            await pixelAt(await session.render(NOW + MINUTE + 30_000), 0, 0, 2),
        ).toEqual([255, 0, 0]);
    });

    test("seeks forward incrementally", async () => {
        const session = ReplaySession.open(await threeSteps());

        await session.render(NOW + MINUTE);

        expect(
            await pixelAt(await session.render(NOW + 3 * MINUTE), 0, 0, 2),
        ).toEqual([0, 0, 255]);
    });

    test("seeks backward, which cannot be done by applying deltas", async () => {
        const session = ReplaySession.open(await threeSteps());

        // Forward to the end first, so the cursor has to rewind.
        await session.render(NOW + 3 * MINUTE);

        expect(
            await pixelAt(await session.render(NOW + MINUTE), 0, 0, 2),
        ).toEqual([255, 0, 0]);
    });

    test("returns to the same frame after scrubbing away and back", async () => {
        const session = ReplaySession.open(await threeSteps());

        const first = await session.render(NOW + 2 * MINUTE);
        await session.render(NOW + 3 * MINUTE);
        await session.render(NOW + MINUTE);
        const again = await session.render(NOW + 2 * MINUTE);

        expect(again.equals(first)).toBe(true);
    });

    test("leaves untouched pixels white", async () => {
        const session = ReplaySession.open(await threeSteps());
        const png = await session.render(NOW + 3 * MINUTE);

        expect(await pixelAt(png, 1, 1, 2)).toEqual([255, 255, 255]);
    });

    /* The scrubber's leftmost stop is the game's startedAt, which is a moment
     * or two before the recording's own opening keyframe gets written. Read
     * strictly, every chunk in the file is then in the future and there is
     * nothing to render at all - and a canvas of no area is not an empty frame,
     * it is sharp raising a 500 under the request. */
    test("renders a blank canvas for a target before the opening keyframe", async () => {
        const name = await write("start.mltn", [
            header(),
            // Written a second into the season, as a real one is.
            sized(2, 2, [], NOW + 1000),
            delta(NOW + MINUTE, [px(0, 0, 0xff0000)]),
        ]);

        const png = await ReplaySession.open(name).render(NOW);
        const meta = await sharp(png).metadata();

        expect(meta.width).toBe(2);
        expect(meta.height).toBe(2);
        expect(await pixelAt(png, 0, 0, 2)).toEqual([255, 255, 255]);
    });

    test("follows a canvas expansion", async () => {
        const name = await write("b.mltn", [
            header(),
            sized(2, 2),
            delta(NOW + MINUTE, [px(0, 0, 0xff0000)]),
            // Grown to 4x4 at 90s, restating the art it still holds.
            sized(4, 4, [px(1, 1, 0xff0000)], NOW + 1.5 * MINUTE),
            delta(NOW + 2 * MINUTE, [px(2, 1, 0x00ff00)]),
        ]);

        const session = ReplaySession.open(name);
        const png = await session.render(NOW + 2 * MINUTE);

        const meta = await sharp(png).metadata();
        expect(meta.width).toBe(4);
        expect(meta.height).toBe(4);

        expect(await pixelAt(png, 1, 1, 4)).toEqual([255, 0, 0]);
        expect(await pixelAt(png, 2, 1, 4)).toEqual([0, 255, 0]);
    });

    test("rewinding across an expansion restores the smaller canvas", async () => {
        const name = await write("c.mltn", [
            header(),
            sized(2, 2),
            delta(NOW + MINUTE, [px(0, 0, 0xff0000)]),
            sized(4, 4, [px(1, 1, 0xff0000)], NOW + 1.5 * MINUTE),
            delta(NOW + 2 * MINUTE, [px(2, 1, 0x00ff00)]),
        ]);

        const session = ReplaySession.open(name);

        await session.render(NOW + 2 * MINUTE);

        /* Back before the expansion: the canvas really was 2x2 then, and
         * reporting the later size would misplace every pixel. */
        const meta = await sharp(await session.render(NOW + MINUTE)).metadata();

        expect(meta.width).toBe(2);
        expect(meta.height).toBe(2);
    });

    test("applies only the pixels of a delta placed at or before the target", async () => {
        /* One flush carrying three placements spread across its window. A
         * target inside that window must show the canvas as it was then, not
         * the whole flush at once. */
        const name = await write("p.mltn", [
            header(),
            sized(2, 2),
            delta(NOW + MINUTE, [
                timed(0, 0, 0xff0000, 45_000), // placed at +15s
                timed(1, 0, 0x00ff00, 30_000), // placed at +30s
                timed(0, 1, 0x0000ff, 0), //     placed at +60s
            ]),
        ]);

        const session = ReplaySession.open(name);

        // At +20s only the first pixel exists.
        const early = await session.render(NOW + 20_000);
        expect(await pixelAt(early, 0, 0, 2)).toEqual([255, 0, 0]);
        expect(await pixelAt(early, 1, 0, 2)).toEqual([255, 255, 255]);
        expect(await pixelAt(early, 0, 1, 2)).toEqual([255, 255, 255]);

        // At +40s the second has landed too, the third has not.
        const mid = await session.render(NOW + 40_000);
        expect(await pixelAt(mid, 1, 0, 2)).toEqual([0, 255, 0]);
        expect(await pixelAt(mid, 0, 1, 2)).toEqual([255, 255, 255]);

        // Past the flush, everything.
        const late = await session.render(NOW + 2 * MINUTE);
        expect(await pixelAt(late, 0, 1, 2)).toEqual([0, 0, 255]);
    });

    test("re-reads a partially applied delta when the target moves on", async () => {
        const name = await write("q.mltn", [
            header(),
            sized(2, 2),
            delta(NOW + MINUTE, [
                timed(0, 0, 0xff0000, 45_000),
                timed(1, 0, 0x00ff00, 0),
            ]),
        ]);

        const session = ReplaySession.open(name);

        await session.render(NOW + 20_000);

        /* The cursor stopped inside the delta, so the rest of it has to still
         * be reachable - stepping past must not skip the pixels it left. */
        const later = await session.render(NOW + MINUTE);

        expect(await pixelAt(later, 0, 0, 2)).toEqual([255, 0, 0]);
        expect(await pixelAt(later, 1, 0, 2)).toEqual([0, 255, 0]);
    });

    test("concurrent renders do not corrupt the cursor", async () => {
        const session = ReplaySession.open(await threeSteps());

        const [a, b, c] = await Promise.all([
            session.render(NOW + MINUTE),
            session.render(NOW + 3 * MINUTE),
            session.render(NOW + 2 * MINUTE),
        ]);

        expect(await pixelAt(a, 0, 0, 2)).toEqual([255, 0, 0]);
        expect(await pixelAt(b, 0, 0, 2)).toEqual([0, 0, 255]);
        expect(await pixelAt(c, 0, 0, 2)).toEqual([0, 255, 0]);
    });

    test("a target past the end renders the final state", async () => {
        const session = ReplaySession.open(await threeSteps());

        expect(
            await pixelAt(await session.render(NOW + 99 * MINUTE), 0, 0, 2),
        ).toEqual([0, 0, 255]);
    });
});
