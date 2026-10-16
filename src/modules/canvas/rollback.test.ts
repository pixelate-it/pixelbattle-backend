import { describe, expect, test } from "bun:test";
import Long from "long";
import type { PixelData } from "@proto";
import type { RecordingEvent } from "./reader";
import {
    BLANK_COLOR,
    omitsPlacement,
    planRollback,
    type LiveCanvas,
} from "./rollback";
import { pack, unpackX, unpackY } from "./coordinates";
import type { PixelMeta } from "./types";

const NOW = 1_700_000_000_000;
const CUTOFF = NOW - 3 * 60 * 60 * 1000;

const BOT = 66n;
const HUMAN = 7n;

const px = (
    x: number,
    y: number,
    color: number,
    author: bigint | null = null,
    tag: bigint | null = null,
): PixelData => ({
    x,
    y,
    color,
    ...(author === null ? {} : { author: Long.fromBigInt(author) }),
    ...(tag === null ? {} : { tag: Long.fromBigInt(tag) }),
});

async function* stream(events: RecordingEvent[]) {
    for (const event of events) yield event;
}

/**
 * The sizing keyframe every recording opens with.
 *
 * Prepended unless a case supplies its own: a file without one is refused
 * structurally by every reader, since it is the only chunk that says how big
 * the canvas is and where.
 */
const OPENING: RecordingEvent = {
    type: "resize",
    minX: 0,
    minY: 0,
    at: CUTOFF - 3_600_000,
    width: 4,
    height: 4,
};

/**
 * A live canvas built by applying every event, offender included - which is
 * what the real one is: the recording played back in full.
 */
function liveFrom(events: RecordingEvent[]): LiveCanvas {
    const colors = new Map<number, number>();
    const metas = new Map<number, PixelMeta>();

    let width = 0;
    let height = 0;
    let minX = 0;
    let minY = 0;

    for (const event of events) {
        /* A resize moves the window and nothing else. Every pixel keeps its
         * coordinate, so the stand-in keeps them all - minus whatever a cut
         * put outside, which is the only thing a resize can destroy. */
        if (event.type === "resize") {
            width = event.width;
            height = event.height;
            minX = event.minX;
            minY = event.minY;

            for (const key of [...colors.keys()]) {
                const x = unpackX(key);
                const y = unpackY(key);

                if (
                    x < minX ||
                    y < minY ||
                    x >= minX + width ||
                    y >= minY + height
                ) {
                    colors.delete(key);
                    metas.delete(key);
                }
            }
        }

        const pixels = event.type === "delta" ? event.changes : [];

        for (const pixel of pixels) {
            if (pixel.x == null || pixel.y == null) continue;

            const key = pack(pixel.x, pixel.y);

            colors.set(key, pixel.color ?? BLANK_COLOR);
            metas.set(key, {
                x: pixel.x,
                y: pixel.y,
                author: pixel.author ? BigInt(pixel.author.toString()) : null,
                tag: pixel.tag ? BigInt(pixel.tag.toString()) : null,
                placedAt: event.type === "delta" ? (event.at ?? null) : null,
            });
        }
    }

    return {
        contains: (x, y) =>
            x >= minX && y >= minY && x < minX + width && y < minY + height,
        getColor: (x, y) => colors.get(pack(x, y)) ?? BLANK_COLOR,
        getPixel: (x, y) => metas.get(pack(x, y)),
    };
}

const plan = (
    events: RecordingEvent[],
    offender: bigint,
    live?: LiveCanvas,
) => {
    const full = events[0]?.type === "resize" ? events : [OPENING, ...events];

    return planRollback(stream(full), offender, CUTOFF, live ?? liveFrom(full));
};

