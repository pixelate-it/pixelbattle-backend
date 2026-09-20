import { sql, type Kysely } from "kysely";

/**
 * `creator`/`owner` reference `users(id)` directly, same as `bans`. The
 * live-only unique name index is a plain partial index here, not the
 * collation + partial-filter combination Mongo needed and had to fall back
 * from at boot if an existing database already violated it - Postgres's
 * `lower(name)` index is exact and correct from the first migration, so
 * there's no drop-and-recreate dance to port.
 *
 * `users.tag` gets its `REFERENCES` here too, same reasoning as `002_bans.ts`
 * adding `users_banned_fk` once `bans` exists - `001_users.ts` couldn't
 * declare it because this table didn't exist yet.
 */
export async function up(db: Kysely<any>): Promise<void> {
    await db.schema
        .createTable("tags")
        .addColumn("id", "bigint", (c) => c.primaryKey())
        .addColumn("name", "text", (c) => c.notNull())
        .addColumn("creator", "bigint", (c) =>
            c.notNull().references("users.id"),
        )
        .addColumn("owner", "bigint", (c) => c.notNull().references("users.id"))
        .addColumn("joinMode", "smallint", (c) =>
            c.notNull().check(sql`"joinMode" in (0, 1)`),
        )
        .addColumn("color", "text")
        .addColumn("memberCount", "integer", (c) => c.notNull().defaultTo(0))
        .addColumn("disbandedAt", "timestamptz")
        .execute();

    await db.schema
        .createIndex("tags_name_live_uidx")
        .on("tags")
        .column(sql`lower(name)`)
        .where(sql.ref("disbandedAt"), "is", null)
        .unique()
        .execute();

    await db.schema
        .createIndex("tags_owner_idx")
        .on("tags")
        .column("owner")
        .execute();

    await db.schema
        .createIndex("tags_memberCount_idx")
        .on("tags")
        .column(sql`"memberCount" desc`)
        .execute();

    // "when did this owner last dissolve one?" - see lastDisbandedBy.
    await db.schema
        .createIndex("tags_owner_disbandedAt_idx")
        .on("tags")
        .column(sql`owner, "disbandedAt" desc`)
        .execute();

    await db.schema
        .createTable("tag_requests")
        .addColumn("id", "bigint", (c) => c.primaryKey())
        .addColumn("tag", "bigint", (c) => c.notNull().references("tags.id"))
        .addColumn("user", "bigint", (c) => c.notNull().references("users.id"))
        .addColumn("status", "smallint", (c) =>
            c
                .notNull()
                .defaultTo(0)
                .check(sql`status in (0, 1, 2, 3)`),
        )
        .addColumn("resolvedAt", "timestamptz")
        .addColumn("resolvedBy", "bigint", (c) => c.references("users.id"))
        .execute();

    // The owner's queue, oldest application first.
    await db.schema
        .createIndex("tag_requests_tag_status_id_idx")
        .on("tag_requests")
        .columns(["tag", "status", "id"])
        .execute();

    // "have I applied anywhere?"
    await db.schema
        .createIndex("tag_requests_user_status_idx")
        .on("tag_requests")
        .columns(["user", "status"])
        .execute();

    // One *pending* request per pair. Partial rather than plain unique so a
    // rejected applicant can apply again later.
    await db.schema
        .createIndex("tag_requests_pending_uidx")
        .on("tag_requests")
        .columns(["tag", "user"])
        .where(sql.ref("status"), "=", 0)
        .unique()
        .execute();

    await db.schema
        .alterTable("users")
        .addForeignKeyConstraint("users_tag_fk", ["tag"], "tags", ["id"])
        .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
    await db.schema
        .alterTable("users")
        .dropConstraint("users_tag_fk")
        .execute();
    await db.schema.dropTable("tag_requests").execute();
    await db.schema.dropTable("tags").execute();
}
