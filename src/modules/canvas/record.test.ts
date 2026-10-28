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
    chmod,
    mkdtemp,
    readdir,
    readFile,
    rm,
    stat,
    truncate,
    writeFile,
} from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { FastifyBaseLogger } from "fastify";
import { RecordingChunk, RecoverChunk } from "@proto";
import { config } from "@core/config";
import { CanvasService } from "./service";
import { RecordingService, type RecordingMeta } from "./record";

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
    created.push(recording);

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

/** Byte offset just past each length-prefixed chunk, in file order. */
function frameEnds(buffer: Buffer) {
    const ends: number[] = [];
    let offset = 0;

    while (offset + 4 <= buffer.length) {
        offset += 4 + buffer.readUInt32BE(offset);
        ends.push(offset);
    }

    return ends;
}

/**
 * Rewrites the first `point` or `resize` chunk of a `.recover` file, leaving
 * every other chunk's bytes untouched - so a test can break exactly one field
 * of an otherwise-real snapshot instead of hand-rolling one from scratch.
 */
async function patchSnapshotChunk<K extends "point" | "resize">(
    path: string,
    field: K,
    patch: (value: NonNullable<RecoverChunk[K]>) => Record<string, unknown>,
) {
    const buffer = await readFile(path);
    const frames: Buffer[] = [];

    let offset = 0;
    let patched = false;

    while (offset + 4 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const body = buffer.subarray(offset + 4, offset + 4 + length);
        const chunk = RecoverChunk.decode(body);
        const value = chunk[field];

        if (value && !patched) {
            const encoded = RecoverChunk.encode({
                [field]: { ...value, ...patch(value as never) },
            } as RecoverChunk).finish();

            const frame = Buffer.allocUnsafe(4 + encoded.byteLength);
            frame.writeUInt32BE(encoded.byteLength);
            frame.set(encoded, 4);
            frames.push(frame);
            patched = true;
        } else {
            frames.push(
                Buffer.from(buffer.subarray(offset, offset + 4 + length)),
            );
        }

        offset += 4 + length;
    }

    await writeFile(path, Buffer.concat(frames));
}

/**
 * Rewrites the first `resize` chunk of a `.mltn` recording, leaving every
 * other chunk's bytes untouched - the main-file counterpart of
 * `patchSnapshotChunk` above, for corrupting the window a replay actually
 * applies rather than a cache beside it.
 */
async function patchRecordingResize(
    path: string,
    patch: (
        resize: NonNullable<RecordingChunk["resize"]>,
    ) => Record<string, unknown>,
) {
    const buffer = await readFile(path);
    const frames: Buffer[] = [];

    let offset = 0;
    let patched = false;

    while (offset + 4 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const body = buffer.subarray(offset + 4, offset + 4 + length);
        const chunk = RecordingChunk.decode(body);

        if (chunk.resize && !patched) {
            const encoded = RecordingChunk.encode({
                timestamp: chunk.timestamp,
                resize: { ...chunk.resize, ...patch(chunk.resize) },
            }).finish();

            const frame = Buffer.allocUnsafe(4 + encoded.byteLength);
            frame.writeUInt32BE(encoded.byteLength);
            frame.set(encoded, 4);
            frames.push(frame);
            patched = true;
        } else {
            frames.push(
                Buffer.from(buffer.subarray(offset, offset + 4 + length)),
            );
        }

        offset += 4 + length;
    }

    await writeFile(path, Buffer.concat(frames));
}

let dir: string;
let previousDir: string;

// Every RecordingService `attach()` opens, so afterEach can close whichever
// file handle it currently holds - a test only closes the ones its
// assertions care about, and Bun 1.4 turns a FileHandle collected by the GC
// still open into a hard error rather than a swallowed deprecation warning.
let created: RecordingService[];

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pixelbattle-record-"));

    // config.recording.dir is read at call time, so pointing it at a scratch
    // directory is enough to keep the suite off the real recordings.
    previousDir = config.recording.dir;
    config.recording.dir = dir;

    created = [];
});

