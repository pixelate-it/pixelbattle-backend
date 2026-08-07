import { FlagsGenerator } from "@shared";

/**
 * Every achievement the game can award.
 *
 * Season-scoped ones are decided while a season is aggregated, where the game
 * document is on hand; lifetime ones are decided during the rollup, from the
 * season rows. Both are *derived*, never incremented - see `achievementsFor`.
 */
export type Achievement =
    // Lifetime placement milestones.
    | "first-pixel"
    | "hundred"
    | "thousand"
    | "ten-thousand"
    | "hundred-thousand"
    // Lifetime participation.
    | "veteran"
    | "old-guard"
    // Season placing.
    | "champion"
    | "podium"
    | "top-ten"
    // Season volume.
    | "dedication"
    | "prolific"
    // Season survival.
    | "survivor"
    | "landlord"
    // Season timing.
    | "early-bird"
    | "last-stand"
    | "marathon"
    // Season social.
    | "team-player";

/**
 * Bit order for the stored bitfield.
 *
 * **Append-only.** The position of a flag *is* the persisted format, so a new
 * achievement goes at the end and a retired one is replaced with `null` rather
 * than removed - deleting an entry would shift every flag after it and silently
 * re-label everyone's profile.
 */
export const achievements = new FlagsGenerator<Achievement>([
    "first-pixel",
    "hundred",
    "thousand",
    "ten-thousand",
    "hundred-thousand",
    "veteran",
    "old-guard",
    "champion",
    "podium",
    "top-ten",
    "dedication",
    "prolific",
    "survivor",
    "landlord",
    "early-bird",
    "last-stand",
    "marathon",
    "team-player",
]);

/** Nothing, as the bitfield stores it. */
export const NO_ACHIEVEMENTS = "0";

/**
 * Seasons smaller than this hand out no placing awards.
 *
 * Coming first out of three players is not an achievement, and a test season
 * with two participants would otherwise mint champions.
 */
export const MIN_RANKED_PLAYERS = 10;

/** How close to a season boundary a placement counts as first/last minutes. */
export const EDGE_WINDOW_MS = 10 * 60 * 1000;

/** Span between a player's first and last placement that counts as a marathon. */
export const MARATHON_MS = 12 * 60 * 60 * 1000;

const SEASON_PLACED = { dedication: 1_000, prolific: 5_000 } as const;
const SEASON_SURVIVED = { survivor: 100, landlord: 1_000 } as const;
const LIFETIME_PLACED = {
    "first-pixel": 1,
    hundred: 100,
    thousand: 1_000,
    "ten-thousand": 10_000,
    "hundred-thousand": 100_000,
} as const;
const LIFETIME_SEASONS = { veteran: 3, "old-guard": 10 } as const;

export interface SeasonContext {
    /** 1-based, by placements. */
    rank: number;
    placed: number;
    survived: number;
    /** Epoch ms. Meaningless unless `timed`. */
    firstAt: number;
    lastAt: number;
    tag: bigint | null;
    /** Everyone who took part, which is what makes a rank worth anything. */
    players: number;
    /** Season bounds, epoch ms. */
    startedAt: number;
    endedAt: number;
    /**
     * Whether `firstAt`/`lastAt` came from the recording rather than being
     * substituted from the season's own bounds.
     *
     * A delta whose timestamp is unknown leaves the aggregation with nothing
     * but the season's own bounds to fall back to. Awarding `last-stand` off a
     * substituted value would hand it to every player in such a season.
     */
    timed: boolean;
}

/** What a season row earns, as a stored bitfield. */
export function seasonAchievements(context: SeasonContext): string {
    const earned: Achievement[] = [];

    if (context.players >= MIN_RANKED_PLAYERS) {
        if (context.rank === 1) earned.push("champion");
        if (context.rank <= 3) earned.push("podium");
        if (context.rank <= 10) earned.push("top-ten");
    }

    for (const [flag, threshold] of Object.entries(SEASON_PLACED)) {
        if (context.placed >= threshold) earned.push(flag as Achievement);
    }

    for (const [flag, threshold] of Object.entries(SEASON_SURVIVED)) {
        if (context.survived >= threshold) earned.push(flag as Achievement);
    }

    if (context.timed) {
        if (context.firstAt - context.startedAt <= EDGE_WINDOW_MS)
            earned.push("early-bird");

        if (context.endedAt - context.lastAt <= EDGE_WINDOW_MS)
            earned.push("last-stand");

        if (context.lastAt - context.firstAt >= MARATHON_MS)
            earned.push("marathon");
    }

    /* Placements, not membership: the row's tag is the one carried by their
     * last placement, so an untagged player who never painted has none. */
    if (context.tag !== null && context.placed > 0) earned.push("team-player");

    return achievements.encode(earned);
}

export interface LifetimeContext {
    placed: number;
    seasons: number;
    /** Every season row's bitfield, to be folded in. */
    earned: readonly (string | null | undefined)[];
}

/**
 * A player's full bitfield: their lifetime milestones OR'd with everything
 * their season rows earned.
 *
 * Derived from scratch on every rollup rather than accumulated, which is what
 * makes re-aggregating a season idempotent - the same rows always produce the
 * same bits, and a half-finished run leaves nothing to double-count. It also
 * means a *retired* achievement disappears on the next rollup instead of
 * lingering on old profiles.
 */
export function lifetimeAchievements(context: LifetimeContext): string {
    const earned: Achievement[] = [];

    for (const [flag, threshold] of Object.entries(LIFETIME_PLACED)) {
        if (context.placed >= threshold) earned.push(flag as Achievement);
    }

    for (const [flag, threshold] of Object.entries(LIFETIME_SEASONS)) {
        if (context.seasons >= threshold) earned.push(flag as Achievement);
    }

    let value = BigInt(achievements.encode(earned));

    for (const season of context.earned) {
        if (!season) continue;

        try {
            value |= BigInt(season);
        } catch {
            // A malformed row contributes nothing rather than failing the run.
        }
    }

    return value.toString();
}

/**
 * Normalises whatever the database holds into the stored form.
 *
 * Rows written before achievements existed carry the number `0`, and rows
 * written before *this* field existed carry nothing at all.
 */
export function normalizeAchievements(
    value: string | number | null | undefined,
): string {
    if (value === null || value === undefined) return NO_ACHIEVEMENTS;

    return String(value);
}
