import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import Long from "long";
import type { FastifyInstance } from "fastify";
import { RecordingChunk } from "@proto";
import { config } from "@core/config";
import { revertPixels } from "./revert";
import { RollbackRecordingChangedError, RollbackTooLargeError } from "./errors";
import { pack } from "./coordinates";
import type { PixelMeta } from "./types";
import { GameStatus } from "@modules/game/entity";

/* revertPixels refuses to write to a season that is not running - the check
 * that stops a revert whose unlocked replay outlived the season it was planned
 * against from painting the next one. Every app stub here is a live season. */
const RUNNING = { game: { status: GameStatus.Running } };

const NOW = new Date("2026-07-26T12:00:00.000Z").getTime();
const CUTOFF = NOW - 60_000;
const HUMAN = 7n;
const BOT = 66n;

let dir: string;
let previousDir: string;

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pixelbattle-revert-"));
    previousDir = config.recording.dir;
    config.recording.dir = dir;
});

afterEach(async () => {
    config.recording.dir = previousDir;
    await rm(dir, { recursive: true, force: true });
});

/** Writes a minimal but valid recording: header, sizing keyframe, deltas. */
async function writeRecording(
    name: string,
    deltas: { at: number; changes: object[] }[],
) {
    const chunks: RecordingChunk[] = [
        RecordingChunk.create({
            timestamp: Long.fromNumber(NOW - 3_600_000),
            header: {
                version: 3,
                name: "Season",
                startedAt: Long.fromNumber(NOW - 3_600_000),
            },
        }),
        RecordingChunk.create({
            timestamp: Long.fromNumber(NOW - 3_600_000),
            resize: { width: 4, height: 4, minX: 0, minY: 0 },
        }),
        ...deltas.map((delta) =>
            RecordingChunk.create({
                timestamp: Long.fromNumber(delta.at),
                delta: { changes: delta.changes as never },
            }),
        ),
    ];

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

const px = (x: number, y: number, color: number, author: bigint) => ({
    x,
    y,
    color,
    author: Long.fromBigInt(author),
});

/**
 * A canvas minimal enough for revertPixels: planRollback's `LiveCanvas`
 * surface plus the write path's own `flush`/`exclusive`/`setPixel`.
 * `onExclusive` fires right as each `exclusive()` task is about to run -
 * flush's call is the first, the write's the second - which is the hook a
 * test uses to land a "bystander" placement exactly between the plan being
 * computed and the write that acts on it.
 */
function makeCanvas(
    onExclusive?: (call: number) => void,
    /* Fires once the task of the given `exclusive()` call has finished - for
     * the first call, that is the moment the flush is done and the offset the
     * plan is measured at is fixed. */
    afterExclusive?: (call: number) => void,
) {
    const colors = new Map<number, number>();
    const metas = new Map<number, PixelMeta>();
    const watchers = new Set<Set<number>>();
    let exclusiveCalls = 0;

    const paint = (
        x: number,
        y: number,
        color: number,
        author: bigint | null,
    ) => {
        colors.set(pack(x, y), color);
        metas.set(pack(x, y), {
            x,
            y,
            author,
            tag: null,
            placedAt: Date.now(),
        });
    };

    return {
        contains: () => true,
        getColor: (x: number, y: number) => colors.get(pack(x, y)) ?? 0xffffff,
        getPixel: (x: number, y: number) => metas.get(pack(x, y)),
        setPixel: (pixel: {
            x: number;
            y: number;
            color: number;
            author: bigint | null;
        }) => paint(pixel.x, pixel.y, pixel.color, pixel.author),
        flush: async () => {},
        exclusive: async <T>(task: () => Promise<T> | T) => {
            const call = ++exclusiveCalls;
            onExclusive?.(call);

            const result = await task();

            afterExclusive?.(call);

            return result;
        },
        watchWrites: () => {
            const keys = new Set<number>();
            watchers.add(keys);

            /* Nothing is ever pending in this stand-in - `flush` writes no
             * file - so what the flush leaves unwritten is nothing. */
            return {
                keys,
                stop: () => void watchers.delete(keys),
                rebase: () => keys.clear(),
            };
        },
        /* A player placing a pixel, as opposed to the revert's own write:
         * only this is something `watchWrites` reports. */
        _paint: (
            x: number,
            y: number,
            color: number,
            author: bigint | null,
        ) => {
            paint(x, y, color, author);

            for (const keys of watchers) keys.add(pack(x, y));
        },
        _watching: () => watchers.size,
        _colors: colors,
        _metas: metas,
    };
}

describe("revertPixels", () => {
    test("restores what the offender painted over", async () => {
        const filename = await writeRecording("1.mltn", [
            { at: NOW - 120_000, changes: [px(1, 1, 0x112233, HUMAN)] },
            { at: NOW, changes: [px(1, 1, 0x000000, BOT)] },
        ]);
        const canvas = makeCanvas();
        const app = { canvas, ...RUNNING } as unknown as FastifyInstance;

        const outcome = await revertPixels(app, BOT, CUTOFF, filename, true);

        expect(outcome).toEqual({ pixels: 1, applied: true, removed: null });
        expect(canvas._colors.get(pack(1, 1))).toBe(0x112233);
        expect(canvas._metas.get(pack(1, 1))?.author).toBe(HUMAN);
    });

    /**
     * The plan comes from an unlocked replay that runs for as long as the
     * recording is long, and `GameService.end()`/`start()` take the same canvas
     * lock the write phase does - so the season can be over, or a new one
     * already running, by the time these coordinates are written.
     *
     * Only the compacting path used to notice: `compact()` re-checks the
     * filename, and the check sat inside `if (compact && recording)`.
     * `revertMode()` - a mode's "revert" on disable - is the one caller that
     * does not compact, so it wrote the old season's artwork onto the new
     * season's canvas, flushed it as a real delta crediting an author who placed
     * nothing there, and had `live.record()` count it.
     */
    test("refuses to write once the season is no longer running", async () => {
        const filename = await writeRecording("1.mltn", [
            { at: NOW - 120_000, changes: [px(1, 1, 0x112233, HUMAN)] },
            { at: NOW, changes: [px(1, 1, 0x000000, BOT)] },
        ]);
        const canvas = makeCanvas();
        const app = {
            canvas,
            game: { status: GameStatus.Ended },
        } as unknown as FastifyInstance;

        await expect(
            revertPixels(app, BOT, CUTOFF, filename, true),
        ).rejects.toThrow(RollbackRecordingChangedError);

        // Nothing touched: the canvas still shows what it showed.
        expect(canvas._colors.get(pack(1, 1))).toBeUndefined();
    });

    /* Counting is not writing. A preview is what a moderator drags a slider
     * over, and it has to keep answering between seasons. */
    test("still counts a plan when the season is over", async () => {
        const filename = await writeRecording("1.mltn", [
            { at: NOW - 120_000, changes: [px(1, 1, 0x112233, HUMAN)] },
            { at: NOW, changes: [px(1, 1, 0x000000, BOT)] },
        ]);
        const canvas = makeCanvas();
        const app = {
            canvas,
            game: { status: GameStatus.Ended },
        } as unknown as FastifyInstance;

        const outcome = await revertPixels(app, BOT, CUTOFF, filename, false);

        expect(outcome).toEqual({ pixels: 1, applied: false, removed: null });
    });

    /**
     * A partial revert is a worse outcome than none: it must refuse outright
     * rather than silently applying the first `maxPixels` and dropping the
     * rest, so the caller learns its window is too wide before anything is
     * touched.
     */
    test("refuses a plan wider than maxPixels, and writes nothing", async () => {
        const filename = await writeRecording("1.mltn", [
            {
                at: NOW - 120_000,
                changes: [px(1, 1, 0x112233, HUMAN), px(2, 2, 0x445566, HUMAN)],
            },
            {
                at: NOW,
                changes: [px(1, 1, 0x000000, BOT), px(2, 2, 0x000000, BOT)],
            },
        ]);
        const canvas = makeCanvas();
        const app = { canvas, ...RUNNING } as unknown as FastifyInstance;

        const previousMax = config.moderation.rollback.maxPixels;
        config.moderation.rollback.maxPixels = 1;

        try {
            await expect(
                revertPixels(app, BOT, CUTOFF, filename, true),
            ).rejects.toThrow(RollbackTooLargeError);
        } finally {
            config.moderation.rollback.maxPixels = previousMax;
        }

        // Refused before the write ran - neither pixel was touched.
        expect(canvas._colors.has(pack(1, 1))).toBe(false);
        expect(canvas._colors.has(pack(2, 2))).toBe(false);
    });

    test("only counts, and writes nothing, when apply is false", async () => {
        const filename = await writeRecording("1.mltn", [
            { at: NOW - 120_000, changes: [px(1, 1, 0x112233, HUMAN)] },
            { at: NOW, changes: [px(1, 1, 0x000000, BOT)] },
        ]);
        const canvas = makeCanvas();
        const app = { canvas, ...RUNNING } as unknown as FastifyInstance;

        const outcome = await revertPixels(app, BOT, CUTOFF, filename, false);

        expect(outcome).toEqual({ pixels: 1, applied: false, removed: null });
        // Nothing was written - the canvas never left blank.
        expect(canvas._colors.has(pack(1, 1))).toBe(false);
    });

    /**
     * The bug this guards: `planRollback`'s replay can take seconds, so its
     * diff is already stale by the time this write runs. Without the
     * observed-value check, a real placement landing in that window - on any
     * coordinate the recording ever mentions, not just the offender's - gets
     * silently overwritten by a plan that was computed before it existed.
     */
    test("skips a pixel a bystander repainted after the plan was made", async () => {
        const filename = await writeRecording("1.mltn", [
            { at: NOW - 120_000, changes: [px(1, 1, 0x112233, HUMAN)] },
            { at: NOW, changes: [px(1, 1, 0x000000, BOT)] },
        ]);

        const canvas = makeCanvas((call) => {
            // Between the plan's diff and the write's own lock: a real
            // player paints over the exact pixel the plan is about to fix.
            if (call === 2) canvas._paint(1, 1, 0xabcdef, 5n);
        });
        const app = { canvas, ...RUNNING } as unknown as FastifyInstance;

        const outcome = await revertPixels(app, BOT, CUTOFF, filename, true);

        // The plan still reports the one difference it found...
        expect(outcome).toEqual({ pixels: 0, applied: true, removed: null });
        // ...but the bystander's placement is what actually survives.
        expect(canvas._colors.get(pack(1, 1))).toBe(0xabcdef);
        expect(canvas._metas.get(pack(1, 1))?.author).toBe(5n);
    });

    /**
     * The bug this guards: `planRollback`'s replay can also be stale against
     * the canvas' *shape*, not just its contents - a contract() racing the
     * plan can cut the very coordinate it is about to restore. Without a
     * fresh `contains()` check, the write would read/write through a stale
     * offset into the now-smaller buffer instead of skipping the pixel the
     * way a resize's own `reframe()` already does for `pixels`/`changes`.
     */
    test("skips a pixel the canvas no longer covers after a concurrent contract", async () => {
        const filename = await writeRecording("1.mltn", [
            { at: NOW - 120_000, changes: [px(1, 1, 0x112233, HUMAN)] },
            { at: NOW, changes: [px(1, 1, 0x000000, BOT)] },
        ]);
        const canvas = makeCanvas((call) => {
            // Between the plan being built (which still saw the pixel) and
            // the write's own lock: a mode contracts the canvas out from
            // under it.
            if (call === 2) canvas.contains = () => false;
        });
        const app = { canvas, ...RUNNING } as unknown as FastifyInstance;

        const outcome = await revertPixels(app, BOT, CUTOFF, filename, true);

        // Nothing was actually written - the coordinate isn't on the canvas
        // any more, so it never joins `applied`.
        expect(outcome).toEqual({ pixels: 0, applied: true, removed: null });
        expect(canvas._colors.has(pack(1, 1))).toBe(false);
    });

    /**
     * The heat map is cumulative and had nothing that lowered a count, so a
     * reverted pixel went on reading exactly as hot as the vandalism that put
     * it there - the artwork stayed legible on heatmap.png after the canvas
     * had been cleared of it.
     */
    describe("heat", () => {
        const withStats = (canvas: object) => {
            const subtracted: (readonly [number, number])[][] = [];

            return {
                subtracted,
                app: {
                    canvas,
                    ...RUNNING,
                    stats: {
                        live: {
                            record: () => {},
                            recordSystemWrite: () => {},
                            subtractWindows: (
                                counts: Iterable<readonly [number, number]>,
                            ) => subtracted.push([...counts]),
                        },
                    },
                } as unknown as FastifyInstance,
            };
        };

        /* Only a rewrite takes windows out of the file, so only a rewrite has
         * anything to take off the map. This revert appends its repair and
         * leaves the placements in the recording - and the next boot counts
         * them again, so cooling the map here would have it warm back up. The
         * compacting path is covered in compact.test.ts, which has a real
         * recording to rewrite. */
        test("leaves the map alone when the recording was not rewritten", async () => {
            const filename = await writeRecording("1.mltn", [
                { at: NOW - 120_000, changes: [px(1, 1, 0x112233, HUMAN)] },
                { at: NOW, changes: [px(1, 1, 0x000000, BOT)] },
            ]);
            const { subtracted, app } = withStats(makeCanvas());

            await revertPixels(app, BOT, CUTOFF, filename, true);

            expect(subtracted).toHaveLength(0);
        });

        test("leaves the map alone when only counting", async () => {
            const filename = await writeRecording("1.mltn", [
                { at: NOW - 120_000, changes: [px(1, 1, 0x112233, HUMAN)] },
                { at: NOW, changes: [px(1, 1, 0x000000, BOT)] },
            ]);
            const { subtracted, app } = withStats(makeCanvas());

            await revertPixels(app, BOT, CUTOFF, filename, false);

            expect(subtracted).toHaveLength(0);
        });
    });

    /**
     * The plan is a replay of the file up to the offset measured when the
     * flush finished, and it ends - seconds later, on a real season - by
     * comparing the live canvas against that replay. A placement made in
     * between is on the canvas and in no file the plan read, so it looked like
     * one more difference to undo; and since the plan records what the canvas
     * showed when it compared, the write-side check found it unchanged and let
     * the older state through over it.
     */
    describe("placements made while the plan was being built", () => {
        const recordingWithBot = () =>
            writeRecording("1.mltn", [
                { at: NOW - 120_000, changes: [px(1, 1, 0x112233, HUMAN)] },
                { at: NOW, changes: [px(1, 1, 0x000000, BOT)] },
            ]);

        test("a player's placement after the flush is left standing", async () => {
            const filename = await recordingWithBot();

            const canvas = makeCanvas(undefined, (call) => {
                // The flush is done, `until` is fixed: from here on a
                // placement is in no file the plan will read.
                if (call === 1) canvas._paint(1, 1, 0xabcdef, 5n);
            });
            canvas._paint(1, 1, 0x000000, BOT);
            const app = { canvas, ...RUNNING } as unknown as FastifyInstance;

            const outcome = await revertPixels(
                app,
                BOT,
                CUTOFF,
                filename,
                true,
            );

            expect(outcome).toEqual({
                pixels: 0,
                applied: true,
                removed: null,
            });
            expect(canvas._colors.get(pack(1, 1))).toBe(0xabcdef);
            expect(canvas._metas.get(pack(1, 1))?.author).toBe(5n);
        });

        test("is not counted in the plan either", async () => {
            const filename = await recordingWithBot();

            const canvas = makeCanvas(undefined, (call) => {
                if (call === 1) canvas._paint(1, 1, 0xabcdef, 5n);
            });
            canvas._paint(1, 1, 0x000000, BOT);
            const app = { canvas, ...RUNNING } as unknown as FastifyInstance;

            // The count a moderator sees is what applying would do.
            const outcome = await revertPixels(
                app,
                BOT,
                CUTOFF,
                filename,
                false,
            );

            expect(outcome.pixels).toBe(0);
        });

        test("a placement before the revert began still counts as damage", async () => {
            const filename = await recordingWithBot();

            const canvas = makeCanvas();
            canvas._paint(1, 1, 0x000000, BOT);
            const app = { canvas, ...RUNNING } as unknown as FastifyInstance;

            const outcome = await revertPixels(
                app,
                BOT,
                CUTOFF,
                filename,
                true,
            );

            expect(outcome.pixels).toBe(1);
            expect(canvas._colors.get(pack(1, 1))).toBe(0x112233);
        });

        test("stops watching once the revert is over, however it ends", async () => {
            const filename = await recordingWithBot();

            const canvas = makeCanvas();
            canvas._paint(1, 1, 0x000000, BOT);

            await revertPixels(
                { canvas, ...RUNNING } as unknown as FastifyInstance,
                BOT,
                CUTOFF,
                filename,
                true,
            );
            expect(canvas._watching()).toBe(0);

            // A refusal is an ending too.
            const before = config.moderation.rollback.maxPixels;
            config.moderation.rollback.maxPixels = -1;

            try {
                await expect(
                    revertPixels(
                        { canvas, ...RUNNING } as unknown as FastifyInstance,
                        BOT,
                        CUTOFF,
                        filename,
                        true,
                    ),
                ).rejects.toThrow();
            } finally {
                config.moderation.rollback.maxPixels = before;
            }

            expect(canvas._watching()).toBe(0);
        });
    });
});
