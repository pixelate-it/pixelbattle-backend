/**
 * A tag's result for one finished season - see migration 010.
 *
 * Rewritten whole by every aggregation run, so nothing here is ever
 * incremented: the campaign is a sum over these rows, taken when it is read.
 */
export interface MongoTerritorySeason {
    id: bigint;
    game: bigint;
    tag: bigint;
    /** Sum over samples of `√(sectors held)`, weighed per minute. */
    score: number;
    /** Most sectors held at any one sample. */
    peakSectors: number;
    /** Sectors held at the season's last sample. */
    finalSectors: number;
}

/** One sector of a finished season's final map, and who held it. */
export interface MongoTerritorySector {
    id: bigint;
    game: bigint;
    /** Sector coordinates - `floor(pixel / game.territoryRules.sectorSize)`. */
    x: number;
    y: number;
    tag: bigint;
}
