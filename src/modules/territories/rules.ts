import { config } from "@core/config";
import type { PixelMeta } from "@modules/canvas";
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

/** The rules a season is played by, from the deployment's config. */
export function configuredRules(): TerritoryRules {
    return { ...config.territories };
}

/**
 * The rules one season is played by: the deployment's, with the sector size
 * the season was created with. Every ledger for a season - live, a boot's
 * replay, the season-end aggregation - is built from this, so they agree on
 * what a sector is even if the configured size has changed since.
 */
export function rulesFor(game: { sectorSize?: number | null }): TerritoryRules {
    return {
        ...config.territories,
        sectorSize: game.sectorSize ?? config.territories.sectorSize,
    };
}
