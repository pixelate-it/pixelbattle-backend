import { sql, type Kysely } from "kysely";

/**
 * When a season's territories were stored, apart from its player stats.
 *
 * `statsComputedAt` cannot say it: a season aggregated before 010 existed,
 * one without the tag war, and one whose territory replay failed all have it
 * stamped and no territory rows - exactly what a season in which nobody held
 * anything looks like. `GET /territories/seasons/:id` answers `unavailable`
 * while this is null.
 *
 * Backfilled only where rows prove the territories were written. A stored
 * season in which nobody held anything has none and stays null, which reads
 * as unavailable rather than empty - the cheaper mistake of the two.
 */
export async function up(db: Kysely<any>): Promise<void> {
    await db.schema
        .alterTable("games")
        .addColumn("territoriesComputedAt", "timestamptz")
        .execute();

    await sql`
        update games set "territoriesComputedAt" = "statsComputedAt"
        where "statsComputedAt" is not null
          and exists (select 1 from territory_seasons where game = games.id)
    `.execute(db);
}

export async function down(db: Kysely<any>): Promise<void> {
    await db.schema
        .alterTable("games")
        .dropColumn("territoriesComputedAt")
        .execute();
}
