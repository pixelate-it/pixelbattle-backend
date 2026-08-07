import {
    afterEach,
    beforeEach,
    describe,
    expect,
    setSystemTime,
    test,
} from "bun:test";
import { appendFile, mkdtemp, readFile, rm, stat } from "fs/promises";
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

async function only(dir: string) {
    const { readdir } = await import("fs/promises");
    return (await readdir(dir)).filter((name) => name.endsWith(".mltn")).sort();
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
    test("opens with a header followed by a sized keyframe", async () => {
        const canvas = makeCanvas(4, 3);
        const recording = await attach(canvas);

        await recording.close();

        const [header, keyframe, ...rest] = await chunks(
            dir,
            (await only(dir))[0]!,
        );

        // molten's format.ReadHeader refuses anything else.
        expect(header!.header).toBeTruthy();
        expect(header!.header!.name).toBe("Season 1");
        expect(header!.header!.gameId!.toString()).toBe("1");
        /* Nothing parses by this, but it is what `molten info` reports and how
         * anyone tells a frozen-spec recording from a pre-v5 one. */
        expect(header!.header!.version).toBe(5);
        /* The size lives on the keyframe and nowhere else. Header.width and
         * Header.height are reserved field numbers now, so there is not even a
         * property to assert against - which is the point of retiring them. */
        expect("width" in header!.header!).toBe(false);

        expect(keyframe!.keyframe).toBeTruthy();
        expect(keyframe!.keyframe!.width).toBe(4);
        expect(keyframe!.keyframe!.height).toBe(3);
        expect(rest).toHaveLength(0);
    });

    test("records a resize as a sized keyframe carrying the canvas", async () => {
        const canvas = makeCanvas(2, 2);
        const recording = await attach(canvas);

        canvas.setPixel({ id: 0, color: 0x00ff00, author: 7n, tag: null });
        await canvas.flush();

        canvas.resize(4, 4, "top-left");
        await recording.writeResize();
        await recording.close();

        const decoded = await chunks(dir, (await only(dir))[0]!);
        const sized = decoded.filter((chunk) => chunk.keyframe?.width != null);

        // The opening keyframe plus exactly one for the resize - molten cuts a
        // new video segment for each, so a spurious one is visible damage.
        expect(sized).toHaveLength(2);
        expect(sized[1]!.keyframe!.width).toBe(4);
        expect(sized[1]!.keyframe!.pixels).toHaveLength(1);
        expect(sized[1]!.keyframe!.pixels![0]!.color).toBe(0x00ff00);
    });
});

