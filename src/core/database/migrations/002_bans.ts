import type { Kysely } from "kysely";

/**
 * `moderator`/`player`/`revokedBy` reference `users(id)` directly - `users`
 * is guaranteed to exist by migration order (see `001_users.ts`). The
 * reverse reference, `users.banned -> bans(id)`, couldn't be declared there
 * for the same reason and is added here instead, now that this table
 * exists.
 */
export async function up(db: Kysely<any>): Promise<void> {
    await db.schema
        .createTable("bans")
        .addColumn("id", "bigint", (c) => c.primaryKey())
        .addColumn("moderator", "bigint", (c) =>
            c.notNull().references("users.id"),
        )
        .addColumn("player", "bigint", (c) =>
            c.notNull().references("users.id"),
        )
        .addColumn("reason", "text")
        .addColumn("until", "timestamptz")
        .addColumn("revokedAt", "timestamptz")
        .addColumn("revokedBy", "bigint", (c) => c.references("users.id"))
        .execute();

    await db.schema
        .createIndex("bans_player_idx")
        .on("bans")
        .column("player")
        .execute();
    await db.schema
        .createIndex("bans_until_idx")
        .on("bans")
        .column("until")
        .execute();

    await db.schema
        .alterTable("users")
        .addForeignKeyConstraint("users_banned_fk", ["banned"], "bans", ["id"])
        .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
    await db.schema
        .alterTable("users")
        .dropConstraint("users_banned_fk")
        .execute();
    await db.schema.dropTable("bans").execute();
}
