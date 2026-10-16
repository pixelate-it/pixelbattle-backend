import type { FastifyInstance } from "fastify";
import type { MongoUser } from "@modules/users";
import { webhook } from "@utils";
import { isDuplicateKeyError } from "@core/database";
import type { MongoBan } from "./entity";
import { AlreadyBannedError } from "./errors";
import { notifyBanChange } from "./notify";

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
 * One at a time through `deleteOne`, not a bulk delete, so each row's cache
 * entry is evicted rather than left to its TTL.
 */
export async function endSessions(app: FastifyInstance, player: bigint) {
    const sessions = await app.repository.sessions.findMany({
        userId: player,
    });

    for (const session of sessions)
        await app.repository.sessions.deleteOne({ id: session.id });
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

    if (live && (live.until === null || live.until > new Date()))
        throw new AlreadyBannedError(
            player.id.toString(),
            live.until?.getTime() ?? null,
        );

    if (live)
        await app.repository.bans.updateOne(
            { id: live.id, revokedAt: null },
            { revokedBy: null, revokedAt: new Date() },
        );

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

    await app.repository.users.updateOne({ id: player.id }, { banned: ban.id });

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
