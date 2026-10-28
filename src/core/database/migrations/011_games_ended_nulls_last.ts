import { sql, type Kysely } from "kysely";

/**
 * Rebuilds `findLastEnded`'s index to match its sort, which is now
 * `"endedAt" desc nulls last`.
 *
 * Postgres sorts a null first under `desc`, so a migrated season with no
 * `endedAt` used to come back as the last one to finish. The query says
 * `nulls last` now, and an index declared plain `desc` (implicitly nulls
 * first) no longer matches that order, so it is rebuilt the same way.
 */
export async function up(db: Kysely<any>): Promise<void> {
    await db.schema.dropIndex("games_status_endedAt_startsAt_idx").execute();

    await db.schema
        .createIndex("games_status_endedAt_startsAt_idx")
        .on("games")
        .column(sql`status, "endedAt" desc nulls last, "startsAt" desc`)
        .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
    await db.schema.dropIndex("games_status_endedAt_startsAt_idx").execute();

    await db.schema
        .createIndex("games_status_endedAt_startsAt_idx")
        .on("games")
        .column(sql`status, "endedAt" desc, "startsAt" desc`)
        .execute();
}
