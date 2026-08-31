import { sql, type Kysely } from "kysely";

/**
 * `role` is `SMALLINT` bounded to the values `UserRole` (@modules/users)
 * actually declares, including the reserved gap - a `CHECK` rather than a
 * native Postgres `ENUM` because the app already models the gap numerically
 * and an `ENUM` doesn't reorder or gain a value as cheaply as this does.
 *
 * `tag`/`banned` keep their Mongo-era names rather than an `_id`-suffixed
 * one - see `schema.ts`'s `UsersTable` for why - and are declared here
 * without a `REFERENCES` clause either way: `tags` and `bans` don't exist
 * yet at this point in the migration order. Their own phase's migration
 * adds the constraint once its table does.
 */
export async function up(db: Kysely<any>): Promise<void> {
    await db.schema
        .createTable("users")
        .addColumn("id", "bigint", (c) => c.primaryKey())
        .addColumn("username", "text", (c) => c.notNull())
        .addColumn("tag", "bigint")
        .addColumn("role", "smallint", (c) =>
            c
                .notNull()
                .defaultTo(0)
                .check(sql`role in (0, 4, 5, 6)`),
        )
        // NUMERIC, not INTEGER - a decimal-string bitfield, same reasoning
        // as user_stats.achievements (see MongoUser.badges).
        .addColumn("badges", "numeric", (c) => c.notNull().defaultTo(0))
        .addColumn("avatar", "text")
        .addColumn("banned", "bigint")
        .execute();

    await db.schema
        .createIndex("users_username_ci_uidx")
        .on("users")
        .column(sql`lower(username)`)
        .unique()
        .execute();

    await db.schema
        .createTable("user_connections")
        .addColumn("user_id", "bigint", (c) =>
            c.notNull().references("users.id").onDelete("cascade"),
        )
        .addColumn("provider", "text", (c) =>
            c
                .notNull()
                .check(
                    sql`provider in ('discord', 'google', 'twitch', 'github')`,
                ),
        )
        .addColumn("external_id", "text", (c) => c.notNull())
        .addColumn("username", "text", (c) => c.notNull())
        .addColumn("visible", "boolean", (c) => c.notNull().defaultTo(true))
        .addPrimaryKeyConstraint("user_connections_pk", ["user_id", "provider"])
        .execute();

    await db.schema
        .createIndex("user_connections_provider_external_id_uidx")
        .on("user_connections")
        .columns(["provider", "external_id"])
        .unique()
        .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
    await db.schema.dropTable("user_connections").execute();
    await db.schema.dropTable("users").execute();
}
