import { describe, expect, test } from "bun:test";
import type { RecordingEvent } from "@modules/canvas";
import {
    aggregateSeason,
    colorEntropy,
    stdDev,
    trajectoryCorrelation,
} from "./aggregate";

const AT = 1_700_000_000_000;

/* Player ids are snowflakes, never small integers - the 1..255 band is
 * reserved for game modes, and `aggregateSeason` now skips it (see
 * modes/authors.ts). Fixtures use snowflake-shaped ids so they exercise the
 * same path a real season does. */
const ALICE = 900_000_000_000_000_001n;
const BOB = 900_000_000_000_000_002n;
const CHARLIE = 900_000_000_000_000_003n;
/** A mode's author id, reserved 1..255 - see modes/authors.ts. */
const INFECTION = 1n;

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

const sized = (
    width: number,
    height: number,
    minX = 0,
    minY = 0,
): RecordingEvent => ({
    type: "resize",
    minX,
    minY,
    width,
    height,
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

    test("a resize carries ownership across without double counting", async () => {
        const result = await aggregateSeason(
            stream([
                sized(2, 2),
                delta(AT, [px(1, 1, ALICE)]),
                /* The expansion says only where the canvas now is. Alice's
                 * pixel keeps its coordinate and its count - there is nothing
                 * to restate, so there is nothing that could be counted a
                 * second time. */
                sized(4, 4, -2, -2),
                // Into the space the expansion added, which is negative.
                delta(AT + 15_000, [px(-2, -2, BOB)]),
            ]),
        );

        // One real placement each; the resize added none.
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

    describe("colour entropy and run-rate (plans/unsteady-hand-plan.md Phase 1)", () => {
        test("the same colour five times in a row: near-zero entropy, full run rate", async () => {
            const result = await aggregateSeason(
                stream([
                    sized(4, 4),
                    delta(AT, [px(0, 0, ALICE, null, 0xff0000)]),
                    delta(AT + 1000, [px(1, 0, ALICE, null, 0xff0000)]),
                    delta(AT + 2000, [px(2, 0, ALICE, null, 0xff0000)]),
                    delta(AT + 3000, [px(3, 0, ALICE, null, 0xff0000)]),
                    delta(AT + 4000, [px(0, 1, ALICE, null, 0xff0000)]),
                ]),
            );

            const tally = result.authors.get(ALICE)!;
            expect(tally.behavior.sameColorRuns).toBe(4);
            expect(colorEntropy(tally.behavior.colorCounts)).toBeCloseTo(
                0,
                10,
            );
        });

        test("five different colours: entropy is log2(5), no runs", async () => {
            const colors = [0x100000, 0x200000, 0x300000, 0x400000, 0x500000];
            const result = await aggregateSeason(
                stream([
                    sized(4, 4),
                    delta(
                        AT,
                        colors.map((c, i) =>
                            px(i % 4, (i / 4) | 0, ALICE, null, c),
                        ),
                    ),
                ]),
            );

            const tally = result.authors.get(ALICE)!;
            expect(tally.behavior.sameColorRuns).toBe(0);
            expect(colorEntropy(tally.behavior.colorCounts)).toBeCloseTo(
                Math.log2(5),
                10,
            );
        });
    });

    describe("interval standard deviation (Phase 1)", () => {
        test("is zero for perfectly regular spacing", async () => {
            const result = await aggregateSeason(
                stream([
                    sized(4, 4),
                    delta(AT, [px(0, 0, ALICE)]),
                    delta(AT + 1000, [px(1, 0, ALICE)]),
                    delta(AT + 2000, [px(2, 0, ALICE)]),
                ]),
            );

            const tally = result.authors.get(ALICE)!;
            // Three placements -> two intervals, both exactly 1000ms.
            expect(tally.behavior.intervalCount).toBe(2);
            expect(stdDev(tally.behavior.intervalCount, tally.behavior.intervalM2)).toBeCloseTo(
                0,
                10,
            );
        });

        test("reflects irregular spacing", async () => {
            const result = await aggregateSeason(
                stream([
                    sized(4, 4),
                    delta(AT, [px(0, 0, ALICE)]),
                    delta(AT + 1000, [px(1, 0, ALICE)]),
                    delta(AT + 5000, [px(2, 0, ALICE)]),
                ]),
            );

            const tally = result.authors.get(ALICE)!;
            // Intervals 1000 and 4000 -> mean 2500, population stddev 1500.
            expect(stdDev(tally.behavior.intervalCount, tally.behavior.intervalM2)).toBeCloseTo(
                1500,
                6,
            );
        });

        test("a placement with no timestamp doesn't count toward it", async () => {
            const result = await aggregateSeason(
                stream([
                    sized(4, 4),
                    delta(AT, [px(0, 0, ALICE)]),
                    delta(null, [px(1, 0, ALICE)]),
                    delta(AT + 1000, [px(2, 0, ALICE)]),
                ]),
            );

            // prevAt stays at AT through the undated delta, so only one real
            // interval (1000ms) is ever measured.
            expect(result.authors.get(ALICE)!.behavior.intervalCount).toBe(1);
        });
    });

    describe("reclaim (Phase 2)", () => {
        test("reclaiming a pixel quickly after it was taken counts as fast", async () => {
            const result = await aggregateSeason(
                stream([
                    sized(4, 4),
                    delta(AT, [px(0, 0, ALICE)]),
                    delta(AT + 10_000, [px(0, 0, BOB)]),
                    // 500ms after Bob took it - default threshold is 3000ms.
                    delta(AT + 10_500, [px(0, 0, ALICE)]),
                ]),
            );

            const tally = result.authors.get(ALICE)!;
            expect(tally.behavior.reclaimCount).toBe(1);
            expect(tally.behavior.fastReclaimCount).toBe(1);
        });

        test("reclaiming a pixel slowly doesn't count as fast", async () => {
            const result = await aggregateSeason(
                stream([
                    sized(4, 4),
                    delta(AT, [px(0, 0, ALICE)]),
                    delta(AT + 10_000, [px(0, 0, BOB)]),
                    delta(AT + 10_000 + 3_600_000, [px(0, 0, ALICE)]),
                ]),
            );

            const tally = result.authors.get(ALICE)!;
            expect(tally.behavior.reclaimCount).toBe(1);
            expect(tally.behavior.fastReclaimCount).toBe(0);
        });

        test("repainting your own untouched pixel is not a reclaim", async () => {
            const result = await aggregateSeason(
                stream([
                    sized(4, 4),
                    delta(AT, [px(0, 0, ALICE)]),
                    delta(AT + 1000, [px(0, 0, ALICE)]),
                ]),
            );

            expect(result.authors.get(ALICE)!.behavior.reclaimCount).toBe(0);
        });

        test("a third party taking the pixel isn't credited to anyone as a reclaim", async () => {
            const result = await aggregateSeason(
                stream([
                    sized(4, 4),
                    delta(AT, [px(0, 0, ALICE)]),
                    delta(AT + 1000, [px(0, 0, BOB)]),
                    delta(AT + 2000, [px(0, 0, CHARLIE)]),
                ]),
            );

            expect(result.authors.get(ALICE)!.behavior.reclaimCount).toBe(0);
            expect(result.authors.get(BOB)!.behavior.reclaimCount).toBe(0);
            expect(result.authors.get(CHARLIE)!.behavior.reclaimCount).toBe(0);
        });

        test("a moderator fill between two of your own placements is not a reclaim", async () => {
            const result = await aggregateSeason(
                stream([
                    sized(4, 4),
                    delta(AT, [px(0, 0, ALICE)]),
                    delta(AT + 1000, [px(0, 0, null)]), // unauthored fill
                    delta(AT + 1500, [px(0, 0, ALICE)]),
                ]),
            );

            expect(result.authors.get(ALICE)!.behavior.reclaimCount).toBe(0);
        });

        test("a mode painting over you between two of your own placements is not a reclaim", async () => {
            const result = await aggregateSeason(
                stream([
                    sized(4, 4),
                    delta(AT, [px(0, 0, ALICE)]),
                    delta(AT + 1000, [px(0, 0, INFECTION)]),
                    delta(AT + 1500, [px(0, 0, ALICE)]),
                ]),
            );

            expect(result.authors.get(ALICE)!.behavior.reclaimCount).toBe(0);
        });

        test("survives a resize between the two halves of a reclaim", async () => {
            const result = await aggregateSeason(
                stream([
                    sized(4, 4),
                    delta(AT, [px(1, 1, ALICE)]),
                    delta(AT + 1000, [px(1, 1, BOB)]),
                    // Alice's pixel keeps its coordinate through the expansion.
                    sized(8, 8, -2, -2),
                    delta(AT + 1500, [px(1, 1, ALICE)]),
                ]),
            );

            const tally = result.authors.get(ALICE)!;
            expect(tally.behavior.reclaimCount).toBe(1);
            expect(tally.behavior.fastReclaimCount).toBe(1);
        });

        /**
         * The bug this guards: `own()` used to leave `takenAt[id]` at
         * whatever it held before whenever a change of ownership carried no
         * timestamp - here, Bob's acquisition. Alice's later reclaim would
         * then compute its latency against *her own* much older placement
         * instead of Bob's (unknown) one, poisoning reclaimLatencyMean/M2
         * with a bogus, effectively-random value for the rest of the season.
         */
        test("a reclaim through an acquisition with no known time is counted but not timed", async () => {
            const result = await aggregateSeason(
                stream([
                    sized(4, 4),
                    delta(AT, [px(0, 0, ALICE)]),
                    // Bob takes it, but this delta carries no timestamp at
                    // all - the pre-offset-tracking format the bug lived on.
                    delta(null, [px(0, 0, BOB)]),
                    delta(AT + 1000, [px(0, 0, ALICE)]),
                ]),
            );

            const tally = result.authors.get(ALICE)!.behavior;

            // Still recognised as a reclaim - the ownership pattern alone
            // says so, independent of whether the timing is known.
            expect(tally.reclaimCount).toBe(1);
            // But nothing here can say how fast it was, so it must not
            // silently compute one from an unrelated, older timestamp.
            expect(tally.fastReclaimCount).toBe(0);
            expect(tally.reclaimLatencyCount).toBe(0);
        });
    });

    describe("trajectory correlation (Phase 3)", () => {
        test("a strict left-to-right scan correlates order with x", async () => {
            const result = await aggregateSeason(
                stream([
                    sized(10, 10),
                    delta(AT, [
                        px(0, 0, ALICE),
                        px(1, 0, ALICE),
                        px(2, 0, ALICE),
                        px(3, 0, ALICE),
                        px(4, 0, ALICE),
                    ]),
                ]),
            );

            const tally = result.authors.get(ALICE)!;
            expect(trajectoryCorrelation(tally.behavior)).toBeCloseTo(1, 6);
        });

        test("an oscillating order barely correlates with position", async () => {
            // Deterministic, not Math.random() - alternates up and down
            // rather than trending, which is the point.
            const xs = [0, 9, 1, 8, 2, 7, 3, 6, 4, 5];
            const result = await aggregateSeason(
                stream([
                    sized(10, 10),
                    delta(
                        AT,
                        // y held constant - only x's oscillation is under test.
                        xs.map((x) => px(x, 0, ALICE)),
                    ),
                ]),
            );

            const tally = result.authors.get(ALICE)!;
            expect(trajectoryCorrelation(tally.behavior)!).toBeLessThan(0.3);
        });

        test("is null below the two-placement floor", async () => {
            const result = await aggregateSeason(
                stream([sized(4, 4), delta(AT, [px(0, 0, ALICE)])]),
            );

            expect(
                trajectoryCorrelation(result.authors.get(ALICE)!.behavior),
            ).toBe(null);
        });
    });
});
