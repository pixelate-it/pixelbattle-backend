import {
    afterEach,
    beforeEach,
    describe,
    expect,
    setSystemTime,
    test,
} from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import { RecordingChunk } from "@proto";
import { config } from "@core/config";
import { CanvasService } from "./service";
import { RecordingService, type RecordingMeta } from "./record";
import { revertPixels } from "./revert";
import { RollbackRecordingChangedError } from "./errors";
import { pack } from "./coordinates";
import { GameStatus } from "@modules/game/entity";

/* See revert.test.ts: a revert only writes to a running season. */
const RUNNING = { game: { status: GameStatus.Running } };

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

        const app = { canvas, ...RUNNING } as unknown as FastifyInstance;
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

    /* The watch starts before the flush that fixes `until`, so it also saw
     * placements that flush took into the file. An offender's among them was
     * stripped by the rewrite but skipped by the restore as a player's later
     * placement - left on the canvas, gone from the file, back to the
     * earlier state at the next restart. */
    test("restores an offender's placement made while the revert waited for the lock", async () => {
        const canvas = makeCanvas(8, 8);
        recording = await RecordingService.create(canvas, logger, meta());
        canvas.recording = recording;

        await paint(canvas, NOW - 3 * HOUR, [
            { x: 1, y: 1, color: 0xff0000, author: HUMAN },
        ]);

        setSystemTime(new Date(NOW));

        const flush = canvas.flush.bind(canvas);
        let first = true;
        canvas.flush = async () => {
            if (first) {
                first = false;
                canvas.setPixel(
                    { x: 1, y: 1, color: 0x000000, author: BOT, tag: null },
                    NOW,
                );
            }

            return flush();
        };

        const outcome = await revertPixels(
            { canvas, ...RUNNING } as unknown as FastifyInstance,
            BOT,
            NOW - HOUR,
            recording.filename!,
            true,
            { compact: true },
        );

        expect(outcome.pixels).toBe(1);
        expect(canvas.getColor(1, 1)).toBe(0xff0000);
        expect(canvas.getPixel(1, 1)?.author).toBe(HUMAN);
    });

    /**
     * What the rewrite takes out of the file is what the heat map gives back:
     * one flush window per placement removed, and nothing else. Overwriting the
     * whole map with a replay's counts used to drop every window counted after
     * the replay's own end along with the rest.
     */
    test("takes exactly the removed windows off the heat map", async () => {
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
        await paint(canvas, NOW - 20 * 60_000, [
            { x: 1, y: 1, color: 0x111111, author: BOT },
        ]);

        const filename = recording.filename!;
        setSystemTime(new Date(NOW));

        const subtracted: (readonly [number, number])[][] = [];
        const forgotten: [bigint, number][] = [];
        const app = {
            canvas,
            ...RUNNING,
            stats: {
                live: {
                    record: () => {},
                    recordSystemWrite: () => {},
                    subtractWindows: (
                        counts: Iterable<readonly [number, number]>,
                    ) => subtracted.push([...counts]),
                    forget: (author: bigint, count: number) =>
                        forgotten.push([author, count]),
                },
            },
        } as unknown as FastifyInstance;

        await revertPixels(app, BOT, NOW - HOUR, filename, true, {
            compact: true,
        });

        expect(subtracted).toHaveLength(1);

        const windows = new Map(subtracted[0]!);

        // The bot put two windows on (1, 1) and one on (2, 2); the human's
        // own window on (1, 1) is not the rewrite's to take.
        expect(windows.get(pack(1, 1))).toBe(2);
        expect(windows.get(pack(2, 2))).toBe(1);
        expect(windows.size).toBe(2);

        /* And the live total by the placements themselves - the board went
         * on ranking the bot by work the file no longer holds. */
        expect(forgotten).toEqual([[BOT, 3]]);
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
            { canvas, ...RUNNING } as unknown as FastifyInstance,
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

    /**
     * A bot that repaints its own artwork. The plan falls back past its earlier
     * pass on every coordinate the window reaches, so the file has to lose that
     * pass too - the restore is not recorded, and a file still holding the
     * earlier pass brought it back on the next boot.
     */
    test("takes the offender's earlier work out wherever the window reaches", async () => {
        const canvas = makeCanvas(8, 8);
        recording = await RecordingService.create(canvas, logger, meta());
        canvas.recording = recording;

        await paint(canvas, NOW - 3 * HOUR, [
            { x: 1, y: 1, color: 0x00ff00, author: HUMAN },
        ]);
        await paint(canvas, NOW - 2 * HOUR, [
            { x: 1, y: 1, color: 0xff0000, author: BOT },
            { x: 2, y: 2, color: 0xff0000, author: BOT },
        ]);
        await paint(canvas, NOW - 30 * 60_000, [
            { x: 1, y: 1, color: 0xff0000, author: BOT },
        ]);

        const filename = recording.filename!;
        setSystemTime(new Date(NOW));

        const outcome = await revertPixels(
            { canvas, ...RUNNING } as unknown as FastifyInstance,
            BOT,
            NOW - HOUR,
            filename,
            true,
            { compact: true },
        );

        expect(outcome.removed).toBe(2);
        expect(canvas.getColor(1, 1)).toBe(0x00ff00);
        expect(canvas.getPixel(1, 1)?.author).toBe(HUMAN);

        // (2, 2) is outside what the window reaches, so it stands.
        expect(await placements(filename)).toEqual([
            { x: 1, y: 1, author: HUMAN },
            { x: 2, y: 2, author: BOT },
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
            { canvas, ...RUNNING } as unknown as FastifyInstance,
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

            // Written off the canvas lock, after the flush returns.
            await recording.settleSnapshot();
            expect(
                (await readdir(dir)).some((name) => name.endsWith(".recover")),
            ).toBe(true);

            setSystemTime(new Date(NOW));

            await revertPixels(
                { canvas, ...RUNNING } as unknown as FastifyInstance,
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

    /* A snapshot that cannot be deleted stops the swap. It used to be swallowed,
     * and the rewrite went in beside a snapshot naming offsets in the old file
     * - one that happened to land on a boundary in the new one restored the
     * canvas from before the rollback. A non-empty directory under the
     * snapshot's name is a delete `force` does not answer. */
    test("leaves the file alone when the snapshot cannot be deleted", async () => {
        const canvas = makeCanvas(8, 8);
        recording = await RecordingService.create(canvas, logger, meta());
        canvas.recording = recording;

        await paint(canvas, NOW - 30 * 60_000, [
            { x: 1, y: 1, color: 0x000000, author: BOT },
        ]);

        const filename = recording.filename!;
        await mkdir(join(dir, `${filename}.recover`, "stuck"), {
            recursive: true,
        });

        setSystemTime(new Date(NOW));

        await expect(
            revertPixels(
                { canvas, ...RUNNING } as unknown as FastifyInstance,
                BOT,
                NOW - HOUR,
                filename,
                true,
                { compact: true },
            ),
        ).rejects.toThrow();

        expect(await placements(filename)).toEqual([
            { x: 1, y: 1, author: BOT },
        ]);
        const names = await readdir(dir);
        expect(names.some((name) => name.includes(".compacting."))).toBe(false);
        expect(names.some((name) => name.includes(".pre-rollback-"))).toBe(
            false,
        );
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
            { canvas, ...RUNNING } as unknown as FastifyInstance,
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
            { canvas, ...RUNNING } as unknown as FastifyInstance,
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

    /**
     * `roll()` reuses the same `RecordingService` instance for the next
     * season rather than handing back a new one - it mutates `this.filename`
     * in place. A compacting rollback's plan phase is unlocked and can take
     * seconds, so nothing stops a season boundary from landing inside that
     * window: a caller still holding the pre-rollover filename would
     * otherwise have `compact()` rewrite the *new* season's recording using
     * `since`/`until` that only ever meant something for the old one.
     */
    test("refuses to compact a file it is no longer holding", async () => {
        const canvas = makeCanvas(8, 8);
        recording = await RecordingService.create(canvas, logger, meta());
        canvas.recording = recording;

        await paint(canvas, NOW - 30 * 60_000, [
            { x: 1, y: 1, color: 0x000000, author: BOT },
        ]);

        const staleFilename = recording.filename!;
        setSystemTime(new Date(NOW));

        // A season rollover, exactly as `GameService.start()` performs one.
        await canvas.exclusive(() =>
            recording!.roll({ ...meta(), gameId: 2n, name: "Season 2" }),
        );

        expect(recording.filename).not.toBe(staleFilename);

        await expect(
            recording.compact(BOT, NOW - HOUR, 100, staleFilename, new Set()),
        ).rejects.toThrow(RollbackRecordingChangedError);

        // The guard fires before any bytes move - the new season's own file
        // is untouched by a plan that was never about it.
        expect(await placements(recording.filename!)).toEqual([]);
    });

    /**
     * The end-to-end shape two overlapping rollbacks take through
     * `revertPixels()`. Not adversarial timing on its own - `Promise.all`
     * against fast, in-memory I/O tends to serialise the two calls' plan
     * phases without any help, which is exactly why the *forced* interleaving
     * below exists too - but this is what production traffic actually looks
     * like, and it must keep producing a clean result.
     */
    test("two concurrent compacting rollbacks don't corrupt each other's untouched data", async () => {
        const canvas = makeCanvas(8, 8);
        recording = await RecordingService.create(canvas, logger, meta());
        canvas.recording = recording;

        const BOT_A = 66n;
        const BOT_B = 77n;

        await paint(canvas, NOW - 3 * HOUR, [
            { x: 1, y: 1, color: 0x112233, author: HUMAN },
        ]);
        await paint(canvas, NOW - 30 * 60_000, [
            { x: 2, y: 2, color: 0x000000, author: BOT_A },
            { x: 3, y: 3, color: 0x000000, author: BOT_B },
        ]);

        const filename = recording.filename!;
        setSystemTime(new Date(NOW));

        const app = { canvas, ...RUNNING } as unknown as FastifyInstance;

        const [outcomeA, outcomeB] = await Promise.all([
            revertPixels(app, BOT_A, NOW - HOUR, filename, true, {
                compact: true,
            }),
            revertPixels(app, BOT_B, NOW - HOUR, filename, true, {
                compact: true,
            }),
        ]);

        expect(outcomeA.removed).toBe(1);
        expect(outcomeB.removed).toBe(1);

        expect(await placements(filename)).toEqual([
            { x: 1, y: 1, author: HUMAN },
        ]);

        expect(canvas.getColor(1, 1)).toBe(0x112233);
        expect(canvas.getColor(2, 2)).toBe(0xffffff);
        expect(canvas.getColor(3, 3)).toBe(0xffffff);
    });

    /**
     * The raw hazard `exclusiveCompaction` exists to rule out, reproduced
     * deterministically rather than left to `Promise.all` scheduling (the
     * test above passes even without the fix, in-process, since nothing here
     * makes the two plans' timing overlap by accident - production has real
     * disk I/O between capturing `until` and using it, which is exactly the
     * gap this closes).
     *
     * Both rollbacks' `until` is captured against the *same* file layout -
     * both moderators' requests land before either has compacted, which is
     * ordinary timing, not a corner case. Rollback A's compaction then runs
     * and reshapes the file, and only *after that* does a brand-new,
     * legitimate placement by rollback B's own offender land - one B's plan
     * never saw, since it did not exist yet when the plan was computed.
     * `compact(BOT_B, since, untilB)`, called with a `until` from before any
     * of this happened, can no longer tell "past the plan" from "before it":
     * the new placement gets swept into the filter and silently erased,
     * while the canvas - never touched by any of this - goes on showing it.
     * This is the call `revert.ts` never makes any more without going
     * through `exclusiveCompaction` first.
     */
    test("a stale `until` from a since-reshaped file corrupts an unrelated compaction", async () => {
        const canvas = makeCanvas(8, 8);
        recording = await RecordingService.create(canvas, logger, meta());
        canvas.recording = recording;

        const BOT_A = 66n;
        const BOT_B = 77n;
        const since = NOW - HOUR;

        await paint(canvas, NOW - 30 * 60_000, [
            { x: 2, y: 2, color: 0x000000, author: BOT_A },
        ]);

        setSystemTime(new Date(NOW));

        // Both moderators' requests plan against the file as it stands right
        // now - neither has compacted anything yet.
        const untilA = recording.length;
        const untilB = recording.length;
        const filename = recording.filename!;

        // Rollback A runs first and reshapes the file.
        const resultA = await recording.compact(
            BOT_A,
            since,
            untilA,
            filename,
            new Set(),
        );
        expect(resultA.removed).toBe(1);

        // Only now, after A's rewrite, does BOT_B place something new - never
        // seen by either plan, and entirely unrelated to what either
        // rollback was asked to look at.
        await paint(canvas, NOW - 1000, [
            { x: 4, y: 4, color: 0x445566, author: BOT_B },
        ]);

        // Rollback B runs next, with its stale, pre-reshape `untilB`.
        const resultB = await recording.compact(
            BOT_B,
            since,
            untilB,
            filename,
            new Set(),
        );

        // The bug: BOT_B's brand-new placement, which neither plan ever
        // evaluated, gets caught by the filter anyway and reported removed.
        expect(resultB.removed).toBe(1);
        expect(await placements(recording.filename!)).toEqual([]);
    });

    /**
     * The same sequence as above, but run the way `revert.ts` actually does
     * it: `until` captured *inside* `exclusiveCompaction`, fresh for each
     * rollback, rather than snapshotted up front. `exclusiveCompaction`'s own
     * ordering guarantee (see its own test below) is what makes B's `until`
     * always reflect whatever the file actually holds by the time B's ticket
     * runs - A's compaction included - so there is no stale boundary left to
     * misread.
     */
    test("capturing `until` inside the ticket avoids the same corruption", async () => {
        const canvas = makeCanvas(8, 8);
        recording = await RecordingService.create(canvas, logger, meta());
        canvas.recording = recording;

        const BOT_A = 66n;
        const BOT_B = 77n;
        const since = NOW - HOUR;

        await paint(canvas, NOW - 30 * 60_000, [
            { x: 2, y: 2, color: 0x000000, author: BOT_A },
        ]);

        setSystemTime(new Date(NOW));

        const rollback = (offender: bigint) =>
            recording!.exclusiveCompaction(async () => {
                const until = recording!.length;
                return recording!.compact(
                    offender,
                    since,
                    until,
                    recording!.filename!,
                    new Set(),
                );
            });

        // Queued back to back, exactly as two overlapping requests would -
        // the ticket, not caller ordering, is what has to keep B behind A.
        const first = rollback(BOT_A);
        const second = rollback(BOT_B);

        // BOT_B's new placement lands while A's ticket is still (or already)
        // held - it does not matter which, since B's own `until` is only
        // ever read once B's turn actually comes.
        await paint(canvas, NOW - 1000, [
            { x: 4, y: 4, color: 0x445566, author: BOT_B },
        ]);

        const [resultA, resultB] = await Promise.all([first, second]);

        expect(resultA.removed).toBe(1); // (2,2)
        // (4,4) is BOT_B's own recent work, correctly seen and removed by
        // B's *own* rollback - not a stray erasure of something neither plan
        // ever looked at.
        expect(resultB.removed).toBe(1);
        expect(await placements(recording.filename!)).toEqual([]);
    });

    /**
     * `compact()` archives the old file with a hard link, not a rename - a
     * rename would have to move the original out of the way *before* the
     * rewrite can take its place, and between those two renames the path
     * briefly names nothing at all. A reader that has no reason to go
     * through `exclusiveCompaction` at all - a mode being switched off, a
     * history scrub reading an ended season - can open exactly then and get
     * a bare ENOENT instead of the file it asked for. A hard link never
     * touches the original path, so the only thing that has to be atomic is
     * the final swap, and `rename` onto an existing destination already is
     * one on POSIX: this is what makes that true rather than assumed.
     */
    test("a concurrent reader never sees the path go missing during the swap", async () => {
        const canvas = makeCanvas(8, 8);
        recording = await RecordingService.create(canvas, logger, meta());
        canvas.recording = recording;

        await paint(canvas, NOW - 30 * 60_000, [
            { x: 1, y: 1, color: 0x000000, author: BOT },
        ]);

        const filepath = join(dir, recording.filename!);
        setSystemTime(new Date(NOW));

        let sawMissing = false;
        let stop = false;

        // Hammers the path with opens for as long as the compaction below
        // takes - a mode-stop revert's own unlocked read, standing in for
        // whichever caller does not go through the ticket.
        const hammer = (async () => {
            while (!stop) {
                try {
                    await readFile(filepath);
                } catch (err) {
                    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
                        sawMissing = true;
                        break;
                    }
                }
            }
        })();

        await recording.compact(
            BOT,
            NOW - 3_600_000,
            recording.length,
            recording.filename!,
            new Set(),
        );
        stop = true;
        await hammer;

        expect(sawMissing).toBe(false);
    });
});

describe("RecordingService.exclusiveCompaction", () => {
    test("runs tasks strictly one after another, never overlapping", async () => {
        const canvas = makeCanvas(8, 8);
        recording = await RecordingService.create(canvas, logger, meta());

        const order: string[] = [];

        const first = recording.exclusiveCompaction(async () => {
            order.push("first start");
            await new Promise((resolve) => setTimeout(resolve, 20));
            order.push("first end");
        });

        // Queued immediately after, without waiting on `first` - the ticket
        // itself is what has to hold this back, not the caller awaiting in
        // order.
        const second = recording.exclusiveCompaction(async () => {
            order.push("second start");
            order.push("second end");
        });

        await Promise.all([first, second]);

        expect(order).toEqual([
            "first start",
            "first end",
            "second start",
            "second end",
        ]);
    });

    test("a throwing task doesn't wedge the queue for the next one", async () => {
        const canvas = makeCanvas(8, 8);
        recording = await RecordingService.create(canvas, logger, meta());

        const failing = recording.exclusiveCompaction(async () => {
            throw new Error("boom");
        });

        let ranAfterFailure = false;
        const after = recording.exclusiveCompaction(async () => {
            ranAfterFailure = true;
        });

        await expect(failing).rejects.toThrow("boom");
        await after;

        expect(ranAfterFailure).toBe(true);
    });
});
