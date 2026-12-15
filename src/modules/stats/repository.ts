import { BaseRepository, toJsonbOrNull } from "@core/database";
import type { Database } from "@core/database/schema";
import { sql, type Kysely } from "kysely";
import { chunk } from "es-toolkit";
import { snowflake } from "@utils";
import type { MongoUserSeasonStats, MongoUserStats } from "./entity";

/** Bulk writes go out in batches this size rather than one huge command. */
const BATCH = 500;

/* Players per rollup query - well under Postgres' 65,535 bind parameters. */
const ROLLUP_BATCH = 10_000;

export class SeasonStatsRepository extends BaseRepository<
    Database,
    "user_season_stats",
    "id"
> {
    protected constructor(db: Kysely<Database>) {
        /* Primary key only. Neither `user` nor `game` is unique per row, and
         * BaseRepository's secondary keys hold a single pointer each - the
         * trap BanRepository documents for `player`. */
        super(db, "user_season_stats", ["id"]);
    }

    static init(db: Kysely<Database>) {
        return new SeasonStatsRepository(db);
    }

    /** One page of a season's leaderboard. */
    async leaderboard(game: bigint, limit = 25, skip = 0) {
        return this.findMany(
            { game },
            { orderBy: ["rank", "asc"], limit, offset: skip },
        );
    }

    async countForGame(game: bigint) {
        return this.countDocuments({ game });
    }

    /** Every season a player took part in, most recent first. */
    async forUser(user: bigint, limit = 25) {
        return this.findMany({ user }, { orderBy: ["game", "desc"], limit });
    }

    async forUserInGame(user: bigint, game: bigint) {
        return this.findOne({ user, game });
    }

    /**
     * Replaces a season's rows.
     *
     * `ON CONFLICT ... DO UPDATE` rather than `updateOne` per row, so a
     * re-run converges on the same numbers however many times it happens -
     * `id` is deliberately left out of the update set, mirroring Mongo's
     * `$setOnInsert` (the row's identity is minted once, on first insert,
     * and never touched again).
     *
     * One transaction, and a player the run no longer writes loses their row.
     * The batches used to commit one by one, so a season given up on partway
     * (`StatsService.abandon`) kept the batches before the failure, and was
     * stamped computed: the season route served that half as the final
     * leaderboard. And an upsert alone never removes anything, so a row a
     * re-run stopped producing stayed in the leaderboard and in every lifetime
     * rollup.
     */
    async writeSeason(
        game: bigint,
        rows: Omit<MongoUserSeasonStats, "id" | "game">[],
    ) {
        const touched = await this.db.transaction().execute(async (trx) => {
            const ids: bigint[] = [];

            for (const batch of chunk(rows, BATCH)) {
                if (!batch.length) continue;

                const written = await trx
                    .insertInto("user_season_stats")
                    .values(
                        batch.map((row) => ({
                            id: snowflake.generate(),
                            game,
                            user: row.user,
                            placed: row.placed,
                            survived: row.survived,
                            firstAt: row.firstAt,
                            lastAt: row.lastAt,
                            tag: row.tag,
                            rank: row.rank,
                            achievements: row.achievements,
                            behavior: toJsonbOrNull(row.behavior),
                        })),
                    )
                    .onConflict((oc) =>
                        oc.columns(["user", "game"]).doUpdateSet((eb) => ({
                            placed: eb.ref("excluded.placed"),
                            survived: eb.ref("excluded.survived"),
                            firstAt: eb.ref("excluded.firstAt"),
                            lastAt: eb.ref("excluded.lastAt"),
                            tag: eb.ref("excluded.tag"),
                            rank: eb.ref("excluded.rank"),
                            achievements: eb.ref("excluded.achievements"),
                            // An open re-run has no replacement for extension data.
                            behavior: eb.fn.coalesce(
                                "excluded.behavior",
                                "user_season_stats.behavior",
                            ),
                        })),
                    )
                    .returning(["id"])
                    .execute();

                for (const row of written) ids.push(row.id);
            }

            /* Compared in JS rather than with `not in`, which binds one
             * parameter per player and would hit Postgres' 65,535 ceiling the
             * way `rollup` once did. */
            const kept = new Set(rows.map((row) => String(row.user)));
            const stale = (
                await trx
                    .selectFrom("user_season_stats")
                    .select("user")
                    .where("game", "=", game)
                    .execute()
            )
                .map((row) => row.user)
                .filter((user) => !kept.has(String(user)));

            for (const slice of chunk(stale, ROLLUP_BATCH)) {
                const removed = await trx
                    .deleteFrom("user_season_stats")
                    .where("game", "=", game)
                    .where("user", "in", slice)
                    .returning(["id"])
                    .execute();

                for (const row of removed) ids.push(row.id);
            }

            return ids;
        });

        /* Bulk upsert bypasses the cache the same way UserStatsRepository.write's
         * does, and this one is meant to be re-run idempotently
         * (GameRepository.claimStats retries a run that died partway) - without
         * this, forUserInGame having cached a row from an earlier run (its
         * findOne still calls saveToCache even though it can't cache-hit a
         * two-key filter) would keep serving pre-recompute numbers for up to a
         * full cacheTTL. RETURNING id is all evictById needs: this table has
         * no secondary cache keys, which is what makes evicting by id alone -
         * rather than a full pre-write row this bulk path never reads - correct.
         * After the commit, so a read in between cannot cache the old row. */
        const seq = this.nextSeq();
        for (const id of touched) this.evictById(id, seq);

        return rows.length;
    }

    /**
     * Lifetime totals for a set of players, summed from their season rows.
     *
     * This is what makes the rollup idempotent: deriving from the rows cannot
     * double-count the way an increment would after a partial run.
     *
     * `SUM`/`COUNT` come back from `pg` as decimal strings rather than
     * numbers - the same precision-safety reason `achievements` is a decimal
     * string - so they are `Number()`-converted here rather than trusted
     * as-is.
     */
    async rollup(users: bigint[]) {
        if (!users.length) return [];

        /* In slices: `in` binds one parameter per player, and Postgres takes
         * at most 65,535 of them - a season with more players failed every
         * attempt and was given up on with no lifetime totals. */
        const rows = [];
        for (const slice of chunk(users, ROLLUP_BATCH)) {
            rows.push(
                ...(await this.db
                    .selectFrom("user_season_stats")
                    .select((eb) => [
                        "user",
                        eb.fn.sum<string>("placed").as("placed"),
                        eb.fn.sum<string>("survived").as("survived"),
                        eb.fn.countAll<string>().as("seasons"),
                        /* Pushed rather than OR'd in the query: the values
                         * are decimal strings wider than a native bitwise
                         * aggregate, and a player's season count is small. */
                        sql<(string | null)[]>`array_agg(achievements)`.as(
                            "earned",
                        ),
                    ])
                    .where("user", "in", slice)
                    .groupBy("user")
                    .execute()),
            );
        }

        return rows.map((row) => ({
            user: row.user,
            placed: Number(row.placed),
            survived: Number(row.survived),
            seasons: Number(row.seasons),
            earned: row.earned,
        }));
    }
}

