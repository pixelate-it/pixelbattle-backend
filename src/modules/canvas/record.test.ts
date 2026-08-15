import {
    afterEach,
    beforeEach,
    describe,
    expect,
    setSystemTime,
    test,
} from "bun:test";
import {
    appendFile,
    mkdtemp,
    readFile,
    rm,
    stat,
    writeFile,
} from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { FastifyBaseLogger } from "fastify";
import { RecordingChunk } from "@proto";
import { config } from "@core/config";
import { CanvasService } from "./service";
import { RecordingService, type RecordingMeta } from "./record";
import { placementTime } from "./types";

/* Same trick as canvas.test.ts: CanvasService.create() arms two intervals and
 * renders a PNG, none of which the recording format needs. */
const makeCanvas = (width: number, height: number) =>
    new (
        CanvasService as unknown as new (
            width: number,
            height: number,
            bitPP?: number,
        ) => CanvasService
    )(width, height);

const logger = {
    info() {},
    warn() {},
    error() {},
    debug() {},
    trace() {},
    fatal() {},
} as unknown as FastifyBaseLogger;

const meta = (over: Partial<RecordingMeta> = {}): RecordingMeta => ({
    gameId: 1n,
    name: "Season 1",
    cooldown: 500,
    startedAt: new Date("2026-07-26T12:00:00.000Z"),
    endsAt: null,
    ...over,
});

/**
 * Wires the two together the way the canvas plugin does - `flush()` writes
 * through `canvas.recording`, so without the back-reference it is a no-op.
 */
async function attach(canvas: CanvasService, over?: Partial<RecordingMeta>) {
    const recording = await RecordingService.create(canvas, logger, meta(over));

    canvas.recording = recording;

    return recording;
}

/** Splits a recording into its length-prefixed chunks. */
async function chunks(dir: string, filename: string) {
    const buffer = await readFile(join(dir, filename));
    const decoded: RecordingChunk[] = [];

    let offset = 0;
    while (offset + 4 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        offset += 4;

        decoded.push(
            RecordingChunk.decode(buffer.subarray(offset, offset + length)),
        );
        offset += length;
    }

    return decoded;
}

async function only(dir: string, suffix = ".mltn") {
    const { readdir } = await import("fs/promises");
    return (await readdir(dir)).filter((name) => name.endsWith(suffix)).sort();
}

let dir: string;
let previousDir: string;

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pixelbattle-record-"));

    // config.recording.dir is read at call time, so pointing it at a scratch
    // directory is enough to keep the suite off the real recordings.
    previousDir = config.recording.dir;
    config.recording.dir = dir;
});

afterEach(async () => {
    config.recording.dir = previousDir;
    await rm(dir, { recursive: true, force: true });
});

