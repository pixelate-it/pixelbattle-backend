import type { MongoUser } from "@modules/users";
import { achievements, normalizeAchievements } from "../achievements";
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
 * A season row for a profile to show. Deliberately carries none of
 * `row.behavior` - the bot-detection signals (`plans/unsteady-hand-plan.md`)
 * only ever mattered for a season a moderator could still act on, which is
 * the running one; a verdict on a season already over has nowhere left to
 * be read, so that surface (a persisted Wilson-interval flag, once rendered
 * here) was retired along with the profile UI that showed it. The live
 * side's read on the *current* season is `GET /stats/seasons/:id/flagged`
 * (`flagged.route.ts`), a different route for a different question.
 */
export function serializeSeasonRow(row: MongoUserSeasonStats) {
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
