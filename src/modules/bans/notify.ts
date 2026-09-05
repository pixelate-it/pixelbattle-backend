import Long from "long";
import { clients } from "@core/websocket";
import { SOCKET_OPEN } from "@core/websocket/types";
import { Envelope } from "@proto";

/**
 * Tells a player's live socket that their ban state changed.
 *
 * One function because there are three places a ban changes - it is issued
 * (`issueBan`), a moderator lifts it (`DELETE /bans/:id`), or it runs out
 * (`BanService.expire`) - and each of them used to hand-roll this envelope.
 * They drifted, in the one way that is invisible from either side: the lift
 * sent an *empty* `UserState`, and an empty one says nothing at all.
 *
 * `banned` is `optional uint64` on the wire, so absent and zero are different
 * messages, and the client reads them differently on purpose:
 *
 * - **absent** is "not mentioned". The same `UserState` carries nothing but a
 *   cooldown when a socket connects, so a client that read an absent field as
 *   "not banned" would clear a real ban on every reconnect.
 * - **zero** is "the ban you had is over" - what an expiry announces, and
 *   therefore what a lift has to announce too.
 *
 * A lift that sends neither is not a smaller message; it is no message. The
 * player stayed banned in their own UI until they happened to reload.
 */
export function notifyBanChange(player: bigint, ban: bigint | null) {
    const socket = clients.auth.get(player);
    if (!socket || socket.readyState !== SOCKET_OPEN) return;

    socket.send(
        Envelope.encode({
            id: 0,
            timestamp: Date.now(),
            server: {
                // Zero rather than absent when the ban is gone - see above.
                user: {
                    banned: ban === null ? Long.UZERO : Long.fromBigInt(ban),
                },
            },
        }).finish(),
    );
}
