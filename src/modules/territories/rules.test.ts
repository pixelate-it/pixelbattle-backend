import { describe, expect, test } from "bun:test";
import { config } from "@core/config";
import type { TerritoryRules } from "./ledger";
import { rulesFor } from "./rules";

const STORED: TerritoryRules = {
    sectorSize: 7,
    maturityMs: 1234,
    holdShare: 0.5,
    sampleMs: 5000,
    transferWindowMs: 42_000,
};

describe("rulesFor", () => {
    test("plays a season by its stored rules, not the config's", () => {
        const invalid: unknown[] = [];

        expect(
            rulesFor({ territoryRules: STORED }, (f) => invalid.push(f)),
        ).toEqual(STORED);
        expect(invalid).toEqual([]);
    });

    /* A row edited by hand: a sampleMs of 0 or below hung the replays. */
    test("replaces a rule that is not one with the config's, and says so", () => {
        const invalid: unknown[] = [];
        const rules = rulesFor(
            {
                territoryRules: {
                    ...STORED,
                    sampleMs: 0,
                    holdShare: 30,
                    sectorSize: "20" as unknown as number,
                },
            },
            (f) => invalid.push(...f),
        );

        expect(rules).toEqual({
            sectorSize: config.territories.sectorSize,
            maturityMs: 1234,
            holdShare: config.territories.holdShare,
            sampleMs: config.territories.sampleMs,
            transferWindowMs: 42_000,
        });
        expect(invalid.sort()).toEqual(["holdShare", "sampleMs", "sectorSize"]);
    });

    /* A season created before the window was pinned has no such field. It
     * keeps the config's, as it always did, and is not a broken row. */
    test("takes the config's transfer window, quietly, for a row from before it", () => {
        const { transferWindowMs: _, ...older } = STORED;
        const invalid: unknown[] = [];

        expect(
            rulesFor({ territoryRules: older as TerritoryRules }, (f) =>
                invalid.push(...f),
            ).transferWindowMs,
        ).toBe(config.territories.transferWindowMs);
        expect(invalid).toEqual([]);
    });

    test("still reports a transfer window that is there and wrong", () => {
        const invalid: unknown[] = [];

        rulesFor(
            {
                territoryRules: {
                    ...STORED,
                    transferWindowMs: "3d" as unknown as number,
                },
            },
            (f) => invalid.push(...f),
        );

        expect(invalid).toEqual(["transferWindowMs"]);
    });

    test("fills a rule the row does not carry", () => {
        const { sampleMs: _, ...partial } = STORED;

        expect(
            rulesFor({ territoryRules: partial as TerritoryRules }).sampleMs,
        ).toBe(config.territories.sampleMs);
    });
});
