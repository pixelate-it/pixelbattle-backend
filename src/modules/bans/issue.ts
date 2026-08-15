import type { FastifyInstance } from "fastify";
import Long from "long";
import { clients } from "@core/websocket";
import { Envelope } from "@proto";
import type { MongoUser } from "@modules/users";
import { webhook } from "@utils";
import type { MongoBan } from "./entity";
import { SOCKET_OPEN } from "@core/websocket/types";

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
        player: player._id,
        moderator: moderator._id,
        reason,
        until,
    });

    await app.repository.users.updateOne(
        { _id: player._id },
        { $set: { banned: ban._id } },
    );

    const ws = clients.auth.get(player._id);
    if (ws && ws.readyState === SOCKET_OPEN) {
        ws.send(
            Envelope.encode({
                id: 0,
                timestamp: Date.now(),
                server: { user: { banned: Long.fromBigInt(ban._id) } },
            }).finish(),
        );
    }

    // Fire-and-forget: Discord being down must not fail a moderation action.
    webhook.moderation.ban({ moderator, player, ban }).catch(() => {});

    return ban;
}
