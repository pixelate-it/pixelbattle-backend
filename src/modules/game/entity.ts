import type { ModeId } from "@shared";

/**
 * Largest epoch-ms a `Date` can represent. Anything past it becomes an
 * `Invalid Date`, whose `toISOString()` throws - which is exactly what
 * `GameEvents.payload()` calls, outside any try/catch and after the game has
 * already been inserted. Bound it at the schema instead.
 */
export const MAX_TIMESTAMP = 8_640_000_000_000_000;

/**
 * Bounds on a season's placement cooldown, in ms.
 *
 * Enforced in two places for two different reasons, which is why they live
 * here rather than inline in either: `POST /game` holds an admin to them, and
 * `composePlacement` holds the *modes* to them, so that a season's mechanics
 * can never compound their way to a cooldown an admin was not allowed to
 * configure by hand.
 */
export const MIN_COOLDOWN = 100;
export const MAX_COOLDOWN = 60_000;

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

/** The knobs a season's territories are played by - see `TerritoryLedger`. */
export interface TerritoryRules {
    /** Side of a square sector, in pixels. */
    sectorSize: number;

    /**
     * How long a pixel has to stand before it counts towards its tag.
     *
     * This is the whole difference between holding a sector and raiding one:
     * a flood that is painted over within this long never counts at all, and
     * a raid has to be defended for this long before it takes anything. It
     * also stands in for a siege timer, which is why there is none.
     */
    maturityMs: number;

    /** Share of a sector's area (inside the canvas) a tag needs to hold it. */
    holdShare: number;

    /**
     * How often `sample` is meant to run, which also sets the instants it
     * runs at. Weighs a sample's score, so a season's total means the same
     * thing whatever the period.
     */
    sampleMs: number;

    /**
     * How long into the season players may still change sides - see
     * `assertTransferOpen`. Not a ledger rule, but the other half of the
     * anti-bandwagon pair with the square root, and pinned for the same
     * reason: read from the environment, a changed variable reopened or shut
     * the window of a season already running.
     */
    transferWindowMs: number;
}

/** One mode a season runs, with its settings already merged onto defaults. */
export interface GameModeConfig {
    id: ModeId;
    config: Record<string, unknown>;

    /**
     * When this mode was stopped mid-season, or null while it is running.
     *
     * The entry stays on the document rather than being removed: a season has
     * to remember what it was played under, or its recording and its stats
     * describe something nobody can account for afterwards.
     */
    disabledAt: Date | null;

    /**
     * When this mode was switched on mid-season, or null if it has been
     * running since the season started.
     *
     * Same reason as `disabledAt`: a canvas that started sprouting infection
     * on the second day did not do so on its own, and this is the only record
     * of that anywhere.
     */
    enabledAt: Date | null;

    /**
     * When this mode switches itself back off, or null if it runs until it is
     * stopped by hand.
     *
     * A trial. Two modes together are either fun or they are not, and no test
     * can answer that - only players can, on a real canvas, for a couple of
     * hours. What stood in the way was that trying a combination meant
     * scheduling a season, which ends the running one and blanks its artwork;
     * a mode with an expiry costs the season nothing and cannot be forgotten
     * about, which is the failure mode of doing it by hand.
     *
     * Expiry always releases the mode's pixels rather than freezing them: the
     * point of a trial ending is that the canvas goes back to being one
     * players can act on, and pixels owned by a mode that is no longer running
     * are exactly what nobody can do anything about.
     */
    trialUntil: Date | null;
}

/**
 * Bounds on a trial's length, in ms.
 *
 * The floor keeps a trial from expiring before anybody has seen it; the
 * ceiling is what makes it a trial rather than a way of scheduling a mode
 * change a week out and forgetting which season is meant to be running what.
 */
export const MIN_TRIAL_MS = 60_000;
export const MAX_TRIAL_MS = 7 * 24 * 60 * 60 * 1000;

export interface MongoGame {
    id: bigint;
    name: string;
    status: GameStatus;
    cooldown: number;

    /* Current canvas size, updated in place on every expansion. The history of
     * sizes lives in the recording - one resize keyframe each - not here. */
    width: number;
    height: number;

    /**
     * The canvas' top-left corner, in the coordinates a pixel is named by.
     * Zero until an expansion anchored left or up moves it into the negative.
     *
     * A mirror of `CanvasService.minX`/`minY`, kept here for the same reason
     * width and height are: the live canvas only knows about the season it is
     * playing, and `GET /game` has to answer for a finished one too. The
     * canvas remains the authority - `recover()` restores it from the
     * recording, and `attach()` reconciles the document against it.
     *
     * Backfilled to zero on boot rather than left optional - a season that
     * predates the field was played in one place and never moved, and a
     * required field keeps every reader from having to spell that out.
     */
    minX: number;
    minY: number;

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
     * The territory rules this season is played by, fixed when the game is
     * created from the `TERRITORY_*` config and never written again.
     *
     * Every ledger for the season - live, a boot's replay, the season-end
     * aggregation - is built from these and nothing else, so a tunable
     * changed mid-season cannot re-score what was already paid. See
     * migration 010 and `rulesFor`.
     */
    territoryRules: TerritoryRules;

    /**
     * Modes this season runs, or empty for a plain pixel battle.
     *
     * A set, not a sequence: the order modes apply in comes from the registry,
     * so that an admin reordering a form cannot silently rebalance a season.
     *
     * Read as `modes ?? []` everywhere, so a document written before the field
     * existed behaves as a season without modes even ahead of the backfill.
     */
    modes: GameModeConfig[];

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

    /**
     * When the aggregation job stored this season's territories, or null
     * while it has not - including for good: a season without the tag war,
     * one aggregated before territories existed, or one whose territory
     * replay failed. Separate from `statsComputedAt` because each of those
     * has player stats and no territory rows, which is otherwise
     * indistinguishable from a season in which nobody held anything. See
     * migration 010.
     */
    territoriesComputedAt: Date | null;

    /** Basename of the .mltn recording this game owns. */
    recording: string | null;

    /** Discord guild scheduled event mirroring this game, if one exists. */
    discordEventId: string | null;
}