describe("RecordingService.roll", () => {
    test("opens with a header followed by the canvas' window", async () => {
        const canvas = makeCanvas(4, 3);
        const recording = await attach(canvas);

        await recording.close();

        const [header, opening, ...rest] = await chunks(
            dir,
            (await only(dir))[0]!,
        );

        // molten's format.ReadHeader refuses anything else.
        expect(header!.header).toBeTruthy();
        expect(header!.header!.name).toBe("Season 1");
        expect(header!.header!.gameId!.toString()).toBe("1");
        /* Load-bearing since v6: v5 and v6 are structurally identical and
         * differ only in what the numbers in a PixelData mean, so this is the
         * only thing standing between an old reader and a season laid out
         * wrong without a single complaint. */
        expect(header!.header!.version).toBe(10);
        /* The size lives on the keyframe and nowhere else. Header.width and
         * Header.height are reserved field numbers now, so there is not even a
         * property to assert against - which is the point of retiring them. */
        expect("width" in header!.header!).toBe(false);

        expect(opening!.resize).toBeTruthy();
        expect(opening!.resize!.width).toBe(4);
        expect(opening!.resize!.height).toBe(3);
        // A season starts on its own origin, so the corner is zero.
        expect(opening!.resize!.minX).toBe(0);
        expect(opening!.resize!.minY).toBe(0);

        /* The timestamp lives on the chunk now, so the header chunk has one
         * too: when the recording was opened, which `started_at` is not. */
        expect(Number(header!.timestamp)).toBeGreaterThan(0);
        expect(Number(opening!.timestamp)).toBeGreaterThan(0);

        expect(rest).toHaveLength(0);
    });

    /**
     * The change this chunk exists for.
     *
     * A resize used to be a Keyframe restating the whole painted canvas,
     * because a pixel was addressed by an offset into it and every offset
     * moved. On a real season that was 91% of the file - 5.05 MB of
     * restatement against 0.47 MB of history. It carries a window now, and
     * nothing else.
     */
    test("records a resize as a window, carrying no pixels", async () => {
        const canvas = makeCanvas(2, 2);
        const recording = await attach(canvas);

        canvas.setPixel({ x: 0, y: 0, color: 0x00ff00, author: 7n, tag: null });
        await canvas.flush();

        canvas.resize(4, 4, "bottom-right");
        await recording.writeResize();
        await recording.close();

        const decoded = await chunks(dir, (await only(dir))[0]!);
        const resizes = decoded.filter((chunk) => chunk.resize);

        // The opening one plus exactly one for the expansion - molten cuts a
        // new video segment for each, so a spurious one is visible damage.
        expect(resizes).toHaveLength(2);
        expect(resizes[1]!.resize!.width).toBe(4);
        expect(resizes[1]!.resize!.minX).toBe(-2);
        expect(resizes[1]!.resize!.minY).toBe(-2);

        /* Nothing restates the canvas - a recording is four kinds of chunk and
         * a resize is not one that carries pixels. */
        expect(resizes.every((chunk) => !("pixels" in chunk.resize!))).toBe(
            true,
        );
    });
});