describe("planRollback", () => {
    test("puts back what the offender painted over", async () => {
        const events: RecordingEvent[] = [
            {
                type: "delta",
                at: CUTOFF - 60_000,
                changes: [px(1, 1, 0x112233, HUMAN)],
            },
            {
                type: "delta",
                at: CUTOFF + 60_000,
                changes: [px(1, 1, 0x000000, BOT)],
            },
        ];

        const { restore } = await plan(events, BOT);

        expect(restore).toEqual([
            {
                x: 1,
                y: 1,
                color: 0x112233,
                author: HUMAN,
                tag: null,
                // The real placement time, not a bound.
                placedAt: CUTOFF - 60_000,
                // What the offender actually left there, live.
                observed: { color: 0x000000, author: BOT, tag: null },
            },
        ]);
    });

    test("blanks a pixel nobody had painted before them", async () => {
        const { restore } = await plan(
            [
                {
                    type: "delta",
                    at: CUTOFF + 60_000,
                    changes: [px(1, 2, 0x000000, BOT)],
                },
            ],
            BOT,
        );

        expect(restore).toEqual([
            {
                x: 1,
                y: 2,
                color: BLANK_COLOR,
                author: null,
                tag: null,
                placedAt: null,
                observed: { color: 0x000000, author: BOT, tag: null },
            },
        ]);
    });

    /**
     * The case the old plan got wrong, and the reason for replaying at all.
     *
     * It reconstructed "the state at the cutoff" and put that back - here, the
     * human's red. But the human painted blue *after* the bot, and would have
     * done so whether or not the bot existed. Restoring red deletes a
     * legitimate placement; replaying without the bot keeps it.
     */
    test("keeps a placement somebody made in between", async () => {
        const events: RecordingEvent[] = [
            {
                type: "delta",
                at: CUTOFF - 60_000,
                changes: [px(1, 1, 0xff0000, HUMAN)],
            },
            {
                type: "delta",
                at: CUTOFF + 10_000,
                changes: [px(1, 1, 0x000000, BOT)],
            },
            {
                type: "delta",
                at: CUTOFF + 20_000,
                changes: [px(1, 1, 0x0000ff, HUMAN)],
            },
            {
                type: "delta",
                at: CUTOFF + 30_000,
                changes: [px(1, 1, 0x000000, BOT)],
            },
        ];

        const { restore } = await plan(events, BOT);

        expect(restore).toEqual([
            {
                x: 1,
                y: 1,
                color: 0x0000ff,
                author: HUMAN,
                tag: null,
                placedAt: CUTOFF + 20_000,
                observed: { color: 0x000000, author: BOT, tag: null },
            },
        ]);
    });

    test("leaves the offender's older work alone", async () => {
        const events: RecordingEvent[] = [
            {
                type: "delta",
                at: CUTOFF - 60_000,
                changes: [px(1, 1, 0x000000, BOT)],
            },
        ];

        expect((await plan(events, BOT)).restore).toEqual([]);
    });

    /* A delta's timestamp is its flush, so one chunk holds placements from
     * both sides of the cutoff and only the later half is undone. */
    test("splits a delta that straddles the cutoff by each pixel's offset", async () => {
        const events: RecordingEvent[] = [
            {
                type: "delta",
                at: CUTOFF + 10_000,
                changes: [
                    // Placed 11s before the flush, so 1s *before* the cutoff.
                    { ...px(0, 0, 0x112233, BOT), offset: 11_000 },
                    // Placed 5s before the flush, so after it.
                    { ...px(1, 0, 0x000000, BOT), offset: 5_000 },
                ],
            },
        ];

        const { restore } = await plan(events, BOT);

        expect(restore).toEqual([
            {
                x: 1,
                y: 0,
                color: BLANK_COLOR,
                author: null,
                tag: null,
                placedAt: null,
                observed: { color: 0x000000, author: BOT, tag: null },
            },
        ]);
    });

    /**
     * This used to be impossible, and answered 409.
     *
     * A resize re-addressed every pixel, the anchor it used was nowhere in the
     * file, and so the replay and the live canvas had no way to agree on what
     * a given id meant. Now a coordinate is a coordinate on both sides, and a
     * resize keyframe is just another chunk carrying pixels - the geometry it
     * announces changes what the canvas *covers*, never what anything in it is
     * called.
     */
    test("rolls back through a resize", async () => {
        const events: RecordingEvent[] = [
            {
                type: "resize",
                minX: 0,
                minY: 0,
                at: CUTOFF - 120_000,
                width: 4,
                height: 4,
            },
            {
                type: "delta",
                at: CUTOFF - 60_000,
                changes: [px(1, 1, 0xff0000, HUMAN)],
            },
            {
                type: "delta",
                at: CUTOFF + 10_000,
                changes: [px(1, 1, 0x000000, BOT)],
            },
            {
                /* Grown up and to the left, so the canvas now reaches two
                 * pixels past where the season started - and the artwork is
                 * still at (1, 1), which is the whole point. It carries no
                 * pixels: there is nothing to restate. */
                type: "resize",
                minX: -2,
                minY: -2,
                at: CUTOFF + 60_000,
                width: 8,
                height: 8,
            },
        ];

        const { restore } = await plan(events, BOT);

        expect(restore).toEqual([
            {
                x: 1,
                y: 1,
                color: 0xff0000,
                author: HUMAN,
                tag: null,
                placedAt: CUTOFF - 60_000,
                observed: { color: 0x000000, author: BOT, tag: null },
            },
        ]);
    });

    /**
     * The bug that made the window read as if it did nothing.
     *
     * A bot that keeps repainting its own artwork has painted every one of
     * its coordinates both inside the window and long before it. Omitting
     * only the recent placements left its own earlier ones standing - same
     * pixels, same colours - so the plan found nothing to put back, and a
     * one-hour and a three-hour rollback reported an identical count (often
     * zero) right up until the window happened to reach past the bot's very
     * first pass, at which point the whole drawing appeared at once.
     *
     * A coordinate being reverted falls back past the offender's own work
     * now, however old it is - which is what "roll this player back" means.
     */
    test("reverts past the offender's own earlier pass on the same pixel", async () => {
        const events: RecordingEvent[] = [
            {
                type: "delta",
                at: CUTOFF - 60_000,
                changes: [px(1, 1, 0xff0000, HUMAN)],
            },
            // Painted over the human before the window, and refreshed inside
            // it in exactly the same colour.
            {
                type: "delta",
                at: CUTOFF - 30_000,
                changes: [px(1, 1, 0x000000, BOT)],
            },
            {
                type: "delta",
                at: CUTOFF + 30_000,
                changes: [px(1, 1, 0x000000, BOT)],
            },
        ];

        const { restore } = await plan(events, BOT);

        expect(restore).toEqual([
            {
                x: 1,
                y: 1,
                color: 0xff0000,
                author: HUMAN,
                tag: null,
                placedAt: CUTOFF - 60_000,
                observed: { color: 0x000000, author: BOT, tag: null },
            },
        ]);
    });

    /* The mirror of the case above, and why `foreign` is only consulted for a
     * coordinate the window actually reaches: an offender who did nothing at
     * all inside it keeps everything, however much they painted before. */
    test("leaves a coordinate the window never reaches alone", async () => {
        const events: RecordingEvent[] = [
            {
                type: "delta",
                at: CUTOFF - 60_000,
                changes: [px(1, 1, 0xff0000, HUMAN)],
            },
            {
                type: "delta",
                at: CUTOFF - 30_000,
                changes: [px(1, 1, 0x000000, BOT)],
            },
        ];

        expect((await plan(events, BOT)).restore).toEqual([]);
    });

    describe("omittedWindows", () => {
        /* What the heat map has to give back: one flush window per delta chunk
         * that mentioned the coordinate *because of* a placement being
         * reverted, which is what LiveStats.recordWindow added live and what a
         * replay of the rewritten file will no longer count. */
        test("counts a window per reverted placement, and none for anyone else's", async () => {
            const events: RecordingEvent[] = [
                {
                    type: "delta",
                    at: CUTOFF - 60_000,
                    changes: [px(1, 1, 0xff0000, HUMAN)],
                },
                // Inside the window: two chunks on one coordinate, one on another.
                {
                    type: "delta",
                    at: CUTOFF + 10_000,
                    changes: [px(1, 1, 0x000000, BOT)],
                },
                {
                    type: "delta",
                    at: CUTOFF + 20_000,
                    changes: [px(1, 1, 0x111111, BOT), px(2, 2, 0x000000, BOT)],
                },
                // Somebody else on the same coordinate is not the offender's.
                {
                    type: "delta",
                    at: CUTOFF + 30_000,
                    changes: [px(1, 1, 0x00ff00, HUMAN)],
                },
            ];

            const omitted = new Map((await plan(events, BOT)).omittedWindows());

            expect(omitted.get(pack(1, 1))).toBe(2);
            expect(omitted.get(pack(2, 2))).toBe(1);
            expect(omitted.size).toBe(2);
        });

        /* The plan falls back past the offender's earlier work on a coordinate
         * the window reaches, so the rewrite takes that work out too - and its
         * windows with it. Elsewhere the earlier work stands. */
        test("counts the offender's earlier windows where the window reaches", async () => {
            const events: RecordingEvent[] = [
                {
                    type: "delta",
                    at: CUTOFF - 60_000,
                    changes: [px(1, 1, 0xff0000, BOT), px(2, 2, 0xff0000, BOT)],
                },
                {
                    type: "delta",
                    at: CUTOFF + 10_000,
                    changes: [px(1, 1, 0x000000, BOT)],
                },
            ];

            const result = await plan(events, BOT);
            const omitted = new Map(result.omittedWindows());

            expect(omitted.get(pack(1, 1))).toBe(2);
            expect(omitted.has(pack(2, 2))).toBe(false);
            expect([...result.reaches]).toEqual([pack(1, 1)]);

            const omits = omitsPlacement(BOT, CUTOFF, result.reaches);

            expect(omits(BOT, 1, 1, CUTOFF - 60_000)).toBe(true);
            expect(omits(BOT, 1, 1, null)).toBe(true);
            expect(omits(BOT, 2, 2, CUTOFF - 60_000)).toBe(false);
            expect(omits(BOT, 2, 2, CUTOFF + 1)).toBe(true);
            expect(omits(HUMAN, 1, 1, CUTOFF + 1)).toBe(false);
        });

        test("names nothing for an offender with no placements in the window", async () => {
            const events: RecordingEvent[] = [
                {
                    type: "delta",
                    at: CUTOFF - 60_000,
                    changes: [px(1, 1, 0xff0000, BOT)],
                },
            ];

            expect([...(await plan(events, BOT)).omittedWindows()]).toEqual([]);
        });

        /* Same rule the map itself follows: a cut destroys the pixel, so it
         * destroys what was counted against it - and there is nothing left
         * for a rewrite to take back. */
        test("drops what a cut put outside the canvas", async () => {
            const events: RecordingEvent[] = [
                {
                    type: "delta",
                    at: CUTOFF + 10_000,
                    changes: [px(1, 1, 0x000000, BOT)],
                },
                {
                    type: "delta",
                    at: CUTOFF + 20_000,
                    changes: [px(3, 3, 0x000000, BOT)],
                },
                {
                    type: "resize",
                    minX: 2,
                    minY: 2,
                    at: CUTOFF + 30_000,
                    width: 2,
                    height: 2,
                },
            ];

            const omitted = new Map((await plan(events, BOT)).omittedWindows());

            expect(omitted.has(pack(1, 1))).toBe(false);
            expect(omitted.get(pack(3, 3))).toBe(1);
        });
    });

    /* A cut destroys pixels outright, so the replay can know about somewhere
     * the canvas no longer has. Nothing to restore onto. */
    test("skips a pixel the canvas no longer covers", async () => {
        const events: RecordingEvent[] = [
            {
                type: "delta",
                at: CUTOFF + 60_000,
                changes: [px(1, 1, 0x000000, BOT)],
            },
            {
                type: "resize",
                minX: 2,
                minY: 2,
                at: CUTOFF + 90_000,
                width: 2,
                height: 2,
            },
        ];

        const { restore } = await plan([OPENING, ...events], BOT);

        expect(restore).toEqual([]);
    });

    /* Regression: `maxPixels` used to be checked only after the whole
     * recording had been replayed, so an offender whose own in-window work
     * already blew past the cap still cost a full pass over the rest of the
     * season before being refused. Passing it into planRollback lets it bail
     * the instant the offender's own touched count crosses the line, instead
     * of finishing a replay whose answer is already known to be "too large". */
    test("bails out of the replay once the offender's own window exceeds maxPixels", async () => {
        const offenderPlacements: RecordingEvent[] = Array.from(
            { length: 5 },
            (_, i) => ({
                type: "delta" as const,
                at: CUTOFF + i * 1000,
                changes: [px(i, 0, 0x000000, BOT)],
            }),
        );

        const full = [OPENING, ...offenderPlacements];

        let yielded = 0;
        async function* tracked() {
            for (const event of full) {
                yielded++;
                yield event;
            }
        }

        await expect(
            planRollback(tracked(), BOT, CUTOFF, liveFrom(full), 2),
        ).rejects.toThrow("Rollback would touch more pixels");

        // Stopped partway through the offender's own placements rather than
        // consuming every event in the stream first.
        expect(yielded).toBeLessThan(full.length);
    });

    /* The count that bails out early has to be one the finished plan cannot
     * come in under. `touched.size` was not: a coordinate the offender painted
     * and somebody else painted over afterwards needs nothing restored, so five
     * of them refused a plan that had nothing to do. Only a coordinate still
     * showing the offender's pixel is certain to be in it. */
    test("does not count what other players have since painted over towards maxPixels", async () => {
        const events: RecordingEvent[] = [
            ...Array.from({ length: 5 }, (_, i) => ({
                type: "delta" as const,
                at: CUTOFF + i * 1000,
                changes: [px(i, 0, 0x000000, BOT)],
            })),
            // Every one of them painted over, so the live canvas is clean.
            ...Array.from({ length: 5 }, (_, i) => ({
                type: "delta" as const,
                at: CUTOFF + 10_000 + i * 1000,
                changes: [px(i, 0, 0x00ff00, HUMAN)],
            })),
        ];

        const { restore } = await plan(events, BOT, undefined);

        // (`plan` builds the live canvas by playing every event, so it holds
        // the players' work, not the offender's.)
        const capped = await planRollback(
            stream([OPENING, ...events]),
            BOT,
            CUTOFF,
            liveFrom([OPENING, ...events]),
            2,
        );

        expect(restore).toEqual([]);
        expect(capped.restore).toEqual([]);
    });

    test("counts the coordinates still showing the offender's pixel, and says how many", async () => {
        const events: RecordingEvent[] = Array.from({ length: 5 }, (_, i) => ({
            type: "delta" as const,
            at: CUTOFF + i * 1000,
            changes: [px(i, 0, 0x000000, BOT)],
        }));

        const error = await planRollback(
            stream([OPENING, ...events]),
            BOT,
            CUTOFF,
            liveFrom([OPENING, ...events]),
            2,
        ).catch((err) => err);

        // Bailed on the first coordinate past the cap, not on the last.
        expect(error.data).toEqual({ matched: 3, max: 2 });
    });
});
