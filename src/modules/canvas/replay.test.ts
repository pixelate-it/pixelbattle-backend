import {
    afterEach,
    beforeEach,
    describe,
    expect,
    mock,
    spyOn,
    test,
} from "bun:test";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import Long from "long";
import sharp from "sharp";
import { RecordingChunk } from "@proto";
import { config } from "@core/config";
import { RateLimitError } from "@core/errors/api";
import { getReplaySession, ReplaySession, resetRenderBudget } from "./replay";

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
        timestamp: Long.fromNumber(NOW),
        header: { version: 3, name: "Season", startedAt: Long.fromNumber(NOW) },
    });

/* `at` defaults to the season start, which is right for the opening one. A
 * later resize must be stamped when it actually happened - writeResize() uses
 * Date.now() - or a rewind to before it would still see it.
 *
 * No pixels: a Resize says where the canvas is, and everything already
 * rendered keeps its coordinate. */
const sized = (
    width: number,
    height: number,
    at: number = NOW,
    minX = 0,
    minY = 0,
) =>
    RecordingChunk.create({
        timestamp: Long.fromNumber(at),
        resize: { width, height, minX, minY },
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
        timestamp: Long.fromNumber(at),
        delta: { changes: changes as never },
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
            sized(2, 2, NOW + 1000),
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
            /* Grown to 4x4 at 90s, away from the artwork - so the canvas now
             * reaches two pixels up and left of where the season started, and
             * the chunk says so in twenty bytes rather than restating a canvas
             * the cursor is already holding. */
            sized(4, 4, NOW + 1.5 * MINUTE, -2, -2),
            delta(NOW + 2 * MINUTE, [px(1, 0, 0x00ff00)]),
        ]);

        const session = ReplaySession.open(name);
        const png = await session.render(NOW + 2 * MINUTE);

        const meta = await sharp(png).metadata();
        expect(meta.width).toBe(4);
        expect(meta.height).toBe(4);

        /* The pixel painted at (0, 0) before the expansion is still at (0, 0),
         * which is now two in from the image's corner. Carried across by the
         * cursor, since nothing in the file restated it. */
        expect(await pixelAt(png, 2, 2, 4)).toEqual([255, 0, 0]);
        expect(await pixelAt(png, 3, 2, 4)).toEqual([0, 255, 0]);
    });

    test("rewinding across an expansion restores the smaller canvas", async () => {
        const name = await write("c.mltn", [
            header(),
            sized(2, 2),
            delta(NOW + MINUTE, [px(0, 0, 0xff0000)]),
            sized(4, 4, NOW + 1.5 * MINUTE, -2, -2),
            delta(NOW + 2 * MINUTE, [px(1, 0, 0x00ff00)]),
        ]);

        const session = ReplaySession.open(name);

        await session.render(NOW + 2 * MINUTE);

        /* Back before the expansion: the canvas really was 2x2 then, and
         * reporting the later size would misplace every pixel. */
        const meta = await sharp(await session.render(NOW + MINUTE)).metadata();

        expect(meta.width).toBe(2);
        expect(meta.height).toBe(2);
    });

    test("a frame carries the corner of its own moment, not the live one", async () => {
        const name = await write("corner.mltn", [
            header(),
            sized(2, 2),
            delta(NOW + MINUTE, [px(0, 0, 0xff0000)]),
            sized(4, 4, NOW + 1.5 * MINUTE, -2, -2),
            delta(NOW + 2 * MINUTE, [px(1, 0, 0x00ff00)]),
        ]);

        const session = ReplaySession.open(name);

        const after = await session.renderFrame(NOW + 2 * MINUTE);
        expect([after.minX, after.minY]).toEqual([-2, -2]);

        /* Rewound past the expansion: the frame is the 2x2 one, drawn from
         * (0, 0) - read against the live (-2, -2) it lands two pixels off. */
        const before = await session.renderFrame(NOW + MINUTE);
        expect([before.minX, before.minY]).toEqual([0, 0]);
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

    /* Only deltas used to move the cursor's time, so a file ending on a
     * resize - a quiet canvas after an expansion - left it at the delta
     * before. A moment between the two then read as "forward", skipped the
     * rewind and was drawn in the window that came later. */
    test("rewinds past a resize that ends the file", async () => {
        const session = ReplaySession.open(
            await write("trailing-resize.mltn", [
                header(),
                sized(2, 2),
                delta(NOW + MINUTE, [px(0, 0, 0xff0000)]),
                sized(4, 4, NOW + 10 * MINUTE, -2, -2),
            ]),
        );

        const late = await session.renderFrame(NOW + 11 * MINUTE);
        expect((await sharp(late.png).metadata()).width).toBe(4);

        const early = await session.renderFrame(NOW + 5 * MINUTE);
        expect((await sharp(early.png).metadata()).width).toBe(2);
        expect([early.minX, early.minY]).toEqual([0, 0]);
    });
});

/* A running season's file keeps growing, so a frame for a moment at or past its
 * end is only what the file knows so far. Cached for the life of the session it
 * kept answering with that, however much was flushed afterwards. */
