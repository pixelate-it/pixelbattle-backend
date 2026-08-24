import { describe, expect, test } from "bun:test";
import { flagBehavior, sprtBehavior, sprtVerdict, wilsonInterval } from "./behavior";

// The calibrated pairs config.stats.sprt.* default to, so these tests read
// the same way the real thresholds do rather than arbitrary numbers.
const RECLAIM_P0 = 0.046;
const RECLAIM_P1 = 0.115;
const RUN_P0 = 0.947;
const RUN_P1 = 0.3;

describe("wilsonInterval", () => {
    test("is null with no opportunities at all", () => {
        expect(wilsonInterval(0, 0)).toBe(null);
    });

    test("covers almost the whole range at n=1 - not enough data to say anything", () => {
        const zero = wilsonInterval(0, 1)!;
        expect(zero.lower).toBeCloseTo(0, 6);
        expect(zero.upper).toBeGreaterThan(0.7);

        const one = wilsonInterval(1, 1)!;
        expect(one.upper).toBeCloseTo(1, 6);
        expect(one.lower).toBeLessThan(0.3);
    });

    test("narrows around the true ratio as n grows", () => {
        const interval = wilsonInterval(50, 100)!;
        expect(interval.lower).toBeCloseTo(0.4038, 3);
        expect(interval.upper).toBeCloseTo(0.5962, 3);
        expect(interval.upper - interval.lower).toBeLessThan(0.2);
    });
});

describe("flagBehavior", () => {
    test("flags a high reclaim rate once there is enough data to trust it", () => {
        // 20/100 = 0.20 raw, Wilson lower bound ~0.133 - clears the 0.115 default.
        const flags = flagBehavior(20, 100, 0, 1);
        expect(flags.highReclaimRate).toBe(true);
    });

    test("does not flag the same 0.2 raw ratio on too little data", () => {
        // 2/10 = 0.20 raw too, but n=10 leaves the Wilson lower bound ~0.057 -
        // this is exactly the case the interval exists for: the same ratio
        // reads as "not enough evidence" rather than "confirmed elevated".
        const flags = flagBehavior(2, 10, 0, 1);
        expect(flags.highReclaimRate).toBe(false);
    });

    test("flags a low run rate once there is enough data to trust it", () => {
        // 5/1000 = 0.005 raw, Wilson upper bound ~0.012 - well under 0.3.
        const flags = flagBehavior(0, 1, 5, 1000);
        expect(flags.lowRunRate).toBe(true);
    });

    test("does not flag an ordinary run rate", () => {
        // 900/1000 = 0.9, nowhere near the low-run-rate side.
        const flags = flagBehavior(0, 1, 900, 1000);
        expect(flags.lowRunRate).toBe(false);
    });

    test("the two flags are independent", () => {
        // High reclaim rate AND low run rate, enough data for both.
        const flags = flagBehavior(20, 100, 5, 1000);
        expect(flags.highReclaimRate).toBe(true);
        expect(flags.lowRunRate).toBe(true);
    });
});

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
});
