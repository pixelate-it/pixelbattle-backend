import { afterEach, describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { clients } from "@core/websocket";
import { SOCKET_OPEN } from "@core/websocket/types";
import type { AppSocket } from "@core/websocket/types";
import { BanService } from "./service";
import type { MongoBan } from "./entity";

const PLAYER = 900_000_000_000_000_001n;
const OLD_BAN = 800_000_000_000_000_001n;
const NEW_BAN = 800_000_000_000_000_002n;

const ban = (id: bigint, over: Partial<MongoBan> = {}): MongoBan =>
    ({
        id,
        player: PLAYER,
        moderator: 1n,
        reason: null,
        until: new Date(Date.now() - 1000),
        revokedBy: null,
        revokedAt: null,
        ...over,
    }) as MongoBan;

interface UserUpdate {
    filter: Record<string, unknown>;
    data: Record<string, unknown>;
}

/**
 * The slice of the app `expire()` touches, with the `users` row behaving the way
 * Postgres does: a conditional update matches nothing and returns null when the
 * row has moved on.
 */
function makeApp(expired: MongoBan[], banned: bigint | null) {
    const userUpdates: UserUpdate[] = [];
    const banUpdates: UserUpdate[] = [];
    const sessions = new Set([1n, 2n]);
    let current = banned;

    const app = {
        log: { error: () => {}, warn: () => {}, info: () => {} },
        repository: {
            sessions: {
                findMany: async () => [...sessions].map((id) => ({ id })),
                deleteUnlessBanned: async (id: bigint) =>
                    current === null && sessions.delete(id),
            },
            bans: {
                expired: async () => expired,
                updateOne: async (
                    filter: Record<string, unknown>,
                    data: Record<string, unknown>,
                ) => {
                    banUpdates.push({ filter, data });
                    return {};
                },
            },
            users: {
                findById: async () => ({ id: PLAYER, banned: current }),
                updateOne: async (
                    filter: Record<string, unknown>,
                    data: Record<string, unknown>,
                ) => {
                    userUpdates.push({ filter, data });

                    if ("banned" in filter && filter.banned !== current)
                        return null;

                    current = (data.banned as bigint | null) ?? null;
                    return { id: PLAYER, banned: current };
                },
            },
        },
    } as unknown as FastifyInstance;

    return { app, userUpdates, banUpdates, sessions };
}

/** Whatever the player's socket was told, in order. */
function watchSocket() {
    const sent: Uint8Array[] = [];
    const socket = {
        readyState: SOCKET_OPEN,
        send: (frame: Uint8Array) => sent.push(frame),
        close: () => {},
    } as unknown as AppSocket;

    clients.auth.set(PLAYER, socket);

    return sent;
}

afterEach(() => {
    clients.auth.delete(PLAYER);
});

/** `expire()` is private; the interval is the only production caller. */
const expire = (service: BanService) =>
    (service as unknown as { expire(): Promise<void> }).expire();

describe("BanService.expire", () => {
    test("clears the pointer for a ban that is still the player's", async () => {
        const { app, userUpdates, banUpdates, sessions } = makeApp(
            [ban(OLD_BAN)],
            OLD_BAN,
        );
        const service = BanService.create(app);
        const sent = watchSocket();

        try {
            await expire(service);
        } finally {
            service.destroy();
        }

        expect(userUpdates).toEqual([
            {
                filter: { id: PLAYER, banned: OLD_BAN },
                data: { banned: null },
            },
        ]);
        expect(banUpdates).toHaveLength(1);
        // The player's own UI has to hear it, or they stay banned on screen.
        expect(sent).toHaveLength(1);
        /* Kept through the ban so the player could be told of it; ended with
         * it, so a refresh token held all along is not good as new. */
        expect(sessions.size).toBe(0);
    });

    /**
     * The sweep reads `expired()` and then awaits a write per entry, so a
     * moderator has a whole round trip per ban to issue a fresh one - which
     * `POST /bans` permits, because the old ban's `until` has already passed.
     *
     * Unconditional, the clear then nulled the pointer to that *live* ban. And
     * `users.banned` is the whole gate: `bindUser` refuses to populate
     * `request.user` on it and `pixel.op.ts` throws `UserBannedError` on it, so
     * an actively-banned account was silently let back in.
     */
    test("leaves the pointer alone once a newer ban holds it", async () => {
        const { app, userUpdates, banUpdates, sessions } = makeApp(
            [ban(OLD_BAN)],
            // What the row says by the time the sweep gets to its write.
            NEW_BAN,
        );
        const service = BanService.create(app);
        const sent = watchSocket();

        try {
            await expire(service);
        } finally {
            service.destroy();
        }

        // It tried, and the filter is what made it a no-op.
        expect(userUpdates).toEqual([
            {
                filter: { id: PLAYER, banned: OLD_BAN },
                data: { banned: null },
            },
        ]);

        // The expired row is still marked revoked - that part is about the ban,
        // not about the player's pointer.
        expect(banUpdates).toHaveLength(1);

        // And nothing told the player they were free, because they are not.
        expect(sent).toEqual([]);
        // Nor were they signed out: the newer ban is still to be shown.
        expect(sessions.size).toBe(2);
    });
});
