import { describe, expect, test } from "bun:test";
import { config } from "@core/config";
import { assessTiming, type TimingState } from "./timing";

const { jitterToleranceMs, streakThreshold, basePenaltyMs, maxPenaltyMs } =
    config.security.timing;

const BASE = 1_700_000_000_000;

const state = (over: Partial<TimingState> = {}): TimingState => ({
    lastAt: BASE,
    streak: 0,
    expected: 15000,
    ...over,
});

/** A placement landing `drift` ms off the deadline the player was served. */
const at = (s: TimingState, drift: number) => s.lastAt + s.expected + drift;

describe("assessTiming", () => {
    test("counts a placement that lands on the cooldown boundary", () => {
        const s = state();

        expect(assessTiming(s, at(s, 0)).streak).toBe(1);
        expect(assessTiming(s, at(s, jitterToleranceMs)).streak).toBe(1);
    });

    test("resets the streak on anything human-looking", () => {
        const s = state({ streak: 4 });

        expect(assessTiming(s, at(s, jitterToleranceMs + 1)).streak).toBe(0);
        // Early counts as human too - it is precision that is the signal.
        expect(assessTiming(s, at(s, 2000)).streak).toBe(0);
    });

    test("charges nothing below the streak threshold", () => {
        const s = state({ streak: streakThreshold - 2 });

        expect(assessTiming(s, at(s, 0)).penalty).toBe(0);
    });

    test("escalates once the streak is established, up to the cap", () => {
        const s = state({ streak: streakThreshold - 1 });
        expect(assessTiming(s, at(s, 0)).penalty).toBe(basePenaltyMs);

        const later = state({ streak: streakThreshold });
        expect(assessTiming(later, at(later, 0)).penalty).toBe(
            basePenaltyMs * 2,
        );

        const far = state({ streak: streakThreshold + 1000 });
        expect(assessTiming(far, at(far, 0)).penalty).toBe(maxPenaltyMs);
    });

    /**
     * The reason `expected` is stored per player rather than read off the
     * season. A player who was charged a penalised cooldown last time waits
     * that long - and against the season's base that honest wait reads as a
     * drift of exactly the penalty, which is either a false accusation or a
     * free pass depending on which side of the tolerance it lands.
     *
     * Here the player was served base + penalty and waited precisely that.
     * Judged against what they were actually given, it is suspicious; judged
     * against the season's base it would look like a human miss.
     */
    test("judges the interval against what the player was charged", () => {
        const base = 15000;
        const served = base + basePenaltyMs;

        const s = state({ expected: served, streak: streakThreshold });
        const now = s.lastAt + served;

        expect(assessTiming(s, now).driftMs).toBe(0);
        expect(assessTiming(s, now).streak).toBe(streakThreshold + 1);

        // What the old code did: same placement, measured against the base.
        const naive = state({ expected: base, streak: streakThreshold });
        expect(assessTiming(naive, now).driftMs).toBe(basePenaltyMs);
        expect(assessTiming(naive, now).streak).toBe(0);
    });
});
