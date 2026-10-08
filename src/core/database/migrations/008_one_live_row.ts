import { sql, type Kysely } from "kysely";

/**
 * Two "at most one" rules the application relied on and the schema did not
 * hold.
 *
 * **One live ban per player.** `POST /bans` and a rollback with `ban` read
 * `liveBan()` and then insert - so two moderators banning the same player at
 * once both read "no live ban" and both inserted. The `users.banned` pointer
 * ended on whichever write landed last, and the other ban stayed live in the
 * table with nothing enforcing it: a permanent ban could lose to a one-hour one
 * and lapse with it. A ban is live while `revokedAt` is null - expiry and
 * unban both set it - so that is the partial predicate. `issueBan` turns the
 * violation into `AlreadyBannedError`.
 *
 * **One Running game.** `GameStatus.Running` is `1`. `GameService.start()` ends
 * the running season before it claims the next, so the application never asks
 * for two; this is the backstop, since a second Running row is a state every
 * reader of `current` would resolve differently.
 *
 * On a database that already violates either rule this migration fails, and
 * that is the intended outcome - which row should survive is a decision for
 * whoever looks, not for a schema step.
 */
export async function up(db: Kysely<any>): Promise<void> {
    await db.schema
        .createIndex("bans_player_live_uidx")
        .on("bans")
        .column("player")
        .where(sql.ref("revokedAt"), "is", null)
        .unique()
        .execute();

    await db.schema
        .createIndex("games_one_running_uidx")
        .on("games")
        .expression(sql`(true)`)
        .where(sql.ref("status"), "=", 1)
        .unique()
        .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
    await db.schema.dropIndex("games_one_running_uidx").execute();
    await db.schema.dropIndex("bans_player_live_uidx").execute();
}
