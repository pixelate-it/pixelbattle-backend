import { describe, expect, test } from "bun:test";
import Long from "long";
import type { PixelData } from "@proto";
import type { RecordingEvent } from "./reader";
import { BLANK_COLOR, planRollback, rollbackTargets } from "./rollback";
import type { PixelMeta } from "./types";

const NOW = 1_700_000_000_000;
const CUTOFF = NOW - 3 * 60 * 60 * 1000;

/** The offender. */
const BOT = 66n;
const HUMAN = 7n;

const meta = (
    id: number,
    author: bigint | null,
    placedAt: number | null,
): [number, PixelMeta] => [id, { id, author, tag: null, placedAt }];

const px = (
    id: number,
    color: number,
    author: bigint | null = null,
    tag: bigint | null = null,
): PixelData => ({
    id,
    color,
    ...(author === null ? {} : { author: Long.fromBigInt(author) }),
    ...(tag === null ? {} : { tag: Long.fromBigInt(tag) }),
});

async function* stream(events: RecordingEvent[]) {
    for (const event of events) yield event;
}

const plan = (events: RecordingEvent[], targets: Iterable<number>) =>
    planRollback(stream(events), new Set(targets), CUTOFF);

describe("rollbackTargets", () => {
    test("takes only the offender's pixels from inside the window", () => {
        const pixels = new Map([
            meta(0, BOT, CUTOFF + 1000),
            meta(1, BOT, CUTOFF - 1000),
            meta(2, HUMAN, CUTOFF + 1000),
            meta(3, null, CUTOFF + 1000),
        ]);

        expect([...rollbackTargets(pixels, BOT, CUTOFF)]).toEqual([0]);
    });

    test("skips pixels whose time is unknown or only a bound", () => {
        /* Both cases mean the pixel came back from a keyframe, which only ever
         * happens across an expansion - older than any rollback window. */
        const pixels = new Map([
            meta(0, BOT, null),
            meta(1, BOT, -(CUTOFF + 1000)),
            meta(2, BOT, CUTOFF + 1000),
        ]);

        expect([...rollbackTargets(pixels, BOT, CUTOFF)]).toEqual([2]);
    });

    test("treats the cutoff itself as inside the window", () => {
        const pixels = new Map([meta(0, BOT, CUTOFF)]);

        expect([...rollbackTargets(pixels, BOT, CUTOFF)]).toEqual([0]);
    });
});

