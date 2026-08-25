import { BaseRepository } from "@core/database";
import type { AnyBulkWriteOperation, Collection } from "mongodb";
import { chunk } from "es-toolkit";
import { snowflake } from "@utils";
import { NO_ACHIEVEMENTS } from "./achievements";
import type { MongoUserSeasonStats, MongoUserStats } from "./entity";

/** Bulk writes go out in batches this size rather than one huge command. */
const BATCH = 500;

export class SeasonStatsRepository extends BaseRepository<MongoUserSeasonStats> {
    protected constructor(collection: Collection<MongoUserSeasonStats>) {
        /* Primary key only. Neither `user` nor `game` is unique per document,
         * and BaseRepository's secondary keys hold a single pointer each - the
         * trap BanRepository documents for `player`. */
        super(collection, ["_id"]);
    }

    static async init(collection: Collection<MongoUserSeasonStats>) {
        await collection.createIndexes([
            // The upsert key. Unique is what makes a re-run converge instead
            // of duplicating every row.
            { key: { user: 1, game: 1 }, unique: true },
            // Season leaderboard, paged.
            { key: { game: 1, rank: 1 } },
            // A player's own season history, newest first.
            { key: { user: 1, game: -1 } },
        ]);

        /* Rows written before achievements existed. The rollup folds every
         * row's bitfield together, and a missing one would read as `null` -
         * harmless, but the backfill keeps the collection one shape. */
        await collection.updateMany({ achievements: { $exists: false } }, {
            $set: { achievements: NO_ACHIEVEMENTS },
        } as object);

        return new SeasonStatsRepository(collection);
    }

    /** One page of a season's leaderboard. */
    async leaderboard(game: bigint, limit = 25, skip = 0) {
        return this.collection
            .find({ game })
            .sort({ rank: 1 })
            .skip(skip)
            .limit(limit)
            .toArray();
    }

    async countForGame(game: bigint) {
        return this.collection.countDocuments({ game });
    }

    /** Every season a player took part in, most recent first. */
    async forUser(user: bigint, limit = 25) {
        return this.collection
            .find({ user })
            .sort({ game: -1 })
            .limit(limit)
            .toArray();
    }

    async forUserInGame(user: bigint, game: bigint) {
        return this.collection.findOne({ user, game });
    }

    /**
     * Every row this season carries a `behavior` sub-object for.
     *
     * Not filtered by the calibrated flags in the query itself: those are
     * computed from a Wilson interval at read time (`flagBehavior`, via
     * `serializeSeasonRow`), not persisted, precisely so recalibrating the
     * thresholds does not require re-aggregating every past season. A game's
     * roster is small enough that filtering after the fact costs nothing.
     */
    async withBehaviorForGame(game: bigint) {
        return this.collection
            .find({ game, behavior: { $exists: true } })
            .toArray();
    }

    /**
     * Replaces a season's rows.
     *
     * `$set` rather than `$inc`, so re-running the aggregation converges on
     * the same numbers however many times it happens.
     */
    async writeSeason(
        game: bigint,
        rows: Omit<MongoUserSeasonStats, "_id" | "game">[],
    ) {
        for (const batch of chunk(rows, BATCH)) {
            const operations: AnyBulkWriteOperation<MongoUserSeasonStats>[] =
                batch.map(
                    (row) =>
                        ({
                            updateOne: {
                                filter: { user: row.user, game },
                                update: {
                                    $set: {
                                        placed: row.placed,
                                        survived: row.survived,
                                        firstAt: row.firstAt,
                                        lastAt: row.lastAt,
                                        tag: row.tag,
                                        rank: row.rank,
                                        achievements: row.achievements,
                                        behavior: row.behavior,
                                    },
                                    $setOnInsert: {
                                        _id: snowflake.generate(),
                                        user: row.user,
                                        game,
                                    },
                                },
                                upsert: true,
                            },
                        }) as AnyBulkWriteOperation<MongoUserSeasonStats>,
                );

            if (operations.length) await this.collection.bulkWrite(operations);
        }

        return rows.length;
    }

    /**
     * Lifetime totals for a set of players, summed from their season rows.
     *
     * This is what makes the rollup idempotent: deriving from the rows cannot
     * double-count the way `$inc` would after a partial run.
     */
    async rollup(users: bigint[]) {
        return this.collection
            .aggregate<{
                _id: bigint;
                placed: number;
                survived: number;
                seasons: number;
                /** Every season's bitfield, OR'd together by the caller. */
                earned: (string | null)[];
            }>([
                { $match: { user: { $in: users } } },
                {
                    $group: {
                        _id: "$user",
                        placed: { $sum: "$placed" },
                        survived: { $sum: "$survived" },
                        seasons: { $sum: 1 },
                        /* Pushed rather than OR'd in the pipeline: the values
                         * are decimal strings wider than Mongo's 64-bit
                         * `$bitOr`, and a player's season count is small. */
                        earned: { $push: "$achievements" },
                    },
                },
            ])
            .toArray();
    }
}

export class UserStatsRepository extends BaseRepository<MongoUserStats> {
    protected constructor(collection: Collection<MongoUserStats>) {
        super(collection, ["_id"]);
    }

    static async init(collection: Collection<MongoUserStats>) {
        // `_id` is the user, so the only index worth adding is the ranking one.
        await collection.createIndexes([{ key: { placed: -1 } }]);

        /* The field started life as a reserved number and is now a decimal
         * string. `FlagsGenerator` parses either, but leaving both types in one
         * collection makes every query that touches it type-dependent. */
        await collection.updateMany(
            { achievements: { $not: { $type: "string" } } },
            [
                {
                    $set: {
                        // $ifNull, because the filter also matches a row that
                        // has no such field at all - $toString would hand back
                        // missing and leave it exactly as it was.
                        achievements: {
                            $toString: { $ifNull: ["$achievements", 0] },
                        },
                    },
                },
            ] as object,
        );

        return new UserStatsRepository(collection);
    }

    async leaderboard(limit = 25, skip = 0) {
        return this.collection
            .find({})
            .sort({ placed: -1, _id: 1 })
            .skip(skip)
            .limit(limit)
            .toArray();
    }

    /**
     * Overwrites the derived totals for each player.
     *
     * `achievements` is included because it is derived too - recomputed from
     * the season rows on every rollup rather than OR'd in place, so a re-run
     * converges instead of accumulating.
     */
    async write(
        rows: {
            _id: bigint;
            placed: number;
            survived: number;
            seasons: number;
            achievements: string;
        }[],
    ) {
        for (const batch of chunk(rows, BATCH)) {
            const operations: AnyBulkWriteOperation<MongoUserStats>[] =
                batch.map(
                    (row) =>
                        ({
                            updateOne: {
                                filter: { _id: row._id },
                                update: {
                                    $set: {
                                        placed: row.placed,
                                        survived: row.survived,
                                        seasons: row.seasons,
                                        achievements: row.achievements,
                                    },
                                },
                                upsert: true,
                            },
                        }) as AnyBulkWriteOperation<MongoUserStats>,
                );

            if (operations.length) await this.collection.bulkWrite(operations);

            /* bulkWrite bypasses the cache, so a profile read within the TTL
             * would show pre-season totals. `_id` is this repository's only
             * cache key, so the rows being written identify what to drop. */
            this.invalidate(batch);
        }

        return rows.length;
    }
}
