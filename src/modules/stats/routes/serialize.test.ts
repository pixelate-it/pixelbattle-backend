import { describe, expect, test } from "bun:test";
import type { MongoUserSeasonStats } from "../entity";
import { serializeSeasonRow } from "./serialize";

const baseRow: MongoUserSeasonStats = {
    _id: 1n,
    user: 2n,
    game: 3n,
    placed: 10,
    survived: 5,
    firstAt: new Date(0),
    lastAt: new Date(0),
    tag: null,
    rank: 1,
    achievements: "0",
    behavior: {
        colorEntropy: 1.5,
        distinctColors: 3,
        sameColorRuns: 2,
        runOpportunities: 9,
        intervalStdDevMs: 1000,
        reclaimCount: 1,
        fastReclaimCount: 0,
        reclaimLatencyMeanMs: 5000,
        trajectoryCorrelation: 0.1,
    },
};

describe("serializeSeasonRow", () => {
    test("omits behavior by default - the caller has to opt in", () => {
        const row = serializeSeasonRow(baseRow);
        expect(row).not.toHaveProperty("behavior");
    });

    test("includes behavior only when explicitly asked", () => {
        const row = serializeSeasonRow(baseRow, true);
        expect(row).toHaveProperty("behavior");
        // The raw numbers pass through untouched...
        expect((row as any).behavior).toMatchObject(baseRow.behavior!);
        // ...plus the calibrated flags, computed at read time - see
        // behavior.test.ts for flagBehavior's own cases.
        expect((row as any).behavior.flags).toEqual({
            highReclaimRate: false,
            lowRunRate: false,
        });
    });

    test("stays behaviour-free even when asked, on a row from before the field existed", () => {
        const { behavior, ...withoutBehavior } = baseRow;
        const row = serializeSeasonRow(
            withoutBehavior as MongoUserSeasonStats,
            true,
        );
        expect(row).not.toHaveProperty("behavior");
    });
});
