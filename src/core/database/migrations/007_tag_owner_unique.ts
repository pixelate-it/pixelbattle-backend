import { sql, type Kysely } from "kysely";

/**
 * One live tag per owner, as a constraint rather than as a hope.
 *
 * `POST /tags` reads `findOwnedBy(user.id)` and throws `TagAlreadyOwnedError`
 * on a hit, then awaits an insert - so two requests from one founder both read
 * "no tag" and both insert. `005_tags.ts` declared `tags_owner_idx` and it is
 * not unique, so nothing below the route refused the second one. The loser's
 * `users.tag` write is then overwritten by the winner's, leaving a live tag
 * whose founder is not a member of it - and still its full owner, because
 * `requireOwnedTag` authorises on `tags.owner`, never on `users.tag`. They can
 * rename it, transfer it, disband it and accept join requests into it, and a
 * second player joining produces a tag whose members disagree with its owner's
 * own membership pointer.
 *
 * Partial on `disbandedAt is null`, exactly like `tags_name_live_uidx`: a
 * dissolved tag keeps its row (the leaderboard still names it for as long as
 * its pixels are on the canvas), so only the live ones may be unique. The
 * route catches the violation and answers `TagAlreadyOwnedError`, the same way
 * it already turns a `tags_name_live_uidx` violation into `TagNameTakenError`.
 *
 * `tags_owner_idx` stays: it covers a lookup across dissolved rows too, which
 * this partial index cannot serve.
 *
 * On a database that already holds two live tags for one owner this migration
 * fails, and that is the intended outcome - the rows are the bug's output and
 * which of them should survive is a decision for whoever looks, not for a
 * schema step.
 */
export async function up(db: Kysely<any>): Promise<void> {
    await db.schema
        .createIndex("tags_owner_live_uidx")
        .on("tags")
        .column("owner")
        .where(sql.ref("disbandedAt"), "is", null)
        .unique()
        .execute();
}

export async function down(db: Kysely<any>): Promise<void> {
    await db.schema.dropIndex("tags_owner_live_uidx").execute();
}
