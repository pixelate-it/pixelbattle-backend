import type { FastifyInstance } from "fastify";
import type { MongoUser } from "@modules/users";
import { webhook } from "@utils";
import type { MongoBan } from "./entity";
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
    const ban = await app.repository.bans.create({
        player: player.id,
        moderator: moderator.id,
        reason,
        until,
    });

    await app.repository.users.updateOne({ id: player.id }, { banned: ban.id });

    /* Revoke every live session so a refresh token issued before the ban
     * can't keep minting fresh access tokens against a since-banned account -
     * bindUser's own session check closes the rest of the gap, but a
     * banned player's refresh_token would otherwise still pass it (a fresh
     * session, re-checked, is a *live* one) for as long as that cookie's
     * 30-day lifetime. One at a time through deleteOne, not a bulk delete,
     * so each row's cache entry is evicted individually rather than left to
     * expire on its own TTL. */
    const sessions = await app.repository.sessions.findMany({
        userId: player.id,
    });
    for (const session of sessions) {
        await app.repository.sessions.deleteOne({ id: session.id });
    }

    notifyBanChange(player.id, ban.id);

    // Fire-and-forget: Discord being down must not fail a moderation action.
    webhook.moderation.ban({ moderator, player, ban }).catch(() => {});

    return ban;
}
