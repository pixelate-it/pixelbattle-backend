/**
 * One row per player per season, written once when the season is aggregated.
 *
 * Immutable after `statsComputedAt` is stamped on the game, which is what lets
 * the read routes cache hard.
 */
export interface MongoUserSeasonStats {
    id: bigint;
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

    /**
     * What this season earned them, as a `FlagsGenerator` bitfield.
     *
     * Held per season rather than only on the lifetime row so the season-scoped
     * awards can be decided here, where the game document is on hand, and so a
     * profile can say *which* season a badge came from. The lifetime row is
     * just these OR'd together with the lifetime-only ones.
     */
    achievements: string;

    /**
     * Raw behavioural signals from `aggregate.ts` (plans/unsteady-hand-plan.md)
     * - inputs to a future bot-detection pass, not a verdict of one.
     *
     * `null` on rows written before this shipped - never backfilled, same as
     * `achievements` predating its own field. **Not one of these numbers means
     * anything read alone**: every one of them needs `placed` (or `runOpportunities`
     * for the colour signal) to judge whether there was enough data to say
     * anything at all. Two placements of two different colours score the
     * maximum possible entropy and zero repeats - identical to what a bot
     * would produce - and that is not a bug in the numbers, it is why nothing
     * in this codebase compares them to a bare threshold. Phase 5 of the plan
     * is where that judgement gets made, against a real season's distribution,
     * and it is a significance test (e.g. a binomial test on repeats against
     * `runOpportunities`), not a cutoff on the value itself.
     */
    behavior: {
        /** Shannon entropy of their colour histogram, bits. See `colorEntropy`. */
        colorEntropy: number;
        /** Distinct colours placed - the base a proper test judges entropy against. */
        distinctColors: number;

        /** Placements whose colour repeated their immediately preceding one. */
        sameColorRuns: number;
        /** `placed - 1`, the number of chances a run had to happen at all. */
        runOpportunities: number;

        /** Population stddev of the gap between their own placements, ms. */
        intervalStdDevMs: number | null;

        /** Times they took back a pixel someone else had just taken from them. */
        reclaimCount: number;
        /** Of those, how many landed under `config.stats.reclaimFastThresholdMs`. */
        fastReclaimCount: number;
        /** Mean reaction time across every reclaim, ms. `null` if none happened. */
        reclaimLatencyMeanMs: number | null;

        /**
         * max(|corr(order, x)|, |corr(order, y)|) - how strongly placement
         * order predicts position. `null` below the two-placement floor.
         */
        trajectoryCorrelation: number | null;
    } | null;
}

/**
 * Lifetime totals, recomputed from the season rows rather than incremented.
 *
 * `user` is this row's own primary key, not a locally-minted id - see
 * `UserStatsTable`'s own doc comment in `core/database/schema.ts` for why
 * that keeps its Mongo-era field name rather than becoming `id`.
 */
export interface MongoUserStats {
    user: bigint;
    placed: number;
    survived: number;
    seasons: number;

    /**
     * Every achievement they hold, as a `FlagsGenerator` bitfield.
     *
     * A decimal string rather than a number: the field is append-only and a
     * bitfield outgrows Number's 53 safe bits long before it outgrows a bigint.
     * Rows written before this was populated hold the number `0` - read through
     * `normalizeAchievements`.
     *
     * Recomputed from the season rows on every rollup, never OR'd in place, for
     * the same reason `placed` is summed rather than incremented.
     */
    achievements: string;
}
