import {
    afterEach,
    beforeEach,
    describe,
    expect,
    setSystemTime,
    test,
} from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { RecordingChunk } from "@proto";
import { config } from "@core/config";
import { CanvasService } from "./service";
import { RecordingService, type RecordingMeta } from "./record";
import { revertPixels } from "./revert";

/* Same trick as record.test.ts: CanvasService.create() arms two intervals and
 * renders a PNG, none of which any of this needs. */
const makeCanvas = (width: number, height: number) =>
    new (
        CanvasService as unknown as new (
            width: number,
            height: number,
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

const NOW = new Date("2026-07-26T12:00:00.000Z").getTime();
const HOUR = 3_600_000;

const HUMAN = 7n;
const BOT = 66n;

let dir: string;
let previousDir: string;
let recording: RecordingService | null = null;

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pixelbattle-compact-"));
    previousDir = config.recording.dir;
    config.recording.dir = dir;
    setSystemTime(new Date(NOW - 4 * HOUR));
});

afterEach(async () => {
    await recording?.close();
    recording = null;
    setSystemTime();
    config.recording.dir = previousDir;
    await rm(dir, { recursive: true, force: true });
});

const meta = (): RecordingMeta => ({
    gameId: 1n,
    name: "Season 1",
    cooldown: 0,
    startedAt: new Date(NOW - 4 * HOUR),
    endsAt: null,
});

