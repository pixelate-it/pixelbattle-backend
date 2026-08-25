import { sql, type Kysely } from "kysely";

/**
 * `user_season_stats.id` is a locally-minted snowflake, same as every other
 * table's `id` - `writeSeason` mints one on first insert and an `ON
 * CONFLICT` update never touches it, mirroring Mongo's `$setOnInsert`.
 * `user_stats.user` is different: it *is* the primary key, not a generated
 * one, because the row's whole identity is "this user's lifetime totals" -
 * see the table's own note in `core/database/schema.ts`.
 */
export async function up(db: Kysely<any>): Promise<void> {
    await db.schema
        .createTable("user_season_stats")
        .addColumn("id", "bigint", (c) => c.primaryKey())
        .addColumn("user", "bigint", (c) => c.notNull().references("users.id"))
        .addColumn("game", "bigint", (c) => c.notNull().references("games.id"))
        .addColumn("placed", "integer", (c) => c.notNull())
        .addColumn("survived", "integer", (c) => c.notNull())
        .addColumn("firstAt", "timestamptz", (c) => c.notNull())
        .addColumn("lastAt", "timestamptz", (c) => c.notNull())
        .addColumn("tag", "bigint", (c) => c.references("tags.id"))
        .addColumn("rank", "integer", (c) => c.notNull())
        .addColumn("achievements", "numeric", (c) => c.notNull().defaultTo(0))
        .addColumn("behavior", "jsonb")
        .execute();

    // The upsert key `writeSeason` conflicts on, same role as Mongo's unique
    // `(user, game)` index.
    await db.schema
        .createIndex("user_season_stats_user_game_uidx")
        .on("user_season_stats")
        .columns(["user", "game"])
        .unique()
        .execute();

    // Season leaderboard, paged.
    await db.schema
        .createIndex("user_season_stats_leaderboard_idx")
        .on("user_season_stats")
        .columns(["game", "rank"])
        .execute();

    // A player's own season history, newest first.
    await db.schema
        .createIndex("user_season_stats_user_history_idx")
        .on("user_season_stats")
        .expression(sql`"user", game desc`)
        .execute();

    await db.schema
        .createTable("user_stats")
        .addColumn("user", "bigint", (c) =>
            c.primaryKey().references("users.id"),
        )
        .addColumn("placed", "integer", (c) => c.notNull())
        .addColumn("survived", "integer", (c) => c.notNull())
        .addColumn("seasons", "integer", (c) => c.notNull())
        .addColumn("achievements", "numeric", (c) => c.notNull().defaultTo(0))
        .execute();

    await db.schema
        .createIndex("user_stats_placed_idx")
        .on("user_stats")
        .expression(sql`placed desc`)
        .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
    await db.schema.dropTable("user_stats").execute();
    await db.schema.dropTable("user_season_stats").execute();
}
