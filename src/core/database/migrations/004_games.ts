import { sql, type Kysely } from "kysely";

/**
 * No FK columns - unlike every other table so far, `games` doesn't reference
 * `users`. `discordEventId`'s uniqueness needs no partial-index workaround
 * here (see `schema.ts`'s `GamesTable`).
 */
export async function up(db: Kysely<any>): Promise<void> {
    await db.schema
        .createTable("games")
        .addColumn("id", "bigint", (c) => c.primaryKey())
        .addColumn("name", "text", (c) => c.notNull())
        .addColumn("status", "smallint", (c) =>
            c.notNull().check(sql`status in (0, 1, 2, 3)`),
        )
        .addColumn("cooldown", "integer", (c) => c.notNull())
        .addColumn("width", "integer", (c) => c.notNull())
        .addColumn("height", "integer", (c) => c.notNull())
        .addColumn("minX", "integer", (c) => c.notNull().defaultTo(0))
        .addColumn("minY", "integer", (c) => c.notNull().defaultTo(0))
        .addColumn("startsAt", "timestamptz", (c) => c.notNull())
        .addColumn("endsAt", "timestamptz")
        .addColumn("startedAt", "timestamptz")
        .addColumn("endedAt", "timestamptz")
        .addColumn("tagsEnabled", "boolean", (c) => c.notNull().defaultTo(true))
        .addColumn("modes", "jsonb", (c) => c.notNull().defaultTo(sql`'[]'`))
        .addColumn("statsComputedAt", "timestamptz")
        .addColumn("statsStartedAt", "timestamptz")
        .addColumn("statsError", "text")
        .addColumn("recording", "text")
        .addColumn("discordEventId", "text")
        .execute();

    await db.schema
        .createIndex("games_status_startsAt_idx")
        .on("games")
        .columns(["status", "startsAt"])
        .execute();

    await db.schema
        .createIndex("games_startsAt_idx")
        .on("games")
        .expression(sql`"startsAt" desc`)
        .execute();

    // Backs findLastEnded's "most recently finished season" sort.
    await db.schema
        .createIndex("games_status_endedAt_startsAt_idx")
        .on("games")
        .expression(sql`status, "endedAt" desc, "startsAt" desc`)
        .execute();

    await db.schema
        .createIndex("games_discordEventId_uidx")
        .on("games")
        .column("discordEventId")
        .unique()
        .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
    await db.schema.dropTable("games").execute();
}
