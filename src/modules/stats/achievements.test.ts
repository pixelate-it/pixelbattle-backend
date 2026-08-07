import { describe, expect, test } from "bun:test";
import {
    achievements,
    EDGE_WINDOW_MS,
    lifetimeAchievements,
    MARATHON_MS,
    MIN_RANKED_PLAYERS,
    normalizeAchievements,
    seasonAchievements,
    type Achievement,
    type SeasonContext,
} from "./achievements";

const START = 1_700_000_000_000;
const END = START + 7 * 24 * 60 * 60 * 1000;

const context = (over: Partial<SeasonContext> = {}): SeasonContext => ({
    rank: 50,
    placed: 10,
    survived: 1,
    // Mid-season by default, so no timing award fires unless asked for.
    firstAt: START + 24 * 60 * 60 * 1000,
    lastAt: START + 25 * 60 * 60 * 1000,
    tag: null,
    players: 100,
    startedAt: START,
    endedAt: END,
    timed: true,
    ...over,
});

const earned = (over: Partial<SeasonContext> = {}): Achievement[] =>
    achievements.decode(seasonAchievements(context(over)));

describe("seasonAchievements", () => {
    test("awards nothing to an unremarkable season", () => {
        expect(earned()).toEqual([]);
    });

    test("stacks the placing awards downwards", () => {
        expect(earned({ rank: 1 })).toEqual(["champion", "podium", "top-ten"]);
        expect(earned({ rank: 3 })).toEqual(["podium", "top-ten"]);
        expect(earned({ rank: 10 })).toEqual(["top-ten"]);
        expect(earned({ rank: 11 })).toEqual([]);
    });

    test("hands out no placing award in a season too small to rank", () => {
        /* Coming first out of three is not an achievement, and a test season
         * would otherwise mint a champion every time it ended. */
        expect(earned({ rank: 1, players: MIN_RANKED_PLAYERS - 1 })).toEqual(
            [],
        );

        expect(earned({ rank: 1, players: MIN_RANKED_PLAYERS })).toContain(
            "champion",
        );
    });

    test("awards volume and survival by threshold", () => {
        expect(earned({ placed: 999 })).not.toContain("dedication");
        expect(earned({ placed: 1_000 })).toContain("dedication");
        expect(earned({ placed: 5_000 })).toEqual(
            expect.arrayContaining(["dedication", "prolific"]),
        );

        expect(earned({ survived: 100 })).toContain("survivor");
        expect(earned({ survived: 1_000 })).toEqual(
            expect.arrayContaining(["survivor", "landlord"]),
        );
    });

    test("reads the season edges from the game's own bounds", () => {
        expect(earned({ firstAt: START + EDGE_WINDOW_MS })).toContain(
            "early-bird",
        );
        expect(earned({ firstAt: START + EDGE_WINDOW_MS + 1 })).not.toContain(
            "early-bird",
        );

        expect(earned({ lastAt: END - EDGE_WINDOW_MS })).toContain(
            "last-stand",
        );
        expect(earned({ lastAt: END - EDGE_WINDOW_MS - 1 })).not.toContain(
            "last-stand",
        );

        expect(
            earned({ firstAt: START, lastAt: START + MARATHON_MS }),
        ).toContain("marathon");
    });

    test("withholds every timing award when the row has no real times", () => {
        /* A recording whose deltas carry no timestamps leaves the aggregation
         * nothing to use but the season's own end - which would otherwise hand
         * "last-stand" to every player who ever took part in one. */
        const substituted = { firstAt: END, lastAt: END, timed: false };

        expect(earned(substituted)).toEqual([]);
        expect(earned({ ...substituted, timed: true })).toEqual(["last-stand"]);
    });

    test("counts a tag only for someone who actually painted", () => {
        expect(earned({ tag: 42n })).toContain("team-player");

        // Survived-only rows exist: their art predates the season's first flush.
        expect(earned({ tag: 42n, placed: 0 })).not.toContain("team-player");
    });
});

describe("lifetimeAchievements", () => {
    const lifetime = (
        placed: number,
        seasons: number,
        rows: (string | null)[] = [],
    ) =>
        achievements.decode(
            lifetimeAchievements({ placed, seasons, earned: rows }),
        );

    test("stacks the placement milestones", () => {
        expect(lifetime(0, 0)).toEqual([]);
        expect(lifetime(1, 1)).toEqual(["first-pixel"]);
        expect(lifetime(100, 1)).toEqual(["first-pixel", "hundred"]);
        expect(lifetime(100_000, 1)).toEqual([
            "first-pixel",
            "hundred",
            "thousand",
            "ten-thousand",
            "hundred-thousand",
        ]);
    });

    test("awards participation by season count", () => {
        expect(lifetime(1, 2)).not.toContain("veteran");
        expect(lifetime(1, 3)).toContain("veteran");
        expect(lifetime(1, 10)).toEqual(
            expect.arrayContaining(["veteran", "old-guard"]),
        );
    });

    test("folds in whatever the season rows earned", () => {
        const first = seasonAchievements(context({ rank: 1 }));
        const second = seasonAchievements(context({ survived: 1_000 }));

        expect(lifetime(1, 2, [first, second])).toEqual(
            expect.arrayContaining([
                "first-pixel",
                "champion",
                "podium",
                "top-ten",
                "survivor",
                "landlord",
            ]),
        );
    });

    test("is derived, so the same rows always give the same answer", () => {
        /* The whole reason the rollup recomputes instead of OR-ing in place:
         * a retry after a partial run must converge, not accumulate. */
        const rows = [seasonAchievements(context({ rank: 2 }))];

        expect(
            lifetimeAchievements({ placed: 500, seasons: 1, earned: rows }),
        ).toBe(
            lifetimeAchievements({
                placed: 500,
                seasons: 1,
                earned: rows,
            }),
        );
    });

    test("survives rows written before the field existed", () => {
        expect(lifetime(1, 1, [null, undefined as never, "", "junk"])).toEqual([
            "first-pixel",
        ]);
    });
});

describe("normalizeAchievements", () => {
    test("accepts the number the field used to be", () => {
        // Rows predating the string encoding hold the reserved number 0.
        expect(normalizeAchievements(0)).toBe("0");
        expect(normalizeAchievements(129)).toBe("129");
        expect(normalizeAchievements(null)).toBe("0");
        expect(normalizeAchievements(undefined)).toBe("0");
        expect(normalizeAchievements("7")).toBe("7");
    });
});

describe("the bit order", () => {
    test("is the persisted format, so this list must only ever grow", () => {
        /* If this fails, a flag was reordered or removed - every stored
         * bitfield now decodes to different achievements. Retire one by
         * replacing it with null in the constructor instead. */
        expect(achievements.all).toEqual([
            "first-pixel",
            "hundred",
            "thousand",
            "ten-thousand",
            "hundred-thousand",
            "veteran",
            "old-guard",
            "champion",
            "podium",
            "top-ten",
            "dedication",
            "prolific",
            "survivor",
            "landlord",
            "early-bird",
            "last-stand",
            "marathon",
            "team-player",
        ]);
    });
});
