import type { MongoUser } from "@modules/users";
import { achievements, normalizeAchievements } from "../achievements";
import type { MongoUserSeasonStats, MongoUserStats } from "../entity";

export type PlayerRef = Pick<MongoUser, "id" | "username" | "role" | "avatar">;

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
                  id: player.id,
                  username: player.username,
                  role: player.role,
                  avatar: player.avatar,
              }
            : // Deleted account; their pixels and rank are still real.
              { id: row.user, username: null, role: null, avatar: null },
    };
}

/** Explicit allowlist. Extension data stays private. */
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
