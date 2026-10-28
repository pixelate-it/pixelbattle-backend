import { config } from "@core/config";
import type { PixelMeta } from "@modules/canvas";
import type { MongoGame } from "@modules/game/entity";
import { isSystemAuthor } from "@modules/modes";
import type { TerritoryRules } from "./ledger";

/**
 * The tag a pixel counts for: its own, unless it has none or a mode painted
 * it. A mode is not a player, and its pixels are not a tag's artwork.
 *
 * Staff count like anyone else. They carry their tag on the canvas, and what
 * they do with it is already answerable through a fill or a rollback.
 *
 * Pure, as `TerritoryEligibility` requires: nothing here can change for a
 * pixel once it is painted.
 */
export function territoryTag(meta: PixelMeta): bigint | null {
    if (meta.tag === null) return null;
    if (meta.author !== null && isSystemAuthor(meta.author)) return null;

    return meta.tag;
}

/**
 * The rules a new season is created with, from the deployment's config. Read
 * only when a game is created, and as a placeholder by a ledger that has no
 * season to play.
 */
export function configuredRules(): TerritoryRules {
    return { ...config.territories };
}

/* The bounds `config.territories` holds the environment to. A stored row is
 * held to the same ones, since the floors are what keep the replays out of a
 * hang: a `sampleMs` of 0 or below never advances the sampler. */
const VALID: { [K in keyof TerritoryRules]: (value: unknown) => boolean } = {
    sectorSize: (v) => Number.isInteger(v) && (v as number) >= 1,
    maturityMs: (v) => Number.isInteger(v),
    sampleMs: (v) => Number.isInteger(v) && (v as number) >= 1000,
    holdShare: (v) => typeof v === "number" && v >= 0 && v <= 1,
    transferWindowMs: (v) => Number.isInteger(v),
};

/* Rules pinned after seasons already existed. A row from before has no such
 * field, which is not a broken row: it takes the config, as the season always
 * did, without being reported. A field present and wrong still is. */
const LATER: ReadonlySet<keyof TerritoryRules> = new Set(["transferWindowMs"]);

/**
 * The rules one season is played by: the ones stored on it, and nothing from
 * the environment. Every ledger for a season - live, a boot's replay, the
 * season-end aggregation - is built from this, so they agree on what a sector
 * is and on what was paid even if the config has changed since.
 *
 * The one exception is a stored rule that is not a rule at all - a row edited
 * by hand, which is how a season gets fixed at two in the morning. That field
 * falls back to the config and `onInvalid` is told, the way `intEnv` treats a
 * bad variable. Not thrown: this runs inside a season's start.
 */
export function rulesFor(
    game: Pick<MongoGame, "territoryRules">,
    onInvalid?: (fields: (keyof TerritoryRules)[]) => void,
): TerritoryRules {
    const stored: Partial<Record<string, unknown>> = {
        ...game.territoryRules,
    };
    const rules = configuredRules();
    const invalid: (keyof TerritoryRules)[] = [];

    for (const key of Object.keys(VALID) as (keyof TerritoryRules)[]) {
        if (VALID[key](stored[key])) rules[key] = stored[key] as number;
        else if (!(LATER.has(key) && stored[key] === undefined))
            invalid.push(key);
    }

    if (invalid.length > 0) onInvalid?.(invalid);

    return rules;
}