export class UserStatsRepository extends BaseRepository<
    Database,
    "user_stats",
    "user"
> {
    protected constructor(db: Kysely<Database>) {
        super(db, "user_stats", ["user"]);
    }

    static init(db: Kysely<Database>) {
        return new UserStatsRepository(db);
    }

    async leaderboard(limit = 25, skip = 0) {
        return this.findMany(
            {},
            {
                orderBy: [
                    ["placed", "desc"],
                    ["user", "asc"],
                ],
                limit,
                offset: skip,
            },
        );
    }

    /**
     * Overwrites the derived totals for each player.
     *
     * `ON CONFLICT ("user") DO UPDATE`, batched the same way `writeSeason`
     * is. `achievements` is included because it is derived too - recomputed
     * from the season rows on every rollup rather than OR'd in place, so a
     * re-run converges instead of accumulating.
     */
    async write(rows: MongoUserStats[]) {
        for (const batch of chunk(rows, BATCH)) {
            if (!batch.length) continue;

            await this.db
                .insertInto("user_stats")
                .values(batch)
                .onConflict((oc) =>
                    oc.column("user").doUpdateSet((eb) => ({
                        placed: eb.ref("excluded.placed"),
                        survived: eb.ref("excluded.survived"),
                        seasons: eb.ref("excluded.seasons"),
                        achievements: eb.ref("excluded.achievements"),
                    })),
                )
                .execute();

            /* Bulk upsert bypasses the cache, so a profile read within the
             * TTL would show pre-season totals. `user` is this repository's
             * only cache key, so the rows being written identify what to
             * drop. */
            this.invalidate(batch);
        }

        return rows.length;
    }
}
