import type { FastifyInstance } from "fastify";
import type { MongoUser } from "@modules/users";
import { createdAt, webhook } from "@utils";
import { isDuplicateKeyError } from "@core/database";
import type { MongoBan } from "./entity";
import { AlreadyBannedError } from "./errors";
import { notifyBanChange } from "./notify";

/** How long a ban row may exist without a pointer before it counts as unenforced. */
const POINTER_GRACE_MS = 30_000;

/**
 * The ban `player` is actually under right now, if any.
 *
 * `player.banned` alone does not answer that: it keeps pointing at a ban for
 * up to a minute after that ban's `until` has passed, until `BanService`'s
 * sweep clears it. Treating the pointer as "already banned" in that window
 * skipped issuing a fresh ban - and the sweep then lifted the stale one,
 * leaving the player free.
 */
export async function liveBan(
    app: FastifyInstance,
    player: MongoUser,
): Promise<MongoBan | null> {
    if (!player.banned) return null;

    const ban = await app.repository.bans.findById(player.banned);
    if (!ban || ban.revokedAt) return null;

    return ban.until === null || ban.until > new Date() ? ban : null;
}

/**
 * Signs the player out everywhere, once a ban of theirs has ended.
 *
 * `issueBan` keeps the sessions so the player can be told they are banned, and
 * `/auth/refresh` does not look at bans - so a refresh token held through the
 * ban, a bot's or a thief's, kept working and was good as new the moment the
 * ban was over. Ending them here makes the lift the point everybody holding
 * one has to log in again. The ban row itself stays: it is the history.
 *
 * One at a time, not a bulk delete, so each row's cache entry is evicted
 * rather than left to its TTL.
 *
 * Each delete holds only while the player is not banned again - checked in
 * the delete itself, see `deleteUnlessBanned`: a ban issued while this runs
 * keeps the sessions for the same reason `issueBan` does, and signing the
 * player out under it answered them with a 401 and a failed refresh instead
 * of the ban.
 */
export async function endSessions(app: FastifyInstance, player: bigint) {
    const sessions = await app.repository.sessions.findMany({
        userId: player,
    });

    for (const session of sessions)
        await app.repository.sessions.deleteUnlessBanned(session.id, player);
}

/**
 * Marks a ban row revoked, unless something already has.
 *
 * Conditional on `revokedAt IS NULL` so a concurrent unban keeps the audit
 * fields it wrote - `revokedBy: null` is the sweep or a rolled-back issue,
 * not a moderator. Returns the row, or null when it was already revoked.
 */
export function revokeBan(
    app: FastifyInstance,
    ban: bigint,
    revokedBy: bigint | null,
) {
    return app.repository.bans.updateOne(
        { id: ban, revokedAt: null },
        { revokedBy, revokedAt: new Date() },
    );
}

/**
 * Ends the ban `ban` for `player`, if it is still the one their pointer names.
 * Shared by `DELETE /bans/:id` and `BanService`'s expiry sweep. Returns false
 * when another ban holds the pointer, having changed nothing.
 *
 * The steps run in an order a failure can be retried from, since there is no
 * transaction around them:
 *
 * 1. The pointer, conditionally - the commit point, and the only gate.
 * 2. The sessions. A failure here puts the pointer back and throws, so the
 *    caller's retry starts over. It used to follow the revoke with nothing
 *    to finish it: the retry found no pointer and did nothing, the sweep no
 *    longer listed a revoked ban, and a refresh token held through the ban
 *    stayed good.
 * 3. The row. A failure here leaves a live row with no pointer, which
 *    `revokeUnenforced` and `createLiveBan` both clear up.
 * 4. The player's socket - only if no newer ban took the pointer during the
 *    awaits above, or it would be told "ban over" while that one stands.
 */
export async function liftBan(
    app: FastifyInstance,
    player: bigint,
    ban: bigint,
    revokedBy: bigint | null,
): Promise<boolean> {
    const cleared = await app.repository.users.updateOne(
        { id: player, banned: ban },
        { banned: null },
    );
    if (!cleared) return false;

    try {
        await endSessions(app, player);
    } catch (err) {
        await app.repository.users
            .updateOne({ id: player, banned: null }, { banned: ban })
            .catch((restoreErr) =>
                app.log.error(
                    { err: restoreErr, player: player.toString() },
                    "bans.lift_rollback_failed",
                ),
            );

        throw err;
    }

    await revokeBan(app, ban, revokedBy);

    const now = await app.repository.users.findById(player);
    if (!now?.banned) notifyBanChange(player, null);

    return true;
}

/**
 * Revokes a live ban row nothing points at - what a lift whose revoke failed
 * leaves behind. A retried `DELETE /bans/:id` finds no pointer and would
 * otherwise answer 204 with the row still live.
 *
 * A young row is left alone, for the reason `createLiveBan` gives: it is as
 * likely another moderator's ban between its insert and its pointer write.
 * Revoked here, that ban's pointer write failed and its moderator was told
 * "already banned" while the player went unbanned.
 */
export async function revokeUnenforced(
    app: FastifyInstance,
    player: MongoUser,
    revokedBy: bigint,
) {
    const live = await app.repository.bans.findOne({
        player: player.id,
        revokedAt: null,
    });

    if (!live || live.id === player.banned) return;
    if (Date.now() - createdAt(live.id).getTime() < POINTER_GRACE_MS) return;

    await revokeBan(app, live.id, revokedBy);
}

