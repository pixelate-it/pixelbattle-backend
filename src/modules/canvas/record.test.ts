import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, readFile, rm, stat } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { FastifyBaseLogger } from "fastify";
import { RecordingChunk } from "@proto";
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
        // Size lives on the keyframe, never on the header, from record.v2 on.
        expect(header!.header!.width).toBeNull();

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
