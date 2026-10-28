import { sql, type Kysely } from "kysely";

/**
 * The territories' durable half - plans/territories-plan.md.
 *
 * `games.territoryRules` pins every territory rule to the season it was
 * created for. The sector size has to be: it is what the stored map's
 * coordinates mean. The others have to be as well, because the live ledger,
 * a boot's replay and the season-end aggregation each rebuild the season's
 * score from them - read from the environment instead, a tunable changed
 * mid-season silently re-scored everything already paid at the next boot.
 * The `TERRITORY_*` variables are what a *new* season is created with.
 * Defaulted to those variables' own defaults, so a season already running
 * when this is applied plays by the calibrated rules.
 *
 * `games.territoriesComputedAt` says when the aggregation job stored a
 * season's territories. `statsComputedAt` cannot: a season without the tag
 * war, one aggregated before territories existed and one whose territory
 * replay failed all have it stamped and no territory rows - exactly what a
 * season in which nobody held anything looks like.
 *
 * Both tables are rewritten whole per season by the aggregation job - a
 * delete and an insert in one transaction - so `id` is a plain snowflake
 * with nothing depending on it surviving a re-run, and the uniqueness that
 * matters is the `(game, ...)` index beside it.
 */
export async function up(db: Kysely<any>): Promise<void> {
    await db.schema
        .alterTable("games")
        .addColumn("territoryRules", "jsonb", (c) =>
            c
                .notNull()
                .defaultTo(
                    sql`'{"sectorSize":20,"maturityMs":600000,"holdShare":0.3,"sampleMs":60000}'`,
                ),
        )
        .addColumn("territoriesComputedAt", "timestamptz")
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
    await db.schema
        .alterTable("games")
        .dropColumn("territoriesComputedAt")
        .dropColumn("territoryRules")
        .execute();
}
