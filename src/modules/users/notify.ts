import { clients } from "@core/websocket";
import { SOCKET_OPEN } from "@core/websocket/types";
import { SocketCloseCode } from "@protocol";
import { Envelope } from "@proto";
import type { UserRole } from "./entity";

/**
 * Tells a player's live socket its role changed, then closes it.
 *
 * `SocketConnection.user` is fixed at the upgrade (see the note on that
 * interface, and `pixel.op.ts`'s `user.role` cooldown-bypass check that reads
 * it) - so sending the new role on the wire only updates what the *client*
 * shows. The socket itself is still running with whatever role it connected
 * with: a demoted moderator keeps the bypass, a newly promoted one does not
 * get it, until something else forces a reconnect.
 *
 * Closed with `SERVICE_RESTART` rather than left to the next rotation: the
 * same benign code session rotation already uses, so the frontend reconnects
 * without surfacing an error, and the reconnect's own `resolveUser` re-reads
 * the row this just wrote - which is what actually makes the new role take
 * effect, the `UserState` above is only the client learning about it sooner
 * than that round trip.
 */
export function notifyRoleChange(player: bigint, role: UserRole) {
    const socket = clients.auth.get(player);
    if (!socket || socket.readyState !== SOCKET_OPEN) return;

    socket.send(
        Envelope.encode({
            id: 0,
            timestamp: Date.now(),
            server: {
                user: { role },
            },
        }).finish(),
    );

    socket.close(SocketCloseCode.SERVICE_RESTART, "role changed");
}