describe("RecordingService.recover", () => {
    test("replays its own recording and keeps appending to it", async () => {
        const first = makeCanvas(4, 3);
        const one = await attach(first);

        first.setPixel({ id: 5, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();
        await one.close();

        const second = makeCanvas(1, 1);
        await attach(second);

        expect(await only(dir)).toHaveLength(1);
        expect(second.width).toBe(4);
        expect(second.height).toBe(3);
        expect(second.getColor(5)).toBe(0x0000ff);
        expect(second.getPixel(5)!.author).toBe(9n);
    });

    test("starts a new file rather than adopting another game's recording", async () => {
        const first = makeCanvas(4, 3);
        const one = await attach(first);

        first.setPixel({ id: 5, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();
        await one.close();

        // A database reset or restore leaves the old season's file behind.
        const second = makeCanvas(2, 2);
        await attach(second, { gameId: 999n, name: "Season 2" });

        expect(await only(dir)).toHaveLength(2);
        // Nothing of the foreign season leaked into the new canvas.
        expect(second.width).toBe(2);
        expect(second.getColor(0)).toBe(0xffffff);
    });

    test("truncates a half-written tail so appends stay reachable", async () => {
        const first = makeCanvas(4, 3);
        const one = await attach(first);

        first.setPixel({ id: 1, color: 0x123456, author: null, tag: null });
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
        expect(second.getColor(1)).toBe(0x123456);

        // And the file is still a valid recording once appended to.
        second.setPixel({ id: 2, color: 0x654321, author: null, tag: null });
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
         * Set of ids, so five repaints inside one syncTime window leave one
         * entry carrying only the final color.
         *
         * Anything counting placements from a recording is therefore counting
         * flush windows in which a pixel changed - see the heatmap. */
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        for (const color of [0xff0000, 0x00ff00, 0x0000ff, 0xffff00]) {
            canvas.setPixel({ id: 5, color, author: 7n, tag: null });
        }
        canvas.setPixel({ id: 6, color: 0x123456, author: 7n, tag: null });

        await canvas.flush();

        // A second window, touching pixel 5 once more.
        canvas.setPixel({ id: 5, color: 0x000000, author: 7n, tag: null });
        await canvas.flush();

        const filename = recording.filename!;
        await recording.close();

        const deltas = (await chunks(dir, filename)).filter(
            (chunk) => chunk.delta,
        );

        expect(deltas).toHaveLength(2);

        // Five paints of pixel 5, but the first window records it once.
        const first = deltas[0]!.delta!.changes!;
        expect(first).toHaveLength(2);
        expect(first.find((c) => c.id === 5)!.color).toBe(0xffff00);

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
        canvas.setPixel({ id: 1, color: 0xff0000, author: 7n, tag: null });

        setSystemTime(new Date(PAINTED.getTime() + 10_000));
        canvas.setPixel({ id: 2, color: 0x00ff00, author: 7n, tag: null });

        setSystemTime(new Date(PAINTED.getTime() + 15_000));
        await canvas.flush();

        const filename = recording.filename!;
        await recording.close();

        const [delta] = (await chunks(dir, filename)).filter((c) => c.delta);
        const changes = delta!.delta!.changes!;

        // Offsets count back from the flush: 15s and 5s respectively.
        expect(changes.find((c) => c.id === 1)!.offset).toBe(15_000);
        expect(changes.find((c) => c.id === 2)!.offset).toBe(5_000);
    });

    test("recovers exact placement times through a replay", async () => {
        const first = makeCanvas(4, 4);
        const one = await attach(first);

        setSystemTime(PAINTED);
        first.setPixel({ id: 1, color: 0xff0000, author: 7n, tag: null });

        setSystemTime(new Date(PAINTED.getTime() + 10_000));
        first.setPixel({ id: 2, color: 0x00ff00, author: 7n, tag: null });

        setSystemTime(new Date(PAINTED.getTime() + 15_000));
        await first.flush();
        await one.close();

        setSystemTime();

        const second = makeCanvas(1, 1);
        await attach(second);

        /* Both were in one flush, so before offsets these came back sharing
         * the flush timestamp. */
        expect(second.getPixel(1)!.placedAt).toBe(PAINTED.getTime());
        expect(second.getPixel(2)!.placedAt).toBe(PAINTED.getTime() + 10_000);
    });

    test("omits the offset when it would say nothing", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        setSystemTime(PAINTED);
        // Placed and flushed at the same instant - the chunk timestamp says it.
        canvas.setPixel({ id: 1, color: 0xff0000, author: 7n, tag: null });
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

        first.setPixel({ id: 5, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();
        await one.close();

        setSystemTime();

        const second = makeCanvas(1, 1);
        await attach(second);

        expect(second.getPixel(5)!.placedAt).toBe(PAINTED.getTime());
    });

    test("carries an exact placement time through a resize keyframe", async () => {
        setSystemTime(PAINTED);

        const first = makeCanvas(4, 3);
        const one = await attach(first);

        first.setPixel({ id: 5, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();

        setSystemTime(REPAINTED);
        first.resize(8, 6, "top-left");
        await one.writeResize();
        await one.close();

        setSystemTime();

        const second = makeCanvas(1, 1);
        await attach(second);

        // (1, 1) of the old 4x3 canvas, anchored top-left into 8x6.
        const id = second.startPoint({ x: 1, y: 1 });

        expect(second.width).toBe(8);
        expect(second.getPixel(id)!.author).toBe(9n);

        /* A keyframe restates the whole canvas, so without per-pixel offsets
         * on it every pixel of a season came back bounded by whenever the
         * expansion happened - a whole season's history flattened onto one
         * instant. The offset it now carries counts back to the real one. */
        expect(second.getPixel(id)!.placedAt).toBe(PAINTED.getTime());
        expect(placementTime(second.getPixel(id)!.placedAt)).toEqual({
            at: PAINTED.getTime(),
            exact: true,
        });
    });

    test("bounds a keyframe pixel that had no exact time to offer", async () => {
        setSystemTime(PAINTED);

        const first = makeCanvas(4, 3);
        const one = await attach(first);

        /* What a pixel recovered from an *earlier* keyframe looks like: known
         * to exist, not known when. An offset says "exactly this long ago" and
         * cannot express that, so the keyframe falls back to its own timestamp
         * as a fresh bound. */
        first.setPixel({ id: 5, color: 0x0000ff, author: 9n, tag: null }, null);
        await first.flush();

        setSystemTime(REPAINTED);
        first.resize(8, 6, "top-left");
        await one.writeResize();
        await one.close();

        setSystemTime();

        const second = makeCanvas(1, 1);
        await attach(second);

        const id = second.startPoint({ x: 1, y: 1 });

        expect(second.getPixel(id)!.author).toBe(9n);
        expect(placementTime(second.getPixel(id)!.placedAt)).toEqual({
            at: REPAINTED.getTime(),
            exact: false,
        });
    });

    test("a delta after an expansion puts the time back", async () => {
        setSystemTime(PAINTED);

        const first = makeCanvas(4, 3);
        const one = await attach(first);

        first.setPixel({ id: 5, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();

        first.resize(8, 6, "top-left");
        await one.writeResize();

        const id = first.startPoint({ x: 1, y: 1 });

        setSystemTime(REPAINTED);
        first.setPixel({ id, color: 0x00ff00, author: 4n, tag: null });
        await first.flush();
        await one.close();

        setSystemTime();

        const second = makeCanvas(1, 1);
        await attach(second);

        expect(second.getPixel(id)!.author).toBe(4n);
        expect(second.getPixel(id)!.placedAt).toBe(REPAINTED.getTime());
    });
});

describe("RecordingService.finalize", () => {
    test("seals the file with a footer nothing follows", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        canvas.setPixel({ id: 1, color: 0xff0000, author: 7n, tag: null });
        canvas.setPixel({ id: 2, color: 0x00ff00, author: 7n, tag: null });
        await canvas.flush();

        canvas.setPixel({ id: 1, color: 0x0000ff, author: 7n, tag: null });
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

        first.setPixel({ id: 5, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();

        const filename = one.filename!;
        await one.finalize();

        const sealed = (await stat(join(dir, filename))).size;

        /* A restart between seasons. The finished artwork has to come back -
         * it is what keeps being served - but the file it came from is done. */
        const second = makeCanvas(1, 1);
        const two = await attach(second);

        expect(second.width).toBe(4);
        expect(second.getColor(5)).toBe(0x0000ff);

        // No second file invented, and the sealed one untouched.
        expect(await only(dir)).toEqual([filename]);
        expect(two.filename).toBeNull();

        second.setPixel({ id: 6, color: 0x123456, author: null, tag: null });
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

describe("RecordingService canonical origin", () => {
    test("survives a restart, so canonical coordinates keep meaning one thing", async () => {
        const first = makeCanvas(4, 4);
        const one = await attach(first);

        first.setPixel({ id: 0, color: 0x00ff00, author: null, tag: null });
        await first.flush();

        first.resize(8, 8, "bottom-right");
        await one.writeResize();
        await one.close();

        const second = makeCanvas(1, 1);
        await attach(second);

        expect(second.width).toBe(8);
        expect(second.originX).toBe(4);
        expect(second.originY).toBe(4);

        /* Same physical pixel, same canonical address, either side of a
         * process boundary - which is what a stencil or a permalink relies on.
         */
        expect(second.toCanonical({ x: 4, y: 4 })).toEqual({ x: 0, y: 0 });
        expect(first.checksum()).toBe(second.checksum());
    });

    test("a recording with no resize keeps the origin at zero", async () => {
        const first = makeCanvas(4, 4);
        const one = await attach(first);

        first.setPixel({ id: 3, color: 0x00ff00, author: null, tag: null });
        await first.flush();
        await one.close();

        const second = makeCanvas(1, 1);
        await attach(second);

        expect(second.originX).toBe(0);
        expect(second.originY).toBe(0);
    });
});
