import { describe, expect, test } from "bun:test";
import type { RecordingEvent } from "@modules/canvas/reader";
import { aggregateSeason } from "./aggregate";

const AT = 1_700_000_000_000;

/* Player ids are snowflakes, never small integers - the 1..255 band is
 * reserved for game modes, and `aggregateSeason` now skips it (see
 * modes/authors.ts). Fixtures use snowflake-shaped ids so they exercise the
 * same path a real season does. */
const ALICE = 900_000_000_000_000_001n;
const BOB = 900_000_000_000_000_002n;
const CAROL = 900_000_000_000_000_003n;

/** Feeds a hand-built event list - no filesystem, no database. */
async function* stream(events: RecordingEvent[]) {
    for (const event of events) yield event;
}

const px = (
    x: number,
    y: number,
    author: bigint | null,
    tag: bigint | null = null,
    color = 0x112233,
) => ({
    x,
    y,
    color,
    author: author === null ? undefined : (author as never),
    tag: tag === null ? undefined : (tag as never),
});

const sized = (width: number, height: number): RecordingEvent => ({
    type: "resize",
    minX: 0,
    minY: 0,
    width,
    height,
    pixels: [],
    at: AT,
});

const delta = (at: number | null, changes: object[]): RecordingEvent => ({
    type: "delta",
    at,
    changes: changes as never,
});

describe("aggregateSeason", () => {
    test("counts every placement but only the last owner survives", async () => {
        const result = await aggregateSeason(
            stream([
                sized(4, 4),
                delta(AT, [px(0, 0, ALICE)]),
                // Same pixel taken over by someone else.
                delta(AT + 15_000, [px(0, 0, BOB)]),
            ]),
        );

        expect(result.totalPlaced).toBe(2);
        expect(result.totalSurvived).toBe(1);

        expect(result.authors.get(ALICE)).toMatchObject({
            placed: 1,
            survived: 0,
        });
        expect(result.authors.get(BOB)).toMatchObject({
            placed: 1,
            survived: 1,
        });
    });

    test("tracks first and last placement times", async () => {
        const result = await aggregateSeason(
            stream([
                sized(4, 4),
                delta(AT, [px(0, 0, ALICE)]),
                delta(AT + 60_000, [px(1, 0, ALICE)]),
                delta(AT + 120_000, [px(2, 0, ALICE)]),
            ]),
        );

        expect(result.authors.get(ALICE)).toMatchObject({
            placed: 3,
            firstAt: AT,
            lastAt: AT + 120_000,
        });
    });

    test("a resize keyframe carries ownership across without double counting", async () => {
        const result = await aggregateSeason(
            stream([
                sized(2, 2),
                delta(AT, [px(1, 1, ALICE)]),
                /* The expansion carries the whole canvas forward. It must not
                 * count as a placement - and the pixel it restates is the one
                 * already counted, at the coordinate it was already at, which
                 * is what used to need saying and no longer does. */
                {
                    type: "resize",
                    minX: 0,
                    minY: 0,
                    width: 4,
                    height: 4,
                    pixels: [px(1, 1, ALICE)] as never,
                    at: AT,
                },
                delta(AT + 15_000, [px(2, 1, BOB)]),
            ]),
        );

        // One real placement each; the keyframe added none.
        expect(result.totalPlaced).toBe(2);
        expect(result.totalSurvived).toBe(2);
        expect(result.authors.get(ALICE)).toMatchObject({
            placed: 1,
            survived: 1,
        });
        expect(result.width).toBe(4);
    });

    test("keeps per-tag totals from the tag carried at placement time", async () => {
        const result = await aggregateSeason(
            stream([
                sized(4, 4),
                delta(AT, [px(0, 0, ALICE, 10n), px(1, 0, BOB, 20n)]),
                // Author 1 switches tags mid-season.
                delta(AT + 15_000, [px(2, 0, ALICE, 20n)]),
            ]),
        );

        expect(result.tags.get(10n)).toMatchObject({ placed: 1, survived: 1 });
        expect(result.tags.get(20n)).toMatchObject({ placed: 2, survived: 2 });

        // lastTag reflects where they ended up, not where they started.
        expect(result.authors.get(ALICE)!.lastTag).toBe(20n);
    });

    test("gives a row to someone whose art predates the recording's keyframe", async () => {
        /* Their pixels arrive via the sizing keyframe with no delta of their
         * own - without a row, surviving art would belong to nobody. */
        const result = await aggregateSeason(
            stream([
                {
                    type: "resize",
                    minX: 0,
                    minY: 0,
                    width: 2,
                    height: 2,
                    pixels: [px(0, 0, ALICE)] as never,
                    at: AT,
                },
                delta(AT, [px(1, 0, BOB)]),
            ]),
        );

        expect(result.authors.get(ALICE)).toMatchObject({
            placed: 0,
            survived: 1,
        });
        expect(result.totalPlaced).toBe(1);
    });

    test("ignores unauthored changes, which are moderator fills", async () => {
        const result = await aggregateSeason(
            stream([sized(4, 4), delta(AT, [px(0, 0, null), px(1, 0, ALICE)])]),
        );

        expect(result.totalPlaced).toBe(1);
        expect(result.authors.size).toBe(1);
        // The fill still owns its pixel, it just belongs to no player total.
        expect(result.totalSurvived).toBe(1);
    });

    test("survives a legacy delta carrying no timestamp", async () => {
        const result = await aggregateSeason(
            stream([sized(4, 4), delta(null, [px(0, 0, ALICE)])]),
        );

        expect(result.authors.get(ALICE)).toMatchObject({
            placed: 1,
            firstAt: 0,
            lastAt: 0,
        });
    });

    test("drops changes addressed outside the canvas", async () => {
        const result = await aggregateSeason(
            stream([sized(2, 2), delta(AT, [px(99, 0, ALICE)])]),
        );

        // Counted as a placement, but it owns nothing - same as the canvas'
        // own replay, which silently drops out-of-bounds ids.
        expect(result.totalSurvived).toBe(0);
    });
});
