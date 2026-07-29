import type { MongoUser } from "@modules/users/entity";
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

export function serializeSeasonRow(row: MongoUserSeasonStats) {
    return {
        game: row.game,
        rank: row.rank,
        placed: row.placed,
        survived: row.survived,
        firstAt: row.firstAt,
        lastAt: row.lastAt,
        tag: row.tag,
    };
}

export function serializeLifetime(stats: MongoUserStats | null) {
    return {
        placed: stats?.placed ?? 0,
        survived: stats?.survived ?? 0,
        seasons: stats?.seasons ?? 0,
        achievements: stats?.achievements ?? 0,
    };
}
