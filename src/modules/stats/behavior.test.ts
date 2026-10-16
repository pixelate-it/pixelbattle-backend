import { describe, expect, test } from "bun:test";
import { sprtBehavior, sprtVerdict } from "./behavior";

// The calibrated pairs config.stats.sprt.* default to, so these tests read
// the same way the real thresholds do rather than arbitrary numbers.
const RECLAIM_P0 = 0.046;
const RECLAIM_P1 = 0.115;
const RUN_P0 = 0.947;
const RUN_P1 = 0.3;

describe("sprtVerdict", () => {
    test("is undecided with no trials at all", () => {
        expect(sprtVerdict(0, 0, RECLAIM_P0, RECLAIM_P1, 0.05, 0.05)).toBe(
            "undecided",
        );
    });

    test("stays undecided on too little data even at an elevated raw ratio", () => {
        // 0/5 - nowhere near enough trials to clear either boundary.
        expect(sprtVerdict(0, 5, RECLAIM_P0, RECLAIM_P1, 0.05, 0.05)).toBe(
            "undecided",
        );
    });

    test("reaches suspicious once the rate is clearly past p1", () => {
        // 15/100 = 15%, clearly past the 11.5% p1.
        expect(sprtVerdict(15, 100, RECLAIM_P0, RECLAIM_P1, 0.05, 0.05)).toBe(
            "suspicious",
        );
    });

    test("reaches ordinary once the rate is clearly at or below p0", () => {
        // 2/100 = 2%, clearly under the 4.6% p0.
        expect(sprtVerdict(2, 100, RECLAIM_P0, RECLAIM_P1, 0.05, 0.05)).toBe(
            "ordinary",
        );
    });

    test("stays undecided between p0 and p1, even with plenty of data", () => {
        // 5/100 = 5%, sitting between the 4.6% and 11.5% hypotheses.
        expect(sprtVerdict(5, 100, RECLAIM_P0, RECLAIM_P1, 0.05, 0.05)).toBe(
            "undecided",
        );
    });

    test("works the same way when p1 is below p0, for a low-rate signal", () => {
        // runRate: suspicious means *low*, not high - p1 (0.3) < p0 (0.947).
        expect(sprtVerdict(10, 1000, RUN_P0, RUN_P1, 0.05, 0.05)).toBe(
            "suspicious",
        );
        expect(sprtVerdict(950, 1000, RUN_P0, RUN_P1, 0.05, 0.05)).toBe(
            "ordinary",
        );
    });
});

describe("sprtBehavior", () => {
    test("reads reclaimRate and runRate independently", () => {
        const result = sprtBehavior(15, 100, 10, 1000);
        expect(result.reclaimRate).toBe("suspicious");
        expect(result.runRate).toBe("suspicious");
    });

    /* Two colour changes in a newcomer's first three placements cleared the
     * upper bound on their own and put them on the Academy's list. */
    test("is undecided on too few trials, whatever the ratio says", () => {
        expect(sprtBehavior(0, 3, 0, 2).runRate).toBe("undecided");
        expect(sprtBehavior(3, 10, 0, 2).reclaimRate).toBe("undecided");
    });
});
