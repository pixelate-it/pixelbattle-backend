import { sql, type Kysely } from "kysely";

/**
 * Indexes the two `users` columns public routes look members up by.
 *
 * Postgres does not index a referencing column on its own, and `005_tags.ts`
 * only declared the `users.tag` foreign key - the `{ tag: 1 }` index the Mongo
 * schema had was never carried over. So `GET /tags/:id` (its member count),
 * `GET /tags/:id/members` and a disband's member clear each read the whole
 * table, and so did `GET /moderators` on `role`. All of them are public and
 * uncached, which made the cost of a request grow with the player base.
 *
 * `(tag, id)` because the member listing pages in id order. Partial on
 * `tag is not null`, since most players are in no tag at all; `tag = $1`
 * implies it, so the planner can use it for a parameterised query. `role` is
 * a plain index: the route asks `role >= $1` with a bound parameter, which a
 * partial index on a constant would not be proven to cover.
 */
export async function up(db: Kysely<any>): Promise<void> {
    await db.schema
        .createIndex("users_tag_id_idx")
        .on("users")
        .columns(["tag", "id"])
        .where(sql.ref("tag"), "is not", null)
        .execute();

    await db.schema
        .createIndex("users_role_idx")
        .on("users")
        .column("role")
        .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
    await db.schema.dropIndex("users_role_idx").execute();
    await db.schema.dropIndex("users_tag_id_idx").execute();
}
