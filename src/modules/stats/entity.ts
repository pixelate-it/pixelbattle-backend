/**
 * One row per player per season, written once when the season is aggregated.
 *
 * Immutable after `statsComputedAt` is stamped on the game, which is what lets
 * the read routes cache hard.
 */
export interface MongoUserSeasonStats {
    _id: bigint;
    user: bigint;
    game: bigint;

    /**
     * Placements that landed during the season.
     *
     * Counted from delta chunks, so a pixel overwritten twice inside one
     * `syncTime` flush counts once - this measures pixels landed, the same
     * number molten renders, not actions attempted.
     */
    placed: number;

    /** Pixels still owned by this player when the season ended. */
    survived: number;

    firstAt: Date;
    lastAt: Date;

    /**
     * The tag carried by their *last* placement of the season.
     *
     * Recorded per placement rather than read from the user at compute time,
     * so a historical row keeps the tag they actually played under even after
     * they switch teams.
     */
    tag: bigint | null;

    /** 1-based, by `placed` descending. See the tie-break note in service.ts. */
    rank: number;
}

/**
 * Lifetime totals, recomputed from the season rows rather than incremented.
 *
 * `_id` is the user id, so there is no secondary index and the upsert key is
 * free.
 */
export interface MongoUserStats {
    _id: bigint;
    placed: number;
    survived: number;
    seasons: number;

    /**
     * Reserved for achievements. Nothing sets bits yet; the rollup only ever
     * `$set`s the three derived fields above, so whatever writes this later
     * cannot be clobbered by a re-run.
     */
    achievements: number;
}
