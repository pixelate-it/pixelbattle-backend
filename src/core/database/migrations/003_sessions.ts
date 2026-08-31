import type { Kysely } from "kysely";

/**
 * No data migration - decided with the user that `sessions` isn't worth
 * carrying over (30-day refresh tokens, cutover just signs everyone out
 * once). `ON DELETE CASCADE` because a session naming a user that no longer
 * exists is meaningless, same reasoning as `user_connections`.
 *
 * Postgres has no TTL index - `SessionCleanupService` sweeps on `lastUsed`
 * instead of an index enforcing it, so `sessions_last_used_idx` is what
 * keeps that sweep cheap rather than what expires anything itself.
 */
export async function up(db: Kysely<any>): Promise<void> {
    await db.schema
        .createTable("sessions")
        .addColumn("id", "bigint", (c) => c.primaryKey())
        .addColumn("token", "text", (c) => c.notNull().unique())
        .addColumn("userId", "bigint", (c) =>
            c.notNull().references("users.id").onDelete("cascade"),
        )
        .addColumn("ua", "text")
        .addColumn("ip", "text")
        .addColumn("lastUsed", "timestamptz", (c) => c.notNull())
        .execute();

    await db.schema
        .createIndex("sessions_userId_idx")
        .on("sessions")
        .column("userId")
        .execute();

    await db.schema
        .createIndex("sessions_lastUsed_idx")
        .on("sessions")
        .column("lastUsed")
        .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
    await db.schema.dropTable("sessions").execute();
}
