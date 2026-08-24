import type { MongoUser } from "@modules/users";
import { achievements, normalizeAchievements } from "../achievements";
import { flagBehavior } from "../behavior";
import type { MongoUserSeasonStats, MongoUserStats } from "../entity";

export type PlayerRef = Pick<MongoUser, "_id" | "username" | "role" | "avatar">;

/** A leaderboard row, with the player hydrated. */
export function serializeStanding(
    row: {
        user: bigint;
        placed: number;
        survived: number;
        tag: bigint | null;
        rank: number;
    },
    player?: PlayerRef,
) {
    return {
        rank: row.rank,
        placed: row.placed,
        survived: row.survived,
        tag: row.tag,
        user: player
            ? {
                  _id: player._id,
                  username: player.username,
                  role: player.role,
                  avatar: player.avatar,
              }
            : // Deleted account; their pixels and rank are still real.
              { _id: row.user, username: null, role: null, avatar: null },
    };
}

/**
 * @param includeBehavior Whether to carry `row.behavior` into the response.
 * **Callers must gate this on the requester being Moderator+** - the whole
 * point of the bot-detection signals (`plans/unsteady-hand-plan.md`) is that
 * they are not derivable from anything a client already sees, and handing
 * one to everybody would let an account read its own entropy score back and
 * tune around it.
 */
export function serializeSeasonRow(
    row: MongoUserSeasonStats,
    includeBehavior = false,
) {
    return {
        game: row.game,
        rank: row.rank,
        placed: row.placed,
        survived: row.survived,
        firstAt: row.firstAt,
        lastAt: row.lastAt,
        tag: row.tag,
        achievements: achievements.decode(
            normalizeAchievements(row.achievements),
        ),
        ...(includeBehavior && row.behavior
            ? {
                  behavior: {
                      ...row.behavior,
                      /* Computed at read time, not persisted: the calibrated
                       * thresholds behind this (config.stats.*FlagThreshold)
                       * can move as more seasons are calibrated against
                       * without needing every past row re-aggregated to pick
                       * up the change. trajectoryCorrelation is deliberately
                       * not part of it - see flagBehavior's own doc comment. */
                      flags: flagBehavior(
                          row.behavior.reclaimCount,
                          row.placed,
                          row.behavior.sameColorRuns,
                          row.behavior.runOpportunities,
                      ),
                  },
              }
            : {}),
    };
}

export function serializeLifetime(stats: MongoUserStats | null) {
    return {
        placed: stats?.placed ?? 0,
        survived: stats?.survived ?? 0,
        seasons: stats?.seasons ?? 0,
        /* Decoded to names rather than sent as the raw bitfield: the client
         * would otherwise need its own copy of the bit order, and that order is
         * a persisted format nobody should be able to drift from. */
        achievements: achievements.decode(
            normalizeAchievements(stats?.achievements),
        ),
    };
}