describe("RecordingService.recover", () => {
    test("replays its own recording and keeps appending to it", async () => {
        const first = makeCanvas(4, 3);
        const one = await attach(first);

        first.setPixel({ x: 1, y: 1, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();
        await one.close();

        const second = makeCanvas(1, 1);
        await attach(second);

        expect(await only(dir)).toHaveLength(1);
        expect(second.width).toBe(4);
        expect(second.height).toBe(3);
        expect(second.getColor(1, 1)).toBe(0x0000ff);
        expect(second.getPixel(1, 1)!.author).toBe(9n);
    });

    /**
     * The gate that makes every other break on this format safe, and the one
     * case where reading is worse than refusing.
     *
     * A v5 file is structurally a v6 file - same chunks, same field numbers,
     * only the meaning of the two numbers inside a PixelData changed - so it
     * replays without erroring, into a canvas laid out wrong, and `attach()`
     * writes that canvas' size and corner into the game document afterwards.
     * Each break since has been quieter still: v7 put a Resize on a field that
     * was free, v8 moved every payload's timestamp onto the chunk.
     */
    test("refuses a recording written by a version it does not read", async () => {
        const first = makeCanvas(4, 3);
        const one = await attach(first);

        first.setPixel({ x: 1, y: 1, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();
        await one.close();

        // Bend the header's version by one, leaving every other byte alone.
        const filename = (await only(dir))[0]!;
        const path = join(dir, filename);
        const bytes = await readFile(path);
        const at = bytes.indexOf(Buffer.from([0x08, 10]));

        expect(at).toBeGreaterThan(-1);
        bytes[at + 1] = 9;
        await writeFile(path, bytes);

        const second = makeCanvas(2, 2);
        await attach(second);

        // Rolled a fresh recording instead of replaying the old one.
        expect(await only(dir)).toHaveLength(2);
        expect(second.width).toBe(2);
        expect(second.getColor(1, 1)).toBe(0xffffff);
    });

    test("starts a new file rather than adopting another game's recording", async () => {
        const first = makeCanvas(4, 3);
        const one = await attach(first);

        first.setPixel({ x: 1, y: 1, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();
        await one.close();

        // A database reset or restore leaves the old season's file behind.
        const second = makeCanvas(2, 2);
        await attach(second, { gameId: 999n, name: "Season 2" });

        expect(await only(dir)).toHaveLength(2);
        // Nothing of the foreign season leaked into the new canvas.
        expect(second.width).toBe(2);
        expect(second.getColor(0, 0)).toBe(0xffffff);
    });

    test("truncates a half-written tail so appends stay reachable", async () => {
        const first = makeCanvas(4, 3);
        const one = await attach(first);

        first.setPixel({
            x: 1,
            y: 0,
            color: 0x123456,
            author: null,
            tag: null,
        });
        await first.flush();
        await one.close();

        const filename = (await only(dir))[0]!;
        const path = join(dir, filename);
        const good = (await stat(path)).size;

        // A chunk whose length prefix promises more than the file holds -
        // what a crash mid-write leaves behind.
        await appendFile(path, Buffer.from([0x00, 0x00, 0x10, 0x00, 0x01]));

        const second = makeCanvas(1, 1);
        const two = await attach(second);

        expect((await stat(path)).size).toBe(good);
        expect(second.getColor(1, 0)).toBe(0x123456);

        // And the file is still a valid recording once appended to.
        second.setPixel({
            x: 2,
            y: 0,
            color: 0x654321,
            author: null,
            tag: null,
        });
        await second.flush();
        await two.close();

        const decoded = await chunks(dir, filename);
        const last = decoded.at(-1)!;

        expect(last.delta).toBeTruthy();
        expect(last.delta!.changes![0]!.color).toBe(0x654321);
    });
});

describe("RecordingService.writeDelta", () => {
    test("collapses repeated paints of one pixel into a single change", async () => {
        /* This is what a delta *is*: the state of every changed pixel at flush
         * time, not a log of the placements that got it there. `changes` is a
         * Set of coordinates, so five repaints inside one syncTime window
         * leave one entry carrying only the final color.
         *
         * Anything counting placements from a recording is therefore counting
         * flush windows in which a pixel changed - see the heatmap. */
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        for (const color of [0xff0000, 0x00ff00, 0x0000ff, 0xffff00]) {
            canvas.setPixel({ x: 1, y: 1, color, author: 7n, tag: null });
        }
        canvas.setPixel({ x: 2, y: 1, color: 0x123456, author: 7n, tag: null });

        await canvas.flush();

        // A second window, touching (1, 1) once more.
        canvas.setPixel({ x: 1, y: 1, color: 0x000000, author: 7n, tag: null });
        await canvas.flush();

        const filename = recording.filename!;
        await recording.close();

        const deltas = (await chunks(dir, filename)).filter(
            (chunk) => chunk.delta,
        );

        expect(deltas).toHaveLength(2);

        // Five paints of (1, 1), but the first window records it once.
        const first = deltas[0]!.delta!.changes!;
        expect(first).toHaveLength(2);
        expect(first.find((c) => c.x === 1 && c.y === 1)!.color).toBe(0xffff00);

        const second = deltas[1]!.delta!.changes!;
        expect(second).toHaveLength(1);
        expect(second[0]!.color).toBe(0x000000);
    });
});

describe("RecordingService per-pixel offsets", () => {
    const PAINTED = new Date("2026-07-26T15:00:00.000Z");

    afterEach(() => setSystemTime());

    test("records each pixel's own placement time, not the flush", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        // Two placements ten seconds apart, flushed together.
        setSystemTime(PAINTED);
        canvas.setPixel({ x: 1, y: 0, color: 0xff0000, author: 7n, tag: null });

        setSystemTime(new Date(PAINTED.getTime() + 10_000));
        canvas.setPixel({ x: 2, y: 0, color: 0x00ff00, author: 7n, tag: null });

        setSystemTime(new Date(PAINTED.getTime() + 15_000));
        await canvas.flush();

        const filename = recording.filename!;
        await recording.close();

        const [delta] = (await chunks(dir, filename)).filter((c) => c.delta);
        const changes = delta!.delta!.changes!;

        // Offsets count back from the flush: 15s and 5s respectively.
        expect(changes.find((c) => c.x === 1)!.offset).toBe(15_000);
        expect(changes.find((c) => c.x === 2)!.offset).toBe(5_000);
    });

    test("recovers exact placement times through a replay", async () => {
        const first = makeCanvas(4, 4);
        const one = await attach(first);

        setSystemTime(PAINTED);
        first.setPixel({ x: 1, y: 0, color: 0xff0000, author: 7n, tag: null });

        setSystemTime(new Date(PAINTED.getTime() + 10_000));
        first.setPixel({ x: 2, y: 0, color: 0x00ff00, author: 7n, tag: null });

        setSystemTime(new Date(PAINTED.getTime() + 15_000));
        await first.flush();
        await one.close();

        setSystemTime();

        const second = makeCanvas(1, 1);
        await attach(second);

        /* Both were in one flush, so before offsets these came back sharing
         * the flush timestamp. */
        expect(second.getPixel(1, 0)!.placedAt).toBe(PAINTED.getTime());
        expect(second.getPixel(2, 0)!.placedAt).toBe(
            PAINTED.getTime() + 10_000,
        );
    });

    /**
     * Zero is a claim, not an absence: "exactly at the chunk's timestamp".
     *
     * Against a delta it says nothing the delta's own timestamp does not
     * already say, and it used to be dropped for that reason. It is written
     * now because a *snapshot* hands its timestamp down as a bound - "no later
     * than" - and an offset is the only thing that can sharpen that back to an
     * exact time for a pixel painted in the same millisecond.
     */
    test("writes a zero offset rather than dropping it", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        setSystemTime(PAINTED);
        canvas.setPixel({ x: 1, y: 0, color: 0xff0000, author: 7n, tag: null });
        await canvas.flush();

        const filename = recording.filename!;
        await recording.close();

        const [delta] = (await chunks(dir, filename)).filter((c) => c.delta);

        expect(delta!.delta!.changes![0]!.offset).toBe(0);
    });

    /* A clock that went backwards between the placement and the flush. An
     * offset counts back from the chunk, so there is no such offset to write. */
    test("omits the offset when the clock moved backwards", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        setSystemTime(new Date(PAINTED.getTime() + 5_000));
        canvas.setPixel({ x: 1, y: 0, color: 0xff0000, author: 7n, tag: null });

        setSystemTime(PAINTED);
        await canvas.flush();

        const filename = recording.filename!;
        await recording.close();

        const [delta] = (await chunks(dir, filename)).filter((c) => c.delta);

        expect(delta!.delta!.changes![0]!.offset).toBeNull();
    });
});

describe("RecordingService.recover placement times", () => {
    /* Non-zero on purpose: setSystemTime(new Date(0)) does not actually engage
     * Bun's fake clock. */
    const PAINTED = new Date("2026-07-26T15:00:00.000Z");
    const REPAINTED = new Date("2026-07-26T18:30:00.000Z");

    afterEach(() => setSystemTime());

    test("stamps a replayed pixel with its delta's timestamp", async () => {
        setSystemTime(PAINTED);

        const first = makeCanvas(4, 3);
        const one = await attach(first);

        first.setPixel({ x: 1, y: 1, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();
        await one.close();

        setSystemTime();

        const second = makeCanvas(1, 1);
        await attach(second);

        expect(second.getPixel(1, 1)!.placedAt).toBe(PAINTED.getTime());
    });

    test("carries an exact placement time through a resize keyframe", async () => {
        setSystemTime(PAINTED);

        const first = makeCanvas(4, 3);
        const one = await attach(first);

        first.setPixel({ x: 1, y: 1, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();

        setSystemTime(REPAINTED);
        /* Anchored so the canvas grows *around* the artwork - which used to
         * mean the pixel changed address, and now means only that the canvas'
         * corner did. (1, 1) is still (1, 1) on both sides. */
        first.resize(8, 6, "bottom-right");
        await one.writeResize();
        await one.close();

        setSystemTime();

        const second = makeCanvas(1, 1);
        await attach(second);

        expect(second.width).toBe(8);
        expect(second.getPixel(1, 1)!.author).toBe(9n);

        /* A keyframe restates the whole canvas, so without per-pixel offsets
         * on it every pixel of a season came back bounded by whenever the
         * expansion happened - a whole season's history flattened onto one
         * instant. The offset it now carries counts back to the real one. */
        expect(second.getPixel(1, 1)!.placedAt).toBe(PAINTED.getTime());
        expect(placementTime(second.getPixel(1, 1)!.placedAt)).toEqual({
            at: PAINTED.getTime(),
            exact: true,
        });
    });

    /**
     * A resize does not touch placement times, because it does not touch
     * pixels.
     *
     * It used to. A resize keyframe restated the whole canvas, and every pixel
     * it could not give an exact time to came back bounded by the moment of
     * the expansion instead - so an expansion quietly rewrote part of the
     * season's history as "no later than now". Offsets on keyframe pixels were
     * added to reduce that; carrying no pixels removes it.
     */
    test("an expansion leaves every placement time exactly as it was", async () => {
        setSystemTime(PAINTED);

        const first = makeCanvas(4, 3);
        const one = await attach(first);

        first.setPixel({ x: 1, y: 1, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();

        setSystemTime(REPAINTED);
        first.resize(8, 6, "bottom-right");
        await one.writeResize();
        await one.close();

        setSystemTime();

        const second = makeCanvas(1, 1);
        await attach(second);

        expect(second.getPixel(1, 1)!.author).toBe(9n);
        expect(placementTime(second.getPixel(1, 1)!.placedAt)).toEqual({
            at: PAINTED.getTime(),
            exact: true,
        });
    });

    test("a delta after an expansion puts the time back", async () => {
        setSystemTime(PAINTED);

        const first = makeCanvas(4, 3);
        const one = await attach(first);

        first.setPixel({ x: 1, y: 1, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();

        first.resize(8, 6, "bottom-right");
        await one.writeResize();

        setSystemTime(REPAINTED);
        first.setPixel({ x: 1, y: 1, color: 0x00ff00, author: 4n, tag: null });
        await first.flush();
        await one.close();

        setSystemTime();

        const second = makeCanvas(1, 1);
        await attach(second);

        expect(second.getPixel(1, 1)!.author).toBe(4n);
        expect(second.getPixel(1, 1)!.placedAt).toBe(REPAINTED.getTime());
    });
});

describe("RecordingService snapshots", () => {
    /* Non-zero on purpose: setSystemTime(new Date(0)) does not engage Bun's
     * fake clock. */
    const AT = new Date("2026-07-26T15:00:00.000Z");

    afterEach(() => setSystemTime());

    const withSnapshots = async (ms: number, run: () => Promise<void>) => {
        const previous = config.recording.snapshotMs;
        config.recording.snapshotMs = ms;
        setSystemTime(AT);

        try {
            await run();
        } finally {
            config.recording.snapshotMs = previous;
            setSystemTime();
        }
    };

    /** Moves the clock on, so the next flush is past the snapshot interval. */
    const later = (seconds: number) =>
        setSystemTime(new Date(AT.getTime() + seconds * 1000));

    /**
     * The whole point: a restart replays what came after the snapshot instead
     * of the season from byte 0. Boot costs about a second per 620,000
     * placements (BENCHMARKS §1), and this is what bounds it.
     */
    test("recovers the canvas without replaying what came before", async () => {
        await withSnapshots(1, async () => {
            const first = makeCanvas(4, 4);
            const one = await attach(first);

            first.setPixel({
                x: 1,
                y: 1,
                color: 0xff0000,
                author: 9n,
                tag: null,
            });
            await first.flush();

            // Past the interval, so this flush leaves a snapshot behind.
            later(60);
            first.setPixel({
                x: 2,
                y: 2,
                color: 0x00ff00,
                author: 8n,
                tag: null,
            });
            await first.flush();

            later(120);
            first.setPixel({
                x: 3,
                y: 3,
                color: 0x0000ff,
                author: 7n,
                tag: null,
            });
            await first.flush();
            await one.close();

            expect((await only(dir, ".mltn.recover")).length).toBe(1);

            const second = makeCanvas(1, 1);
            await attach(second);

            // Everything, whichever side of the snapshot it was written.
            expect(second.getColor(1, 1)).toBe(0xff0000);
            expect(second.getColor(2, 2)).toBe(0x00ff00);
            expect(second.getColor(3, 3)).toBe(0x0000ff);
            expect(second.getPixel(1, 1)!.author).toBe(9n);
        });
    });

    /* A snapshot is a cache, so every doubt about it costs a full replay and
     * nothing else. That asymmetry is what makes it safe to have at all. */
    test("falls back to a full replay when the snapshot is unusable", async () => {
        await withSnapshots(1, async () => {
            const first = makeCanvas(4, 4);
            const one = await attach(first);

            first.setPixel({
                x: 1,
                y: 1,
                color: 0xff0000,
                author: 9n,
                tag: null,
            });
            await first.flush();

            later(60);
            first.setPixel({
                x: 2,
                y: 2,
                color: 0x00ff00,
                author: 8n,
                tag: null,
            });
            await first.flush();
            await one.close();

            const [snapshot] = await only(dir, ".mltn.recover");
            await writeFile(
                join(dir, snapshot!),
                Buffer.from("not a snapshot"),
            );

            const second = makeCanvas(1, 1);
            await attach(second);

            expect(second.getColor(1, 1)).toBe(0xff0000);
            expect(second.getColor(2, 2)).toBe(0x00ff00);
        });
    });

    /* The counter the footer carries is rebuilt by replaying every delta, so a
     * reader that skips some has to be handed what they came to - or the
     * season under-reports itself by however much the snapshot covered. */
    test("carries the placement count across the part it skipped", async () => {
        await withSnapshots(1, async () => {
            const first = makeCanvas(4, 4);
            const one = await attach(first);

            let at = 0;
            for (const [x, y] of [
                [0, 0],
                [1, 0],
                [2, 0],
            ] as const) {
                later((at += 60));
                first.setPixel({
                    x,
                    y,
                    color: 0x112233,
                    author: 9n,
                    tag: null,
                });
                await first.flush();
            }
            await one.close();

            const second = makeCanvas(1, 1);
            const two = await attach(second);

            const filename = two.filename!;
            await two.finalize();

            const footer = (await chunks(dir, filename)).at(-1)!.footer!;

            expect(footer.totalPixelsPlaced!.toString()).toBe("3");
        });
    });

    /**
     * The ceiling that made this worth doing.
     *
     * A snapshot used to borrow the delta's encoding - an offset back from the
     * chunk, `uint32`, so ~49.7 days. A delta spans one flush window and never
     * comes close; a snapshot restates the whole canvas, so its offsets span
     * the season, and anything older than that lost its exact time. It stores
     * times absolutely now, which has no ceiling and nothing to reconstruct.
     */
    test("keeps an exact time past the old offset ceiling", async () => {
        await withSnapshots(1, async () => {
            const DAY = 86_400_000;
            const ancient = AT.getTime() - 80 * DAY;

            const first = makeCanvas(4, 4);
            const one = await attach(first);

            first.setPixel(
                { x: 1, y: 1, color: 0xff0000, author: 9n, tag: null },
                ancient,
            );
            await first.flush();

            later(60);
            first.setPixel({
                x: 2,
                y: 2,
                color: 0x00ff00,
                author: 8n,
                tag: null,
            });
            await first.flush();
            await one.close();

            const second = makeCanvas(1, 1);
            await attach(second);

            expect(placementTime(second.getPixel(1, 1)!.placedAt)).toEqual({
                at: ancient,
                exact: true,
            });
        });
    });

    test("writes none at all when the interval is zero", async () => {
        await withSnapshots(0, async () => {
            const canvas = makeCanvas(4, 4);
            const recording = await attach(canvas);

            later(600);
            canvas.setPixel({
                x: 1,
                y: 1,
                color: 0xff0000,
                author: 9n,
                tag: null,
            });
            await canvas.flush();
            await recording.close();

            expect(await only(dir, ".mltn.recover")).toEqual([]);
        });
    });
});

describe("RecordingService.finalize", () => {
    test("seals the file with a footer nothing follows", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        canvas.setPixel({ x: 1, y: 0, color: 0xff0000, author: 7n, tag: null });
        canvas.setPixel({ x: 2, y: 0, color: 0x00ff00, author: 7n, tag: null });
        await canvas.flush();

        canvas.setPixel({ x: 1, y: 0, color: 0x0000ff, author: 7n, tag: null });
        await canvas.flush();

        const filename = recording.filename!;
        await recording.finalize();

        const decoded = await chunks(dir, filename);
        const footer = decoded.at(-1)!.footer!;

        expect(footer).toBeTruthy();
        // Three pixel changes across two deltas; the keyframe adds nothing.
        expect(footer.totalPixelsPlaced!.toString()).toBe("3");
        expect(footer.canvasChecksum!.toString()).toBe(
            canvas.checksum().toString(),
        );

        // Exactly one, and last - that is the whole contract of the marker.
        expect(decoded.filter((chunk) => chunk.footer)).toHaveLength(1);
    });

    test("close() leaves no footer, so a restart can carry on", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        const filename = recording.filename!;
        await recording.close();

        const decoded = await chunks(dir, filename);

        expect(decoded.some((chunk) => chunk.footer)).toBe(false);
    });
});

describe("RecordingService.recover sealed recordings", () => {
    test("replays a sealed file but never appends to it", async () => {
        const first = makeCanvas(4, 3);
        const one = await attach(first);

        first.setPixel({ x: 1, y: 1, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();

        const filename = one.filename!;
        await one.finalize();

        const sealed = (await stat(join(dir, filename))).size;

        /* A restart between seasons. The finished artwork has to come back -
         * it is what keeps being served - but the file it came from is done. */
        const second = makeCanvas(1, 1);
        const two = await attach(second);

        expect(second.width).toBe(4);
        expect(second.getColor(1, 1)).toBe(0x0000ff);

        // No second file invented, and the sealed one untouched.
        expect(await only(dir)).toEqual([filename]);
        expect(two.filename).toBeNull();

        second.setPixel({
            x: 2,
            y: 1,
            color: 0x123456,
            author: null,
            tag: null,
        });
        await second.flush();

        expect((await stat(join(dir, filename))).size).toBe(sealed);
    });

    test("the next season rolls a fresh file over the sealed one", async () => {
        const first = makeCanvas(4, 3);
        const one = await attach(first);
        await one.finalize();

        const second = makeCanvas(1, 1);
        const two = await attach(second);

        await two.roll(meta({ gameId: 2n, name: "Season 2" }));

        expect(await only(dir)).toHaveLength(2);
        expect(two.filename).not.toBeNull();
    });
});

describe("RecordingService canvas corner", () => {
    test("survives a restart, so a coordinate keeps meaning one pixel", async () => {
        const first = makeCanvas(4, 4);
        const one = await attach(first);

        first.setPixel({
            x: 0,
            y: 0,
            color: 0x00ff00,
            author: null,
            tag: null,
        });
        await first.flush();

        /* Grows away from the artwork, so the canvas now reaches four pixels
         * further up and to the left than the season started. */
        first.resize(8, 8, "bottom-right");
        await one.writeResize();
        await one.close();

        const second = makeCanvas(1, 1);
        await attach(second);

        expect(second.width).toBe(8);
        expect(second.minX).toBe(-4);
        expect(second.minY).toBe(-4);

        /* The pixel did not move, and neither did its name - which is the
         * whole property, and the one a stencil or a permalink relies on.
         * Nothing but the keyframe's corner could have said so: the pixel at
         * (0, 0) is the only one in the file, and it sits four columns into a
         * canvas whose keyframe skipped every white pixel around it. */
        expect(second.getColor(0, 0)).toBe(0x00ff00);
        expect(first.checksum()).toBe(second.checksum());
    });

    test("a recording with no resize keeps the corner on the origin", async () => {
        const first = makeCanvas(4, 4);
        const one = await attach(first);

        first.setPixel({
            x: 3,
            y: 0,
            color: 0x00ff00,
            author: null,
            tag: null,
        });
        await first.flush();
        await one.close();

        const second = makeCanvas(1, 1);
        await attach(second);

        expect(second.minX).toBe(0);
        expect(second.minY).toBe(0);
    });

    test("a cut can take the corner past where the season started", async () => {
        const first = makeCanvas(8, 8);
        const one = await attach(first);

        first.setPixel({
            x: 4,
            y: 4,
            color: 0x00ff00,
            author: null,
            tag: null,
        });
        await first.flush();

        /* Keeping the bottom-right quadrant throws away the origin itself.
         * This used to be refused outright, because the corner went out as an
         * unsigned number and had nowhere to put the answer. */
        first.contract(4, 4, "bottom-right");
        await one.writeResize();
        await one.close();

        const second = makeCanvas(1, 1);
        await attach(second);

        expect(second.minX).toBe(4);
        expect(second.minY).toBe(4);
        expect(second.getColor(4, 4)).toBe(0x00ff00);
        expect(second.contains(0, 0)).toBe(false);
    });
});
