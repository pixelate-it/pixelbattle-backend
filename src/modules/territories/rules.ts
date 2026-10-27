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

/**
 * The rules one season is played by: the ones stored on it, and nothing from
 * the environment. Every ledger for a season - live, a boot's replay, the
 * season-end aggregation - is built from this, so they agree on what a sector
 * is and on what was paid even if the config has changed since.
 */
export function rulesFor(
    game: Pick<MongoGame, "territoryRules">,
): TerritoryRules {
    return { ...game.territoryRules };
}