/** Splits a recording into its length-prefixed chunks. */
async function chunks(filename: string) {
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

/** Every pixel entry every delta in the file carries, in order. */
async function placements(filename: string) {
    return (await chunks(filename))
        .filter((chunk) => chunk.delta)
        .flatMap((chunk) => chunk.delta!.changes ?? [])
        .map((pixel) => ({
            x: pixel.x,
            y: pixel.y,
            author: pixel.author ? BigInt(pixel.author.toString()) : null,
        }));
}

/** Paints and flushes, so each call becomes exactly one delta chunk. */
async function paint(
    canvas: CanvasService,
    at: number,
    pixels: { x: number; y: number; color: number; author: bigint }[],
) {
    setSystemTime(new Date(at));

    for (const pixel of pixels)
        canvas.setPixel(
            {
                x: pixel.x,
                y: pixel.y,
                color: pixel.color,
                author: pixel.author,
                tag: null,
            },
            at,
        );

    await canvas.exclusive(() => canvas.flush());
}

describe("rollback compaction", () => {
    /**
     * The whole point of the exercise, end to end. A revert used to append the
     * repair on top of the damage, which left the damage in the log forever -
     * and everything downstream reads the log, so the heat map stayed lit
     * where the canvas had been cleared and the season aggregation went on
     * crediting a banned account with its pixels.
     */
    test("rewrites the recording without the offender's work, and keeps the original", async () => {
        const canvas = makeCanvas(8, 8);
        recording = await RecordingService.create(canvas, logger, meta());
        canvas.recording = recording;

        await paint(canvas, NOW - 3 * HOUR, [
            { x: 1, y: 1, color: 0xff0000, author: HUMAN },
        ]);
        await paint(canvas, NOW - 30 * 60_000, [
            { x: 1, y: 1, color: 0x000000, author: BOT },
            { x: 2, y: 2, color: 0x000000, author: BOT },
        ]);

        const filename = recording.filename!;
        const before = await placements(filename);

        expect(before.filter((p) => p.author === BOT)).toHaveLength(2);

        setSystemTime(new Date(NOW));

        const app = { canvas } as unknown as FastifyInstance;
        const outcome = await revertPixels(
            app,
            BOT,
            NOW - HOUR,
            filename,
            true,
            { compact: true },
        );

        expect(outcome.applied).toBe(true);
        expect(outcome.pixels).toBe(2);
        expect(outcome.removed).toBe(2);

        // The log no longer mentions them anywhere.
        const after = await placements(filename);
        expect(after.filter((p) => p.author === BOT)).toHaveLength(0);
        // The human's own placement is untouched.
        expect(after).toEqual([{ x: 1, y: 1, author: HUMAN }]);

        // The canvas agrees with the file it was rewritten from.
        expect(canvas.getColor(1, 1)).toBe(0xff0000);
        expect(canvas.getPixel(1, 1)?.author).toBe(HUMAN);
        expect(canvas.getColor(2, 2)).toBe(0xffffff);

        // And the evidence survives under a name that says what it is.
        const archived = (await readdir(dir)).filter((name) =>
            name.includes(".pre-rollback-"),
        );
        expect(archived).toHaveLength(1);
        expect(
            (await placements(archived[0]!)).filter((p) => p.author === BOT),
        ).toHaveLength(2);
    });

    /**
     * The repair must not be recorded once the file has been rewritten - the
     * compacted recording already describes the canvas the restore produces.
     * Appending it anyway would credit the restored author with a placement
     * they never made, counted again by the season aggregation and again as a
     * flush window against the heat map.
     */
    test("does not record the restore on top of the rewrite", async () => {
        const canvas = makeCanvas(8, 8);
        recording = await RecordingService.create(canvas, logger, meta());
        canvas.recording = recording;

        await paint(canvas, NOW - 3 * HOUR, [
            { x: 1, y: 1, color: 0xff0000, author: HUMAN },
        ]);
        await paint(canvas, NOW - 30 * 60_000, [
            { x: 1, y: 1, color: 0x000000, author: BOT },
        ]);

        const filename = recording.filename!;

        setSystemTime(new Date(NOW));

        await revertPixels(
            { canvas } as unknown as FastifyInstance,
            BOT,
            NOW - HOUR,
            filename,
            true,
            { compact: true },
        );

        // Nothing is pending, so a flush has nothing to append.
        await canvas.exclusive(() => canvas.flush());

        expect(await placements(filename)).toEqual([
            { x: 1, y: 1, author: HUMAN },
        ]);
    });

    /* A pixel the offender painted before the window is theirs to keep, and
     * the log has to go on saying so - the window is what a moderator chose. */
    test("leaves placements outside the window in the file", async () => {
        const canvas = makeCanvas(8, 8);
        recording = await RecordingService.create(canvas, logger, meta());
        canvas.recording = recording;

        await paint(canvas, NOW - 3 * HOUR, [
            { x: 3, y: 3, color: 0x00ff00, author: BOT },
        ]);

        const filename = recording.filename!;

        setSystemTime(new Date(NOW));

        const outcome = await revertPixels(
            { canvas } as unknown as FastifyInstance,
            BOT,
            NOW - HOUR,
            filename,
            true,
            { compact: true },
        );

        expect(outcome.removed).toBe(0);
        expect(await placements(filename)).toEqual([
            { x: 3, y: 3, author: BOT },
        ]);
    });

    /**
     * The snapshot names byte offsets in a file that no longer exists. Left in
     * place, `isChunkBoundary` probes the *new* file at the old offset, and an
     * offset that happens to land on a boundary there passes - restoring a
     * canvas from before the rollback and replaying only what came after it.
     */
    test("throws the snapshot away, since its offsets describe the old file", async () => {
        const canvas = makeCanvas(8, 8);
        const previousSnapshotMs = config.recording.snapshotMs;
        config.recording.snapshotMs = 1;

        try {
            recording = await RecordingService.create(canvas, logger, meta());
            canvas.recording = recording;

            await paint(canvas, NOW - 3 * HOUR, [
                { x: 1, y: 1, color: 0xff0000, author: HUMAN },
            ]);
            await paint(canvas, NOW - 30 * 60_000, [
                { x: 1, y: 1, color: 0x000000, author: BOT },
            ]);

            const filename = recording.filename!;

            expect(
                (await readdir(dir)).some((name) => name.endsWith(".recover")),
            ).toBe(true);

            setSystemTime(new Date(NOW));

            await revertPixels(
                { canvas } as unknown as FastifyInstance,
                BOT,
                NOW - HOUR,
                filename,
                true,
                { compact: true },
            );

            expect(
                (await readdir(dir)).some((name) => name.endsWith(".recover")),
            ).toBe(false);
        } finally {
            config.recording.snapshotMs = previousSnapshotMs;
        }
    });

    /* The recording keeps being appended to afterwards, through a handle that
     * has to point at the new file rather than the one renamed out from under
     * it - an append through the old handle lands in the archive copy and is
     * invisible to every reader of the recording. */
    test("keeps recording after the swap", async () => {
        const canvas = makeCanvas(8, 8);
        recording = await RecordingService.create(canvas, logger, meta());
        canvas.recording = recording;

        await paint(canvas, NOW - 30 * 60_000, [
            { x: 1, y: 1, color: 0x000000, author: BOT },
        ]);

        const filename = recording.filename!;

        setSystemTime(new Date(NOW));

        await revertPixels(
            { canvas } as unknown as FastifyInstance,
            BOT,
            NOW - HOUR,
            filename,
            true,
            { compact: true },
        );

        await paint(canvas, NOW + 1000, [
            { x: 5, y: 5, color: 0x0000ff, author: HUMAN },
        ]);

        expect(await placements(filename)).toEqual([
            { x: 5, y: 5, author: HUMAN },
        ]);

        /* The offset the next snapshot would name has to be a real boundary in
         * the file as it now stands, or a boot resumes inside a chunk. */
        const buffer = await readFile(join(dir, filename));
        expect(recording.length).toBe(buffer.byteLength);
    });

    /* Without a writer holding this very file there is nothing to rewrite -
     * the canvas is still repaired, and the caller is told the log was not. */
    test("reports an append-only revert when nothing is writing the file", async () => {
        const canvas = makeCanvas(8, 8);
        recording = await RecordingService.create(canvas, logger, meta());
        canvas.recording = recording;

        await paint(canvas, NOW - 30 * 60_000, [
            { x: 1, y: 1, color: 0x000000, author: BOT },
        ]);

        const filename = recording.filename!;

        // The document names a recording this process is not appending to.
        canvas.recording = undefined;

        setSystemTime(new Date(NOW));

        const outcome = await revertPixels(
            { canvas } as unknown as FastifyInstance,
            BOT,
            NOW - HOUR,
            filename,
            true,
            { compact: true },
        );

        expect(outcome.applied).toBe(true);
        expect(outcome.removed).toBeNull();
        expect(canvas.getColor(1, 1)).toBe(0xffffff);

        /* Recorded instead, so a restart does not undo the repair: the file
         * still holds what the offender painted, so the repair has to be a
         * chunk of its own. Handed the writer back purely to see what the
         * revert left pending. */
        canvas.recording = recording;
        await canvas.exclusive(() => canvas.flush());

        expect(await placements(filename)).toEqual([
            { x: 1, y: 1, author: BOT },
            { x: 1, y: 1, author: null },
        ]);
    });
});