describe("ReplaySession frame cache", () => {
    const head = () => [header(), sized(2, 2)];

    test("does not keep a frame from the unflushed tail of a growing file", async () => {
        const name = await write("live.mltn", [
            ...head(),
            delta(NOW + MINUTE, [px(0, 0, 0xff0000)]),
        ]);
        const session = ReplaySession.open(name);

        // Past the last flush: red, as far as the file can tell yet.
        const target = NOW + 2 * MINUTE;
        expect(await pixelAt(await session.render(target), 0, 0, 2)).toEqual([
            255, 0, 0,
        ]);

        // The tail is flushed: a pixel placed a moment before `target`, and a
        // later flush that puts the file past it.
        await write("live.mltn", [
            ...head(),
            delta(NOW + MINUTE, [px(0, 0, 0xff0000)]),
            delta(NOW + 2 * MINUTE + 10_000, [
                timed(0, 0, 0x0000ff, 10_000 + 1_000),
            ]),
        ]);

        expect(await pixelAt(await session.render(target), 0, 0, 2)).toEqual([
            0, 0, 255,
        ]);
    });

    test("keeps a frame the file has gone past, which nothing can change", async () => {
        const session = ReplaySession.open(await threeSteps());

        const first = await session.render(NOW + MINUTE + 30_000);
        const second = await session.render(NOW + MINUTE + 30_000);

        // The very same buffer, not a re-encode of an equal one.
        expect(second).toBe(first);
    });

    test("keeps a frame at the end of a sealed recording", async () => {
        const name = await write("sealed.mltn", [
            ...head(),
            delta(NOW + MINUTE, [px(0, 0, 0xff0000)]),
            RecordingChunk.create({
                timestamp: Long.fromNumber(NOW + 2 * MINUTE),
                footer: {
                    totalPixelsPlaced: Long.fromNumber(1),
                    canvasChecksum: Long.fromNumber(0),
                },
            }),
        ]);
        const session = ReplaySession.open(name);

        const first = await session.render(NOW + 99 * MINUTE);

        expect(await session.render(NOW + 99 * MINUTE)).toBe(first);
    });

    // Written out once so the tests above and this one read the same file.
    const threeSteps = () =>
        write("a.mltn", [
            header(),
            sized(2, 2),
            delta(NOW + MINUTE, [px(0, 0, 0xff0000)]),
            delta(NOW + 2 * MINUTE, [px(0, 0, 0x00ff00)]),
            delta(NOW + 3 * MINUTE, [px(0, 0, 0x0000ff)]),
        ]);
});

/* Regression: a caller cycling through three finished seasons made every
 * request a fresh cursor and a replay from byte 0, twenty times a window,
 * with the whole thread to spend on it. Renders are budgeted by what they
 * cost now, per address and over everybody. */
describe("render budget", () => {
    /* Every render made to cost exactly RENDER_COST of wall time, on a clock
     * the test owns - a real replay of a test file costs a millisecond, and
     * the budget is measured in seconds. */
    const RENDER_COST = 2_000;
    let clock = NOW;

    beforeEach(() => {
        clock = NOW;
        resetRenderBudget();
        spyOn(Date, "now").mockImplementation(() => clock);

        const proto = ReplaySession.prototype as unknown as {
            draw(target: number): Promise<Buffer>;
        };
        const draw = proto.draw;
        spyOn(proto, "draw").mockImplementation(async function (
            this: unknown,
            target: number,
        ) {
            clock += RENDER_COST;
            return draw.call(this, target);
        });
    });

    afterEach(() => {
        mock.restore();
        resetRenderBudget();
    });

    const season = (name: string) =>
        write(name, [
            header(),
            sized(2, 2),
            delta(NOW + MINUTE, [px(0, 0, 0xff0000)]),
        ]);

    test("refuses an address past its own budget, not the next one", async () => {
        const name = await season("a.mltn");
        const session = getReplaySession(name, "attacker");

        // Distinct targets, so no render is a cached frame.
        await session.render(NOW + 1, "attacker");
        await session.render(NOW + 2, "attacker");
        await session.render(NOW + 3, "attacker");

        await expect(
            session.render(NOW + 4, "attacker"),
        ).rejects.toBeInstanceOf(RateLimitError);
        // Opening a cursor is refused too, so it cannot evict anybody's.
        expect(() => getReplaySession("other.mltn", "attacker")).toThrow(
            RateLimitError,
        );

        // Somebody else is untouched by it.
        expect(await session.render(NOW + 5, "visitor")).toBeInstanceOf(Buffer);
    });

    test("frees the budget again once the window has moved on", async () => {
        const name = await season("b.mltn");
        const session = getReplaySession(name, "caller");

        for (let at = 1; at <= 3; at++)
            await session.render(NOW + at, "caller");
        await expect(session.render(NOW + 4, "caller")).rejects.toBeInstanceOf(
            RateLimitError,
        );

        clock += MINUTE;

        expect(await session.render(NOW + 4, "caller")).toBeInstanceOf(Buffer);
    });

    test("still serves a frame it already has, budget or not", async () => {
        const name = await season("c.mltn");
        const session = getReplaySession(name, "caller");

        const first = await session.render(NOW + 30_000, "caller");
        for (let at = 1; at <= 2; at++)
            await session.render(NOW + at, "caller");
        await expect(session.render(NOW + 3, "caller")).rejects.toBeInstanceOf(
            RateLimitError,
        );

        expect(await session.render(NOW + 30_000, "caller")).toBe(first);
    });

    test("holds everybody to a total, however many addresses", async () => {
        const name = await season("d.mltn");
        const session = getReplaySession(name, "a0");

        // 15 addresses at 2s each is the 30s total; none is past its own 5s.
        for (let i = 0; i < 15; i++) await session.render(NOW + i, `a${i}`);

        await expect(
            session.render(NOW + 100, "fresh-address"),
        ).rejects.toBeInstanceOf(RateLimitError);
    });
});