describe("planRollback", () => {
    test("restores the state a pixel held at the cutoff", async () => {
        const { restore } = await plan(
            [
                {
                    type: "delta",
                    at: CUTOFF - 60_000,
                    changes: [px(0, 0x112233, HUMAN, 9n)],
                },
                // The offender's own work, after the cutoff - ignored.
                {
                    type: "delta",
                    at: CUTOFF + 60_000,
                    changes: [px(0, 0x000000, BOT)],
                },
            ],
            [0],
        );

        expect(restore).toEqual([
            {
                id: 0,
                color: 0x112233,
                author: HUMAN,
                tag: 9n,
                // A bound, never an exact time - see RestoredPixel.
                placedAt: -(CUTOFF - 60_000),
            },
        ]);
    });

    test("blanks a pixel that was never painted before the cutoff", async () => {
        const { restore } = await plan(
            [
                {
                    type: "delta",
                    at: CUTOFF + 60_000,
                    changes: [px(5, 0x000000, BOT)],
                },
            ],
            [5],
        );

        expect(restore).toEqual([
            {
                id: 5,
                color: BLANK_COLOR,
                author: null,
                tag: null,
                placedAt: null,
            },
        ]);
    });

    test("splits a delta that straddles the cutoff by each pixel's offset", async () => {
        /* A delta's timestamp is its flush, so a single chunk holds placements
         * from both sides of the cutoff. Without the per-pixel offset the whole
         * window would quantise to one instant and the wrong half would win. */
        const { restore } = await plan(
            [
                {
                    type: "delta",
                    at: CUTOFF + 10_000,
                    changes: [
                        // Placed 11s before the flush, so 1s *before* the cutoff.
                        { ...px(0, 0x112233, HUMAN), offset: 11_000 },
                        // Placed 5s before the flush, so after it.
                        { ...px(0, 0x000000, BOT), offset: 5_000 },
                    ],
                },
            ],
            [0],
        );

        expect(restore[0]).toMatchObject({ color: 0x112233, author: HUMAN });
    });

    test("takes a legacy delta with no timestamp as older than any window", async () => {
        const { restore } = await plan(
            [{ type: "delta", at: null, changes: [px(0, 0x445566, HUMAN)] }],
            [0],
        );

        expect(restore[0]).toMatchObject({
            color: 0x445566,
            author: HUMAN,
            placedAt: null,
        });
    });

    test("refuses when the canvas was expanded after the cutoff", async () => {
        /* Ids are y * width + x, so an expansion re-addresses everything. The
         * live canvas' ids and the pre-expansion state cannot be lined up, and
         * the recording does not say which anchor was used.
         *
         * The opening sizing keyframe is what makes the second one an
         * expansion - a recording always has the first. */
        const { expandedAfterCutoff } = await plan(
            [
                {
                    type: "resize",
                    at: CUTOFF - 60_000,
                    width: 10,
                    height: 10,
                    pixels: [],
                },
                {
                    type: "resize",
                    at: CUTOFF + 60_000,
                    width: 20,
                    height: 20,
                    pixels: [],
                },
            ],
            [0],
        );

        expect(expandedAfterCutoff).toBe(true);
    });

    test("takes a window reaching past the start of the recording", async () => {
        /* The season's own opening keyframe is not an expansion, however far
         * back the window reaches. Reading it as one refused every rollback in
         * a game's first hours - which is exactly when one is wanted, and it
         * took the preview count down with it. */
        const { restore, expandedAfterCutoff } = await plan(
            [
                {
                    type: "resize",
                    at: CUTOFF + 60_000,
                    width: 10,
                    height: 10,
                    // Whatever the season opened with is newer than the cutoff.
                    pixels: [px(4, 0x111111, HUMAN)],
                },
                {
                    type: "delta",
                    at: CUTOFF + 120_000,
                    changes: [px(4, 0x000000, BOT)],
                },
            ],
            [4],
        );

        expect(expandedAfterCutoff).toBe(false);
        expect(restore).toEqual([
            {
                id: 4,
                color: BLANK_COLOR,
                author: null,
                tag: null,
                placedAt: null,
            },
        ]);
    });

    test("re-bases on an expansion that happened before the cutoff", async () => {
        /* A resize keyframe carries the whole canvas at the new addressing, so
         * everything before it is superseded - which is exactly what makes
         * tracking a fixed set of ids correct across one. */
        const { restore, expandedAfterCutoff } = await plan(
            [
                {
                    type: "resize",
                    at: CUTOFF - 120_000,
                    width: 4,
                    height: 4,
                    pixels: [],
                },
                {
                    type: "delta",
                    at: CUTOFF - 90_000,
                    changes: [px(3, 0xaabbcc, HUMAN)],
                },
                {
                    type: "resize",
                    at: CUTOFF - 60_000,
                    width: 8,
                    height: 8,
                    // Same art, new coordinates.
                    pixels: [px(9, 0xaabbcc, HUMAN)],
                },
            ],
            [3, 9],
        );

        expect(expandedAfterCutoff).toBe(false);

        /* Id 3 held art before the expansion, but the keyframe reset the world
         * and did not carry anything at 3 - so it reverts to blank rather than
         * to a color that belongs to a different pixel now. */
        expect(restore).toEqual([
            {
                id: 3,
                color: BLANK_COLOR,
                author: null,
                tag: null,
                placedAt: null,
            },
            {
                id: 9,
                color: 0xaabbcc,
                author: HUMAN,
                tag: null,
                placedAt: -(CUTOFF - 60_000),
            },
        ]);
    });

    test("stops at a keyframe from after the cutoff", async () => {
        const { restore } = await plan(
            [
                {
                    type: "delta",
                    at: CUTOFF - 1000,
                    changes: [px(0, 0x112233, HUMAN)],
                },
                {
                    type: "keyframe",
                    at: CUTOFF + 1000,
                    pixels: [px(0, 0x000000, BOT)],
                },
            ],
            [0],
        );

        expect(restore[0]).toMatchObject({ color: 0x112233, author: HUMAN });
    });

    test("keeps only the targeted ids, whatever the recording holds", async () => {
        const { restore } = await plan(
            [
                {
                    type: "delta",
                    at: CUTOFF - 1000,
                    changes: [
                        px(0, 0x111111, HUMAN),
                        px(1, 0x222222, HUMAN),
                        px(2, 0x333333, HUMAN),
                    ],
                },
            ],
            [1],
        );

        expect(restore).toHaveLength(1);
        expect(restore[0]!.id).toBe(1);
    });

    test("reads an unauthored pixel back as unowned rather than as user 0", async () => {
        // A moderator fill writes author 0 on the wire, not an absent field.
        const { restore } = await plan(
            [
                {
                    type: "delta",
                    at: CUTOFF - 1000,
                    changes: [{ ...px(0, 0x112233), author: Long.ZERO }],
                },
            ],
            [0],
        );

        expect(restore[0]).toMatchObject({ author: null, tag: null });
    });
});
