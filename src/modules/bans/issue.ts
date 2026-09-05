import type { FastifyInstance } from "fastify";
import type { MongoUser } from "@modules/users";
import { webhook } from "@utils";
import type { MongoBan } from "./entity";
import { notifyBanChange } from "./notify";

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

    notifyBanChange(player.id, ban.id);

    // Fire-and-forget: Discord being down must not fail a moderation action.
    webhook.moderation.ban({ moderator, player, ban }).catch(() => {});

    return ban;
}
