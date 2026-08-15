import type { AppSocket } from "./types";

/**
 * Every connected socket, and the signed-in ones by player.
 *
 * A leaf on purpose: the socket lifecycle needs the counts (proof-of-work
 * prices itself against load) and so does the transport that owns the sockets,
 * and a shared module is what keeps those two from importing each other.
 */
export const clients = {
    all: new Set<AppSocket>(),
    auth: new Map<bigint, AppSocket>(),
};

/**
 * The number shown to players as "online".
 *
 * Signed-in players, not open sockets. `clients.all` counts connections, and a
 * connection is free: a browser with sixty tabs of the canvas open is sixty
 * entries in it, and one person. That is not a hypothetical - it is how the
 * counter was first found to be wrong - and nothing bounds it except
 * `maxConnectionsPerIp`, which is sized for a household rather than for the
 * honesty of a number on the header.
 *
 * `clients.auth` is keyed by user id and holds at most one socket per account
 * (the duplicate-session kick sees to that), so it is a count of people by
 * construction. Signed-out spectators are not counted at all - there is no
 * identity to count them by, and an anonymous socket is exactly the one that
 * costs nothing to open.
 *
 * Deliberately *not* what feeds `pow.getDifficulty`: that one is a load
 * signal, and load is made of sockets.
 */
export function onlineCount() {
    return clients.auth.size;
}