afterEach(async () => {
    await Promise.all(created.map((recording) => recording.close()));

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
        expect(header!.header!.version).toBe(11);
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
        const at = bytes.indexOf(Buffer.from([0x08, 11]));

        expect(at).toBeGreaterThan(-1);
        bytes[at + 1] = 10;
        await writeFile(path, bytes);

        const second = makeCanvas(2, 2);
        await attach(second);

        // Rolled a fresh recording instead of replaying the old one.
        expect(await only(dir)).toHaveLength(2);
        expect(second.width).toBe(2);
        expect(second.getColor(1, 1)).toBe(0xffffff);
    });

    /*
     * `reframe()` refuses a corner that would put some pixel outside what
     * `pack` can round-trip - see canvas.test.ts. Before that guard existed,
     * a resize chunk this corrupted would reframe the canvas onto the bad
     * window without complaint, and only crash - uncaught, taking the whole
     * boot down with it - on whichever delta pixel happened to land in it.
     * Rejected here instead, the same as an unknown version or a foreign
     * game id: a bit flip or a mismatched restore, never anything the live
     * game can produce.
     */
    test("rejects a recording whose window puts a coordinate outside the packable range", async () => {
        const first = makeCanvas(4, 3);
        const one = await attach(first);

        first.setPixel({ x: 1, y: 1, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();
        await one.close();

        const filename = (await only(dir))[0]!;
        const path = join(dir, filename);

        await patchRecordingResize(path, () => ({ minX: 1_000_000 }));

        const second = makeCanvas(2, 2);
        await attach(second);

        // Rolled a fresh recording instead of replaying the corrupt window.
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

    /**
     * The one entry path that used to walk straight past the version and
     * game-id gates.
     *
     * `recover()`'s first pass stops at the header, because nothing about a file
     * should be acted on before it has said who it is. A first chunk that
     * decodes cleanly but is *not* a header used to fall through on a bare
     * `break` - with `version` still undefined and the game-id check never
     * reached - and the second pass then replayed the whole file from byte 0.
     * So the one file shape these gates exist for was the one shape that
     * bypassed them: a season whose opening header was lost, or a previous
     * season's recording left behind by a database restore, replayed against
     * whatever FORMAT_VERSION means today. molten's own `ReadHeader` refuses
     * such a file.
     */
    test("refuses a recording whose first chunk is not a header", async () => {
        const first = makeCanvas(4, 3);
        const one = await attach(first);

        first.setPixel({ x: 1, y: 1, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();
        await one.close();

        // Cut the header off, leaving the opening Resize as the first chunk -
        // every remaining byte is a real, decodable chunk.
        const filename = (await only(dir))[0]!;
        const path = join(dir, filename);
        const buffer = await readFile(path);
        const headerEnd = 4 + buffer.readUInt32BE(0);

        await writeFile(path, buffer.subarray(headerEnd));

        const second = makeCanvas(2, 2);
        await attach(second);

        // Rolled a fresh recording rather than replaying an unvouched-for one.
        expect(await only(dir)).toHaveLength(2);
        expect(second.width).toBe(2);
        expect(second.getColor(1, 1)).toBe(0xffffff);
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

    /**
     * `write()` can succeed and leave data only in the page cache, with
     * datasync the point that discovers it never reached disk. By then the
     * chunk is already physically in the file - a caller who retries the
     * same pixels on the strength of a thrown `flush()` would write them a
     * second time, since the first delta can't be un-written.
     */
    test("a failed fsync does not re-queue the delta for a duplicate write", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        canvas.setPixel({ x: 1, y: 1, color: 0xff0000, author: 7n, tag: null });

        const file = (
            recording as unknown as { file: { datasync(): Promise<void> } }
        ).file;
        const realDatasync = file.datasync.bind(file);
        // Only this one call fails - close() in afterEach needs a working
        // fsync, and the point of the test is a single bad write, not a
        // permanently broken file handle.
        file.datasync = () => {
            file.datasync = realDatasync;
            return Promise.reject(new Error("no space left on device"));
        };

        // Only the fsync failed - the delta itself is written, so flush()
        // must not throw or put the ids back for a retry.
        await canvas.flush();
        expect(canvas["changes"].size).toBe(0);

        canvas.setPixel({ x: 2, y: 2, color: 0x00ff00, author: 7n, tag: null });
        await canvas.flush();

        const filename = recording.filename!;
        const placed = (recording as unknown as { totalPixelsPlaced: number })
            .totalPixelsPlaced;
        await recording.close();

        const deltas = (await chunks(dir, filename)).filter(
            (chunk) => chunk.delta,
        );

        // One delta per flush - (1, 1) never comes back a second time.
        expect(deltas).toHaveLength(2);
        expect(deltas[0]!.delta!.changes).toHaveLength(1);
        expect(deltas[0]!.delta!.changes![0]!.x).toBe(1);
        expect(deltas[1]!.delta!.changes).toHaveLength(1);
        expect(deltas[1]!.delta!.changes![0]!.x).toBe(2);
        expect(placed).toBe(2);
    });
});

describe("RecordingService window repair", () => {
    /* A resize whose chunk failed to land leaves the canvas on a window the
     * file never declared, and a repeat expansion at the same size is a no-op
     * that would not write it either. The next delta has to pay the debt. */
    test("a resize that failed to write is written before the next delta", async () => {
        const canvas = makeCanvas(2, 2);
        const recording = await attach(canvas);

        canvas.resize(4, 4, "bottom-right");

        const file = (
            recording as unknown as {
                file: { write(...args: unknown[]): Promise<unknown> };
            }
        ).file;
        const realWrite = file.write.bind(file);
        file.write = () => {
            file.write = realWrite;
            return Promise.reject(new Error("input/output error"));
        };

        await expect(recording.writeResize()).rejects.toThrow();

        canvas.setPixel({
            x: -1,
            y: -1,
            color: 0xff0000,
            author: 7n,
            tag: null,
        });
        await canvas.flush();

        const filename = recording.filename!;
        await recording.close();

        const decoded = await chunks(dir, filename);
        const kinds = decoded.map((chunk) =>
            chunk.resize ? "resize" : chunk.delta ? "delta" : "other",
        );

        // Header, opening window, then the repaired window ahead of the delta.
        expect(kinds.slice(-2)).toEqual(["resize", "delta"]);
        expect(decoded.at(-2)!.resize!.width).toBe(4);
        expect(decoded.at(-2)!.resize!.minX).toBe(-2);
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
     * Zero is the flush instant, and the only thing an undated pixel can say.
     *
     * The field lost its presence bit at format v11, so there is no longer an
     * "absent" to tell it apart from - which is the point: with keyframes gone
     * nothing hands a timestamp down as a bound, so the two named the same
     * moment anyway.
     */
    test("reads a zero offset as the chunk's own timestamp", async () => {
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
     * offset counts back from the chunk, so there is no such offset to write -
     * the pixel falls back to the flush, which it was certainly on the canvas
     * by. */
    test("falls back to the flush when the clock moved backwards", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        setSystemTime(new Date(PAINTED.getTime() + 5_000));
        canvas.setPixel({ x: 1, y: 0, color: 0xff0000, author: 7n, tag: null });

        setSystemTime(PAINTED);
        await canvas.flush();

        const filename = recording.filename!;
        await recording.close();

        const [delta] = (await chunks(dir, filename)).filter((c) => c.delta);

        expect(delta!.delta!.changes![0]!.offset).toBe(0);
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

    test("carries a placement time through a resize", async () => {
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

        /* A resize used to restate the whole canvas, which flattened a
         * season's history onto the moment of the expansion. It carries no
         * pixels at all now, so there is nothing to flatten. */
        expect(second.getPixel(1, 1)!.placedAt).toBe(PAINTED.getTime());
    });

    /**
     * A resize does not touch placement times, because it does not touch
     * pixels.
     *
     * It used to. A resize keyframe restated the whole canvas, and every pixel
     * it could not date came back bounded by the moment of the expansion
     * instead - so an expansion quietly rewrote part of the season's history
     * as "no later than now". Offsets on keyframe pixels reduced that;
     * carrying no pixels removed it, and with it the last bound in the format.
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
        expect(second.getPixel(1, 1)!.placedAt).toBe(PAINTED.getTime());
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

    /* `setPixel` never takes the lock, so a placement can land while the delta
     * a snapshot rides on is still being written. It is not in that delta, so
     * it must not be in the snapshot either: a boot restores the snapshot and
     * replays only what follows it, and no delta past its offset carries the
     * placement until the next flush. */
    test("leaves out a placement made while its delta was being written", async () => {
        await withSnapshots(1, async () => {
            const first = makeCanvas(4, 4);
            const one = await attach(first);

            later(60);
            first.setPixel({
                x: 1,
                y: 1,
                color: 0xff0000,
                author: 9n,
                tag: null,
            });

            const service = one as unknown as {
                writeChunk: (body: Uint8Array) => Promise<void>;
            };
            const writeChunk = service.writeChunk.bind(one);

            service.writeChunk = async (body) => {
                first.setPixel({
                    x: 2,
                    y: 2,
                    color: 0x00ff00,
                    author: 8n,
                    tag: null,
                });

                await writeChunk(body);
            };

            await first.flush();
            await one.settleSnapshot();
            // A crash: the placement above is never flushed.
            await one.close();

            expect((await only(dir, ".mltn.recover")).length).toBe(1);

            const second = makeCanvas(1, 1);
            await attach(second);

            expect(second.getColor(1, 1)).toBe(0xff0000);
            expect(second.getColor(2, 2)).toBe(0xffffff);
            expect(second.getPixel(2, 2)).toBeUndefined();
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

    /* Unlike the previous test, this snapshot parses cleanly - it is a real
     * one, from this exact build, missing only the version bump a schema
     * change would carry. Discarded anyway: a version match is what lets a
     * byte offset be trusted at all, and nothing here may fall back to
     * "close enough". */
    test("discards a snapshot from a different RECOVER_VERSION", async () => {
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

            const path = join(dir, (await only(dir, ".mltn.recover"))[0]!);

            await patchSnapshotChunk(path, "point", (point) => ({
                version: (point.version ?? 0) + 1,
            }));

            /* A version bump alone would leave the rest of a real snapshot
             * intact, and a real snapshot's baked-in pixels already match
             * what a full replay produces - so a test that only checks the
             * final colours can't tell "discarded, fell back to the
             * recording" from "trusted anyway". Corrupting the window too
             * makes the two paths disagree: applied, it renders a 9-wide
             * canvas; discarded, the recording's own Resize puts it back
             * at 4. */
            await patchSnapshotChunk(path, "resize", () => ({ width: 9 }));

            const second = makeCanvas(1, 1);
            await attach(second);

            expect(second.width).toBe(4);
            expect(second.getColor(1, 1)).toBe(0xff0000);
            expect(second.getColor(2, 2)).toBe(0x00ff00);
        });
    });

    /* Its point and window come first, so a snapshot cut inside its contents
     * - renamed into place before its blocks reached the disk - still parsed
     * up to the cut. It used to be applied with whatever pixels preceded it,
     * and the replay resumed past the offset, so the rest never came back. */
    test("discards a snapshot cut inside its contents", async () => {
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

            const path = join(dir, (await only(dir, ".mltn.recover"))[0]!);
            const bytes = await readFile(path);
            await writeFile(path, bytes.subarray(0, bytes.length - 3));

            const second = makeCanvas(1, 1);
            await attach(second);

            expect(second.getColor(1, 1)).toBe(0xff0000);
            expect(second.getColor(2, 2)).toBe(0x00ff00);
        });
    });

    /* "Nobody" and "no tag" are null on the canvas. With implicit presence an
     * omitted uint64 decoded as 0, so every snapshot boot handed untagged and
     * authorless pixels back as `0n` - a tag the leaderboard counted and a
     * player the live standings listed. */
    test("a snapshot keeps a null author and tag null", async () => {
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
            first.setPixel({
                x: 2,
                y: 2,
                color: 0x00ff00,
                author: null,
                tag: null,
            });
            await first.flush();

            later(60);
            first.setPixel({
                x: 3,
                y: 3,
                color: 0x0000ff,
                author: 8n,
                tag: 7n,
            });
            await first.flush();
            await one.close();

            /* Applied, the window says 9 wide; discarded, the recording puts
             * it back at 4. Without it a full replay - which always kept
             * null - would pass this test on its own. */
            const path = join(dir, (await only(dir, ".mltn.recover"))[0]!);
            await patchSnapshotChunk(path, "resize", () => ({ width: 9 }));

            const second = makeCanvas(1, 1);
            await attach(second);

            expect(second.width).toBe(9);
            expect(second.getPixel(1, 1)?.tag).toBeNull();
            expect(second.getPixel(2, 2)?.author).toBeNull();
            expect(second.getPixel(3, 3)?.tag).toBe(7n);
        });
    });

    /* The offset itself is the one field nothing but the recording can
     * confirm - a plausible-looking snapshot naming a byte offset that is
     * not actually where a chunk starts must not be trusted, since resuming
     * inside one decodes its body as a length prefix. */
    test("discards a snapshot whose offset is not a chunk boundary", async () => {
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

            const path = join(dir, (await only(dir, ".mltn.recover"))[0]!);

            // One byte off a real boundary is not "close enough" - the
            // framing is self-delimiting forwards only, so this reads as the
            // first byte of the next chunk's length prefix.
            await patchSnapshotChunk(path, "point", (point) => {
                const offset = Number(point.byteOffset?.toString() ?? 0);

                return { byteOffset: offset + 1 };
            });

            // Same reasoning as the version test above: a snapshot's own
            // baked-in pixels already match a correct replay, so only a
            // corrupted window can tell "trusted anyway" apart from
            // "rejected, fell back to the recording".
            await patchSnapshotChunk(path, "resize", () => ({ width: 9 }));

            const second = makeCanvas(1, 1);
            await attach(second);

            expect(second.width).toBe(4);
            expect(second.getColor(1, 1)).toBe(0xff0000);
            expect(second.getColor(2, 2)).toBe(0x00ff00);
        });
    });

    /* Unlike a bad width/height, this window is internally consistent - it is
     * only the corner that is unusable, and `contains()` would happily accept
     * the snapshot's own pixels against it. Before `readSnapshot()` checked
     * this, applying it went on to call `canvas.reset()` with a corner
     * `pack` cannot round-trip, which is exactly the "a snapshot can only
     * ever make a boot faster, never wrong" guarantee this whole cache is
     * supposed to keep. */
    test("discards a snapshot whose window puts a coordinate outside the packable range", async () => {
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

            const path = join(dir, (await only(dir, ".mltn.recover"))[0]!);

            await patchSnapshotChunk(path, "resize", () => ({
                minX: 1_000_000,
            }));

            const second = makeCanvas(1, 1);
            await attach(second);

            // Fell back to the recording rather than crashing on, or
            // silently accepting, the corrupted corner.
            expect(second.width).toBe(4);
            expect(second.getColor(1, 1)).toBe(0xff0000);
            expect(second.getColor(2, 2)).toBe(0x00ff00);
        });
    });

    /* A snapshot's offset is only ever durable up to what the recording
     * itself still holds. A crash, a restore, anything that leaves the file
     * shorter than the snapshot last saw must not seek past the end of it -
     * `isChunkBoundary` treats "past the end" the same as "not a boundary",
     * and the replay falls back to whatever the file still has. */
    test("discards a snapshot whose offset lands past a truncated recording", async () => {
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

            // Past the interval, so this flush's delta is what the snapshot
            // names as its offset.
            later(60);
            first.setPixel({
                x: 2,
                y: 2,
                color: 0x00ff00,
                author: 8n,
                tag: null,
            });
            await first.flush();

            const filename = one.filename!;
            await one.close();

            const path = join(dir, filename);
            const ends = frameEnds(await readFile(path));

            // header, resize, delta #1 - cut the second delta off entirely,
            // so the file is shorter than what the snapshot's offset names
            // but still ends on a clean boundary.
            await truncate(path, ends[2]);

            const second = makeCanvas(1, 1);
            await attach(second);

            expect(second.getColor(1, 1)).toBe(0xff0000);
            expect(second.getColor(2, 2)).toBe(0xffffff);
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
     * the season, and anything older than that came back bounded. It stores
     * times absolutely now, which has no ceiling and nothing to reconstruct.
     */
    test("keeps a real time past the old offset ceiling", async () => {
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

            expect(second.getPixel(1, 1)!.placedAt).toBe(ancient);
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

/**
 * `onFlush` fires only after the delta is durably written, and a throw from it
 * must not be mistaken for the write having failed.
 *
 * Inside the try, it ran the retry path: a batch already on disk and
 * `datasync()`'d went back into `canvas.changes`, so the next tick wrote a
 * *second* delta for it - `total_pixels_placed` inflated past what the footer's
 * checksum covers, and the same coordinates handed to the heat map and the
 * season aggregation twice.
 */
describe("CanvasService.flush and its onFlush hook", () => {
    test("a throwing hook does not re-queue an already-written batch", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);
        const filename = recording.filename!;

        // Otherwise the swallowed hook error goes to console.error.
        canvas.logger = logger;
        canvas.onFlush = () => {
            throw new Error("listener bug");
        };

        canvas.setPixel({ x: 1, y: 0, color: 0xff0000, author: 7n, tag: null });

        // The hook's failure is the listener's problem, not the flush's.
        await canvas.flush();

        /* A second flush is what the next tick does. If the hook's throw had put
         * the batch back, this is where the duplicate delta appeared. */
        await canvas.flush();

        const deltas = (await chunks(dir, filename)).filter(
            (chunk) => chunk.delta,
        );

        expect(deltas).toHaveLength(1);
        expect(deltas[0]!.delta!.changes).toHaveLength(1);
    });

    test("a failed write still puts the batch back for the next tick", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);
        const filename = recording.filename!;

        canvas.setPixel({ x: 1, y: 0, color: 0xff0000, author: 7n, tag: null });

        const broken = recording as unknown as {
            writeDelta(ids: ReadonlySet<number>): Promise<void>;
        };
        const real = broken.writeDelta.bind(recording);

        broken.writeDelta = async () => {
            throw new Error("ENOSPC");
        };

        await expect(canvas.flush()).rejects.toThrow("ENOSPC");

        // The retry a tick makes, against a disk that is working again.
        broken.writeDelta = real;
        await canvas.flush();

        const deltas = (await chunks(dir, filename)).filter(
            (chunk) => chunk.delta,
        );

        expect(deltas).toHaveLength(1);
        expect(deltas[0]!.delta!.changes).toHaveLength(1);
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

    /**
     * `end()` writes the footer and *then* closes, so a `datasync()` that
     * rejects leaves the footer on disk with the handle still open - and the
     * tick retries `end()`, because the status write never ran. Guarded only on
     * `!this.file`, the retry appended a second footer to a file every reader
     * expects to hold exactly one.
     */
    test("a second finalize() adds no second footer", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        canvas.setPixel({ x: 1, y: 0, color: 0xff0000, author: 7n, tag: null });
        await canvas.flush();

        const filename = recording.filename!;

        /* The real shape of the failure: the footer lands, the close that
         * follows it does not. `finalize()` rejects with the handle still open,
         * which is exactly the state the retry then walks into. */
        const handle = (
            recording as unknown as { file: { datasync(): Promise<void> } }
        ).file;
        const datasync = handle.datasync.bind(handle);
        let failed = false;

        handle.datasync = async () => {
            if (failed) return datasync();
            failed = true;
            throw new Error("EIO");
        };

        await expect(recording.finalize()).rejects.toThrow("EIO");

        // The retry a tick would make.
        await recording.finalize();

        const decoded = await chunks(dir, filename);

        expect(decoded.filter((chunk) => chunk.footer)).toHaveLength(1);
        expect(decoded.at(-1)!.footer).toBeTruthy();
        // And the retry did what was actually left to do.
        expect(recording.filename).toBeNull();
    });

    /* A placement never takes the canvas lock, so it checks this right before
     * it writes. It has to turn false the moment the footer is on its way -
     * before the checksum is taken - not once the write has landed, or a
     * placement accepted in between has no file left to be recorded in. */
    test("writable turns false as finalize() starts, and back on roll()", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        expect(recording.writable).toBe(true);

        const sealing = recording.finalize();
        expect(recording.writable).toBe(false);

        await sealing;
        expect(recording.writable).toBe(false);

        await recording.roll(meta({ gameId: 2n }));
        expect(recording.writable).toBe(true);
    });

    test("writable comes back when the footer never made it to disk", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        (recording as unknown as { writeChunk(): Promise<void> }).writeChunk =
            async () => {
                throw new Error("ENOSPC");
            };

        await expect(recording.finalize()).rejects.toThrow("ENOSPC");

        // No footer, so the season is still running and the tick will retry.
        expect(recording.writable).toBe(true);
    });

    /* `end()` flushes and then seals, and the flush clears `changes` before
     * its write awaits - with `writable` still true, so a placement can land
     * in between. Sealed without a second flush, that pixel was in the
     * footer's checksum and in no delta, and gone after the next restart. */
    test("a placement made during the last flush is recorded before the footer", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        canvas.setPixel({ x: 0, y: 0, color: 0xff0000, author: 7n, tag: null });
        const flushing = canvas.flush();

        expect(recording.writable).toBe(true);
        canvas.setPixel({ x: 1, y: 1, color: 0x00ff00, author: 8n, tag: null });

        await flushing;

        const filename = recording.filename!;
        await recording.finalize();

        const decoded = await chunks(dir, filename);
        const footer = decoded.at(-1)!.footer!;

        expect(decoded.filter((chunk) => chunk.delta)).toHaveLength(2);
        expect(footer.totalPixelsPlaced!.toString()).toBe("2");

        const replayed = makeCanvas(4, 4);
        await attach(replayed);

        expect(replayed.checksum()).toBe(canvas.checksum());
    });

    /* Only a delta pays a failed resize's debt, so a season that ended with
     * nothing left to flush sealed a file whose last window was the old one. */
    test("a resize that failed to write is written before the footer", async () => {
        const canvas = makeCanvas(2, 2);
        const recording = await attach(canvas);

        canvas.resize(4, 4, "bottom-right");

        const file = (
            recording as unknown as {
                file: { write(...args: unknown[]): Promise<unknown> };
            }
        ).file;
        const realWrite = file.write.bind(file);
        file.write = () => {
            file.write = realWrite;
            return Promise.reject(new Error("input/output error"));
        };

        await expect(recording.writeResize()).rejects.toThrow();

        const filename = recording.filename!;
        await recording.finalize();

        const decoded = await chunks(dir, filename);

        expect(decoded.at(-2)!.resize!.width).toBe(4);
        expect(decoded.at(-2)!.resize!.minX).toBe(-2);
        expect(decoded.at(-1)!.footer).toBeTruthy();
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

describe("RecordingService picks the game's own file", () => {
    /* The directory outliving the database: a newer, sealed recording from
     * some other season sits next to the one the running game owns. */
    async function ownAndNewerSealed() {
        const first = makeCanvas(4, 3);
        const own = await attach(first);
        first.setPixel({ x: 1, y: 1, color: 0x0000ff, author: 9n, tag: null });
        await first.flush();
        const owned = own.filename!;
        await own.close();

        // Strictly later, so "newest" is unambiguous.
        await new Promise((resolve) => setTimeout(resolve, 5));

        const other = await attach(makeCanvas(4, 3));
        await other.roll(meta({ name: "Some other season" }));
        const sealed = other.filename!;
        await other.finalize();

        return { owned, sealed };
    }

    test("recovers the file the row names, not the newest one", async () => {
        const { owned, sealed } = await ownAndNewerSealed();
        expect(Number.parseInt(sealed)).toBeGreaterThan(Number.parseInt(owned));

        const canvas = makeCanvas(1, 1);
        const recording = await attach(canvas, { recording: owned });

        expect(recording.filename).toBe(owned);
        expect(recording.writable).toBe(true);
        expect(canvas.getColor(1, 1)).toBe(0x0000ff);
    });

    test("falls back to the newest file when the named one is gone", async () => {
        const { sealed } = await ownAndNewerSealed();

        const recording = await attach(makeCanvas(1, 1), {
            recording: "1.mltn",
        });

        // The old behaviour: the newest file, sealed, so nothing to write to.
        expect(recording.filename).toBeNull();
        expect(recording.writable).toBe(false);
        expect(await only(dir)).toContain(sealed);
    });

    test("never treats the row's value as a path", async () => {
        await ownAndNewerSealed();

        const recording = await attach(makeCanvas(1, 1), {
            recording: "../escape.mltn",
        });

        expect(recording.writable).toBe(false);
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

describe("RecordingService file handling", () => {
    afterEach(() => setSystemTime());

    /**
     * Makes the recording's next write put half of itself on disk and then
     * answer with `outcome` - which either throws, or returns what to report.
     * Only that one write is torn; the file handle is otherwise untouched, so
     * a retry goes through the real thing.
     */
    function tearNextWrite(
        recording: RecordingService,
        outcome: (written: number) => { bytesWritten: number } | never,
    ) {
        const file = (
            recording as unknown as {
                file: {
                    write(
                        buf: Buffer,
                        offset: number,
                        length: number,
                        position: number,
                    ): Promise<{ bytesWritten: number }>;
                };
            }
        ).file;
        const realWrite = file.write.bind(file);

        /* `position` is passed on exactly as it came - absent when the writer
         * leans on the handle's own offset, which is then advanced by the torn
         * bytes the way a real partial write advances it. */
        file.write = async (buf, offset, _length, position) => {
            file.write = realWrite;

            const half = buf.byteLength >> 1;
            await realWrite(buf, offset ?? 0, half, position);

            return outcome(half);
        };
    }

    /* A name is the creation time in milliseconds, opened for append - so two
     * rolls inside one of them used to write a second header, with another
     * game's id, into the first one's recording. */
    test("two rolls in one millisecond get two files, newest last", async () => {
        setSystemTime(new Date("2026-07-26T12:00:00.000Z"));

        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas, { gameId: 1n });
        const first = recording.filename!;

        await recording.roll(meta({ gameId: 2n }));
        const second = recording.filename!;

        expect(second).not.toBe(first);
        // Still sorts as newest, which is what boot picks the file by.
        expect(parseInt(second)).toBeGreaterThan(parseInt(first));

        for (const name of [first, second])
            expect(
                (await chunks(dir, name)).filter((chunk) => chunk.header),
            ).toHaveLength(1);
    });

    /* A write that fails can still have put part of itself on disk, and the
     * retry appends behind it - into a chunk no reader can step over. */
    test("a failed write is cut back, so the retry lands on a boundary", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        canvas.setPixel({ x: 1, y: 1, color: 0xff0000, author: 7n, tag: null });
        await canvas.flush();

        // Half the chunk reaches the disk, then the disk gives up.
        tearNextWrite(recording, () => {
            throw new Error("no space left on device");
        });

        canvas.setPixel({ x: 2, y: 2, color: 0x00ff00, author: 7n, tag: null });
        await expect(canvas.flush()).rejects.toThrow("no space left");

        // The ids went back for the next tick, exactly as they always did.
        await canvas.flush();

        const filename = recording.filename!;
        const length = recording.length;
        await recording.close();

        const buffer = await readFile(join(dir, filename));

        /* Every byte is inside a whole chunk, and the file is exactly as long
         * as the writer says: a hole where the torn bytes were cut away would
         * make it longer, and read as a zero length prefix - corruption. */
        expect(buffer.length).toBe(length);
        expect(frameEnds(buffer).at(-1)).toBe(buffer.length);
        expect(buffer.includes(Buffer.alloc(8))).toBe(false);

        const changes = (await chunks(dir, filename))
            .filter((chunk) => chunk.delta)
            .flatMap((chunk) => chunk.delta!.changes ?? []);

        expect(changes.map((change) => change.x)).toEqual([1, 2]);
    });

    test("a write that comes up short is a failure too", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);

        // Reports success for half of what it was given.
        tearNextWrite(recording, (written) => ({ bytesWritten: written }));

        canvas.setPixel({ x: 1, y: 1, color: 0xff0000, author: 7n, tag: null });
        await expect(canvas.flush()).rejects.toThrow("short write");
        await canvas.flush();

        const filename = recording.filename!;
        const length = recording.length;
        await recording.close();

        const buffer = await readFile(join(dir, filename));

        expect(buffer.length).toBe(length);
        expect(frameEnds(buffer).at(-1)).toBe(buffer.length);
        expect(buffer.includes(Buffer.alloc(8))).toBe(false);
    });

    /* A directory it cannot read is not a directory with nothing in it.
     * Treated as the second, boot rolled a fresh file and the season's real
     * recording became an orphan. */
    test("refuses to boot when the recordings directory cannot be read", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);
        await recording.close();

        const before = await only(dir);

        await chmod(dir, 0o300);

        try {
            await expect(
                RecordingService.create(makeCanvas(4, 4), logger, meta()),
            ).rejects.toThrow();
        } finally {
            await chmod(dir, 0o755);
        }

        expect(await only(dir)).toEqual(before);
    });

    test("boot removes what an interrupted snapshot or rewrite left behind", async () => {
        const canvas = makeCanvas(4, 4);
        const recording = await attach(canvas);
        const name = recording.filename!;
        await recording.close();

        const strays = [
            `${name}.recover.1786000000000`,
            `${name}.compacting.1786000000000-1`,
        ];
        const keep = [`${name}.pre-rollback-1786000000000-1`, "notes.txt"];

        for (const file of [...strays, ...keep])
            await writeFile(join(dir, file), "x");

        await attach(makeCanvas(4, 4));

        const left = await readdir(dir);

        for (const file of strays) expect(left).not.toContain(file);
        for (const file of keep) expect(left).toContain(file);
    });

    /* A chunk holds up to SNAPSHOT_PIXELS, and appending that many with a
     * spread throws past the engine's argument limit - measured between
     * 600,000 and 700,000 on Bun 1.4.2. The error was not one the reader turns
     * into "no snapshot", so it stopped the boot. */
    test("reads a snapshot chunk too large to spread", async () => {
        const WIDTH = 1000;
        const PIXELS = 700_000;

        const previous = config.recording.snapshotMs;
        config.recording.snapshotMs = 1;
        setSystemTime(new Date("2026-07-26T15:00:00.000Z"));

        try {
            const first = makeCanvas(WIDTH, 1000);
            const one = await attach(first);

            first.setPixel({
                x: 0,
                y: 0,
                color: 0xff0000,
                author: 1n,
                tag: null,
            });
            await first.flush();

            setSystemTime(new Date("2026-07-26T15:01:00.000Z"));
            first.setPixel({
                x: 1,
                y: 0,
                color: 0x00ff00,
                author: 1n,
                tag: null,
            });
            await first.flush();

            // Before close(), which forgets the name.
            const path = join(dir, one.filename! + ".recover");
            await one.close();

            // Swap the snapshot's contents for one enormous chunk.
            const buffer = await readFile(path);
            const kept: Buffer[] = [];

            let offset = 0;
            while (offset + 4 <= buffer.length) {
                const length = buffer.readUInt32BE(offset);
                const chunk = RecoverChunk.decode(
                    buffer.subarray(offset + 4, offset + 4 + length),
                );

                /* The point has to agree with the contents swapped in below,
                 * or the reader refuses the file as incomplete. */
                if (chunk.point) {
                    const body = RecoverChunk.encode({
                        point: { ...chunk.point, pixelCount: PIXELS },
                    }).finish();
                    const frame = Buffer.allocUnsafe(4 + body.byteLength);
                    frame.writeUInt32BE(body.byteLength);
                    frame.set(body, 4);
                    kept.push(frame);
                } else if (!chunk.contents)
                    kept.push(
                        Buffer.from(
                            buffer.subarray(offset, offset + 4 + length),
                        ),
                    );

                offset += 4 + length;
            }

            const pixels = Array.from({ length: PIXELS }, (_, i) => ({
                x: i % WIDTH,
                y: Math.floor(i / WIDTH),
                color: 0x123456,
            }));
            const body = RecoverChunk.encode({ contents: { pixels } }).finish();
            const frame = Buffer.allocUnsafe(4 + body.byteLength);
            frame.writeUInt32BE(body.byteLength);
            frame.set(body, 4);

            await writeFile(path, Buffer.concat([...kept, frame]));

            const second = makeCanvas(1, 1);
            await attach(second);

            expect(second.getColor(999, 699)).toBe(0x123456);
        } finally {
            config.recording.snapshotMs = previous;
        }
    });
});
