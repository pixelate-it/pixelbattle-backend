/**
 * Largest epoch-ms a `Date` can represent. Anything past it becomes an
 * `Invalid Date`, whose `toISOString()` throws - which is exactly what
 * `GameEvents.payload()` calls, outside any try/catch and after the game has
 * already been inserted. Bound it at the schema instead.
 */
export const MAX_TIMESTAMP = 8_640_000_000_000_000;

export enum GameStatus {
    /** Announced, not started yet. The scheduler starts it at startsAt. */
    Scheduled = 0,
    /** Live. At most one game is Running at a time. */
    Running = 1,
    /** Finished. Its canvas stays served, but placement is rejected. */
    Ended = 2,
    /** Called off before it started. Never becomes Running. */
    Cancelled = 3,
}

export interface MongoGame {
    _id: bigint;
    name: string;
    status: GameStatus;
    cooldown: number;

    /* Current canvas size, updated in place on every expansion. The history of
     * sizes lives in the recording - one resize keyframe each - not here. */
    width: number;
    height: number;

    /** When the game is scheduled to start. */
    startsAt: Date;
    /** When it is scheduled to end, or null for open-ended. */
    endsAt: Date | null;

    /** When it actually started/ended, stamped by the scheduler. */
    startedAt: Date | null;
    endedAt: Date | null;

    /**
     * Whether pixels placed this season carry their author's tag.
     *
     * Turning it off runs the season without a "tag war": placement still
     * works, but nothing is attributed, so no tag can gain ground. Tags
     * themselves stay creatable and joinable - they outlive any one season.
     *
     * Read as `tagsEnabled !== false` everywhere, so a document written before
     * this field existed behaves as enabled even ahead of the backfill.
     */
    tagsEnabled: boolean;

    /**
     * When this season's stats finished aggregating, or null while they have
     * not. Server-internal: no route lets an admin set it.
     */
    statsComputedAt: Date | null;

    /**
     * When the current aggregation attempt claimed this game.
     *
     * A crash mid-run leaves this stamped and `statsComputedAt` null; the job
     * reclaims anything older than `config.stats.staleClaimMs` rather than
     * leaving the season stuck forever.
     */
    statsStartedAt: Date | null;

    /** Why aggregation was abandoned, when it can never succeed. */
    statsError: string | null;

    /** Basename of the .mltn recording this game owns. */
    recording: string | null;

    /** Discord guild scheduled event mirroring this game, if one exists. */
    discordEventId: string | null;
}
