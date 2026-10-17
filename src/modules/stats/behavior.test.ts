import { describe, expect, test } from "bun:test";
import { sprtBehavior, sprtVerdict } from "./behavior";

// The calibrated pairs config.stats.sprt.* default to, so these tests read
// the same way the real thresholds do rather than arbitrary numbers.
const RECLAIM_P0 = 0.15;
const RECLAIM_P1 = 0.35;
const RUN_P0 = 0.4;
const RUN_P1 = 0.15;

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
        // 40/100 = 40%, clearly past the 35% p1.
        expect(sprtVerdict(40, 100, RECLAIM_P0, RECLAIM_P1, 0.05, 0.05)).toBe(
            "suspicious",
        );
    });

    test("reaches ordinary once the rate is clearly at or below p0", () => {
        // 10/100 = 10%, clearly under the 15% p0.
        expect(sprtVerdict(10, 100, RECLAIM_P0, RECLAIM_P1, 0.05, 0.05)).toBe(
            "ordinary",
        );
    });

    test("stays undecided near the break-even rate", () => {
        // 24/100 = 24%, on the 0.240 break-even between the hypotheses.
        expect(sprtVerdict(24, 100, RECLAIM_P0, RECLAIM_P1, 0.05, 0.05)).toBe(
            "undecided",
        );
    });

    /* The accounts the first calibration got wrong, from the "Summer 2026"
     * replay: on a busy account the break-even rate is the threshold, and it
     * used to sit inside the honest population. */
    test("calls the season's big artists and heavy reclaimers ordinary", () => {
        // 83,045 placements at a 0.369 run rate - a multi-colour artist.
        expect(sprtVerdict(30_644, 83_044, RUN_P0, RUN_P1, 0.05, 0.05)).toBe(
            "ordinary",
        );
        // 34,678 placements reclaiming 22% of them - the honest tail.
        expect(
            sprtVerdict(7_629, 34_678, RECLAIM_P0, RECLAIM_P1, 0.05, 0.05),
        ).toBe("ordinary");
    });

    test("still calls the season's two outliers suspicious", () => {
        // 460 colours over 602 placements.
        expect(sprtVerdict(61, 601, RUN_P0, RUN_P1, 0.05, 0.05)).toBe(
            "suspicious",
        );
        // 86 reclaims over 325 placements.
        expect(sprtVerdict(86, 325, RECLAIM_P0, RECLAIM_P1, 0.05, 0.05)).toBe(
            "suspicious",
        );
    });

    test("works the same way when p1 is below p0, for a low-rate signal", () => {
        // runRate: suspicious means *low*, not high - p1 (0.15) < p0 (0.4).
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
        const result = sprtBehavior(40, 100, 10, 1000);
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
