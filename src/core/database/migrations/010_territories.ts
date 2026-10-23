import { type Kysely } from "kysely";

/**
 * The territories' durable half - plans/territories-plan.md.
 *
 * `games.sectorSize` is the one territory rule a season is pinned to. The
 * others (`maturityMs`, `holdShare`, `sampleMs`) are tunables a deployment
 * may adjust, and the season-end replay simply uses whatever is configured
 * then; the sector size cannot change like that, because it is what the
 * stored map's coordinates mean. Defaulted to the same 20 as
 * `config.territories.sectorSize`, so a season already running when this is
 * applied plays at the calibrated size rather than an arbitrary one.
 *
 * Both tables are rewritten whole per season by the aggregation job - a
 * delete and an insert in one transaction - so `id` is a plain snowflake
 * with nothing depending on it surviving a re-run, and the uniqueness that
 * matters is the `(game, ...)` index beside it.
 */
export async function up(db: Kysely<any>): Promise<void> {
    await db.schema
        .alterTable("games")
        .addColumn("sectorSize", "integer", (c) => c.notNull().defaultTo(20))
        .execute();

    await db.schema
        .createTable("territory_seasons")
        .addColumn("id", "bigint", (c) => c.primaryKey())
        .addColumn("game", "bigint", (c) => c.notNull().references("games.id"))
        .addColumn("tag", "bigint", (c) => c.notNull().references("tags.id"))
        .addColumn("score", "double precision", (c) => c.notNull())
        .addColumn("peakSectors", "integer", (c) => c.notNull())
        .addColumn("finalSectors", "integer", (c) => c.notNull())
        .execute();

    // One row per tag per season; also the season's standings, by game.
    await db.schema
        .createIndex("territory_seasons_game_tag_uidx")
        .on("territory_seasons")
        .columns(["game", "tag"])
        .unique()
        .execute();

    // The campaign: every season of one tag, summed.
    await db.schema
        .createIndex("territory_seasons_tag_idx")
        .on("territory_seasons")
        .column("tag")
        .execute();

    await db.schema
        .createTable("territory_sectors")
        .addColumn("id", "bigint", (c) => c.primaryKey())
        .addColumn("game", "bigint", (c) => c.notNull().references("games.id"))
        .addColumn("x", "integer", (c) => c.notNull())
        .addColumn("y", "integer", (c) => c.notNull())
        .addColumn("tag", "bigint", (c) => c.notNull().references("tags.id"))
        .execute();

    await db.schema
        .createIndex("territory_sectors_game_xy_uidx")
        .on("territory_sectors")
        .columns(["game", "x", "y"])
        .unique()
        .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
    await db.schema.dropTable("territory_sectors").execute();
    await db.schema.dropTable("territory_seasons").execute();
    await db.schema.alterTable("games").dropColumn("sectorSize").execute();
}
