import { BaseRepository } from "@core/database";
import type { AnyBulkWriteOperation, Collection } from "mongodb";
import { snowflake } from "@utils";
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
     * Replaces a season's rows.
     *
     * `$set` rather than `$inc`, so re-running the aggregation converges on
     * the same numbers however many times it happens.
     */
    async writeSeason(
        game: bigint,
        rows: Omit<MongoUserSeasonStats, "_id" | "game">[],
    ) {
        for (let i = 0; i < rows.length; i += BATCH) {
            const batch = rows.slice(i, i + BATCH);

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
            }>([
                { $match: { user: { $in: users } } },
                {
                    $group: {
                        _id: "$user",
                        placed: { $sum: "$placed" },
                        survived: { $sum: "$survived" },
                        seasons: { $sum: 1 },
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
     * Only the three computed fields are touched - `achievements` is written
     * by unrelated code and must survive a stats re-run untouched.
     */
    async write(
        rows: {
            _id: bigint;
            placed: number;
            survived: number;
            seasons: number;
        }[],
    ) {
        for (let i = 0; i < rows.length; i += BATCH) {
            const batch = rows.slice(i, i + BATCH);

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
                                    },
                                    $setOnInsert: { achievements: 0 },
                                },
                                upsert: true,
                            },
                        }) as AnyBulkWriteOperation<MongoUserStats>,
                );

            if (operations.length) await this.collection.bulkWrite(operations);
        }

        return rows.length;
    }
}