/**
 * Inserts the ban row, which `bans_player_live_uidx` (migration 008) allows only
 * while the player has no other live one.
 *
 * That index is what makes "already banned" hold against two moderators acting
 * at once: both used to read no live ban and both insert, and the pointer then
 * kept whichever write landed last - a permanent ban could lose to a one-hour
 * one and lapse with it, while staying live in the table with nothing enforcing
 * it.
 *
 * One collision is not a refusal: a ban whose `until` passed less than a minute
 * ago is still live in the table until `BanService`'s sweep revokes it, and
 * `liveBan()` has already called it over. Revoked here the way the sweep would,
 * conditionally so a concurrent unban keeps its own audit fields, then the
 * insert is tried once more.
 */
async function createLiveBan(
    app: FastifyInstance,
    {
        player,
        moderator,
        reason,
        until,
    }: {
        player: MongoUser;
        moderator: MongoUser;
        reason: string | null;
        until: Date | null;
    },
): Promise<MongoBan> {
    const insert = () =>
        app.repository.bans.create({
            player: player.id,
            moderator: moderator.id,
            reason,
            until,
        });

    try {
        return await insert();
    } catch (err) {
        if (!isDuplicateKeyError(err, "bans_player_live_uidx")) throw err;
    }

    const live = await app.repository.bans.findOne({
        player: player.id,
        revokedAt: null,
    });

    /* Live in the table is not the same as enforced: `users.banned` is the
     * gate, and a ban whose pointer write failed - or an unban whose revoke
     * did - leaves a live row nothing points at. Refusing on that made the
     * player unbannable for good (a permanent one is never swept), so such a
     * row is revoked like an expired one and the new ban takes its place. */
    /* But a row with no pointer *yet* is also what a ban looks like between
     * its insert and its pointer write, so a young one is another moderator's
     * ban in flight, not garbage. Revoked here, it made that moderator's
     * pointer write fail and answered them "already banned" with this call's
     * term. The write is one statement under a 5s timeout, so a row older
     * than the grace has either been pointed at by now or never will be. */
    const enforced =
        live !== null &&
        ((await app.repository.users.findById(player.id))?.banned === live.id ||
            Date.now() - createdAt(live.id).getTime() < POINTER_GRACE_MS);

    if (live && enforced && (live.until === null || live.until > new Date()))
        throw new AlreadyBannedError(
            player.id.toString(),
            live.until?.getTime() ?? null,
        );

    if (live) await revokeBan(app, live.id, null);

    try {
        return await insert();
    } catch (err) {
        if (!isDuplicateKeyError(err, "bans_player_live_uidx")) throw err;

        /* Somebody else's ban won the slot the expired one freed - reported
         * with its own term. It used to be a bare 0, the very value the branch
         * above sends for a permanent ban. */
        const winner = await app.repository.bans.findActiveByPlayer(player.id);
        throw new AlreadyBannedError(
            player.id.toString(),
            winner?.until?.getTime() ?? null,
        );
    }
}

/**
 * Records a ban, marks the player, tells them if they are connected, and posts
 * the webhook.
 *
 * Shared by `POST /bans` and the rollback route so a ban issued alongside a
 * rollback is indistinguishable from one issued on its own - the four steps
 * have to happen together, and a second copy of them would drift.
 *
 * Caller's job: the authorisation checks. This does the writes.
 */
export async function issueBan(
    app: FastifyInstance,
    {
        player,
        moderator,
        reason,
        until,
    }: {
        player: MongoUser;
        moderator: MongoUser;
        reason: string | null;
        until: Date | null;
    },
): Promise<MongoBan> {
    const ban = await createLiveBan(app, { player, moderator, reason, until });

    /* Only onto a ban still live: `createLiveBan` revokes a live row nothing
     * points at, and a second moderator's call can take this one for such a
     * row in the instant before this write lands. Pointing at it anyway left
     * the player blocked by a revoked ban that no sweep would ever lift.
     *
     * And a failed write takes its ban back with it. Two writes, no
     * transaction: the row used to stay live with nothing pointing at it - the
     * player not banned, and every retry refused as "already banned". */
    let pointed: unknown;
    try {
        pointed = await app.repository.users.updateOne(
            (eb) =>
                eb.and([
                    eb("id", "=", player.id),
                    eb.exists(
                        eb
                            .selectFrom("bans")
                            .select("id")
                            .where("id", "=", ban.id)
                            .where("revokedAt", "is", null),
                    ),
                ]),
            { banned: ban.id },
        );
    } catch (err) {
        await revokeBan(app, ban.id, null).catch((revokeErr) =>
            app.log.error(
                { err: revokeErr, ban: ban.id.toString() },
                "bans.issue_rollback_failed",
            ),
        );

        throw err;
    }

    if (!pointed) {
        const winner = await app.repository.bans.findActiveByPlayer(player.id);
        throw new AlreadyBannedError(
            player.id.toString(),
            winner?.until?.getTime() ?? null,
        );
    }

    /* The player's sessions are deliberately left alone. Every path that
     * grants anything re-reads the user row - `bindUser` and `authRequired`
     * on HTTP, `authorize()` on the socket - so a token minted from one of
     * them is refused while the ban stands, whatever the session says.
     *
     * Deleting them used to be the belt to that brace, and it is what kept
     * the ban out of sight: both checks look at the session first, so a
     * banned player read as signed out - a 401 the client answers by
     * refreshing, a refresh that fails, a sign-out - and `TokenBanned`, the
     * profile's `banned` and the player's own `GET /bans/:id` were never
     * reached. Kept, they are - until the ban ends, see `endSessions`. */
    notifyBanChange(player.id, ban.id);

    // Fire-and-forget: Discord being down must not fail a moderation action.
    webhook.moderation.ban({ moderator, player, ban }).catch(() => {});

    return ban;
}
