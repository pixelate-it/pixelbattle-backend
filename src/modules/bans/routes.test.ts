import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { FastifyReply, FastifyRequest } from "fastify";
import { UserRole, type MongoUser } from "@modules/users";
import { webhook } from "@utils";
import { BanChangedError } from "./errors";
import { liveBan } from "./issue";
import { remove } from "./routes/delete.route";
import { get } from "./routes/get.route";
import { EntityNotFoundError } from "@core/errors/api";
import { NotAuthorizedError } from "@modules/auth/errors";

/* The route posts the unban to the moderation webhook, whose URL comes from
 * `.env` - a developer's local one can be the real channel. */
beforeAll(() => {
    spyOn(webhook.moderation, "unban").mockResolvedValue(undefined as never);
});

const PLAYER = 1_001_000_000_000_000_001n;
const MODERATOR = 9n;
const OLD_BAN = 111n;
const NEW_BAN = 222n;

const makePlayer = (banned: bigint | null): MongoUser => ({
    id: PLAYER,
    username: "player",
    tag: null,
    role: UserRole.User,
    badges: "0",
    avatar: null,
    banned,
});

/**
 * In-memory stand-ins whose `updateOne` honours its whole filter, the way
 * `BaseRepository` does - a stand-in that matched on `id` alone would pass the
 * race below vacuously.
 *
 * `findById` hands back the row as it was when called and then waits on
 * `gate`, so a test can change the row between the handler's read and its
 * write - the window a second moderator's `POST /bans` lands in.
 */
function makeApp(initial: MongoUser) {
    const users = new Map([[initial.id, initial]]);
    const bans = new Map<bigint, { id: bigint; revokedAt: Date | null }>([
        [OLD_BAN, { id: OLD_BAN, revokedAt: null }],
        [NEW_BAN, { id: NEW_BAN, revokedAt: null }],
    ]);

    const sessions = new Set([1n, 2n]);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));

    const update = <T extends { id: bigint }>(
        store: Map<bigint, T>,
        filter: Record<string, unknown>,
        change: Partial<T>,
    ) => {
        const current = store.get(filter.id as bigint);
        if (
            !current ||
            !Object.entries(filter).every(
                ([key, value]) =>
                    (current as Record<string, unknown>)[key] === value,
            )
        )
            return null;

        const next = { ...current, ...change };
        store.set(next.id, next);
        return next;
    };

    const app = {
        log: { info() {}, warn() {}, error() {} },
        repository: {
            sessions: {
                findMany: async () => [...sessions].map((id) => ({ id })),
                deleteUnlessBanned: async (id: bigint, player: bigint) =>
                    !users.get(player)?.banned && sessions.delete(id),
            },
            users: {
                async findById(id: bigint) {
                    const row = users.get(id);
                    const copy = row && { ...row };
                    await gate;
                    return copy ?? null;
                },
                async updateOne(
                    filter: Record<string, unknown>,
                    change: Partial<MongoUser>,
                ) {
                    return update(users, filter, change);
                },
            },
            bans: {
                async updateOne(
                    filter: Record<string, unknown>,
                    change: { revokedAt?: Date | null },
                ) {
                    return update(bans, filter, change);
                },
            },
        },
    };

    return { app, users, bans, sessions, release };
}

function lift(app: unknown) {
    let status: number | null = null;
    const reply = {
        code(value: number) {
            status = value;
            return reply;
        },
        send() {
            return reply;
        },
    };

    const request = {
        params: { id: PLAYER.toString() },
        server: app,
        user: { id: MODERATOR, role: UserRole.Moderator, username: "mod" },
    };

    const handled = (
        remove.handler as unknown as (
            request: FastifyRequest,
            reply: FastifyReply,
        ) => Promise<unknown>
    )(request as never, reply as never);

    return { handled, status: () => status };
}

describe("DELETE /bans/:id", () => {
    test("lifts the ban the player carries", async () => {
        const { app, users, bans, sessions, release } = makeApp(
            makePlayer(OLD_BAN),
        );
        const { handled, status } = lift(app);

        release();
        await handled;

        expect(status()).toBe(204);
        expect(users.get(PLAYER)!.banned).toBeNull();
        expect(bans.get(OLD_BAN)!.revokedAt).not.toBeNull();
        // Signed out everywhere, so a token held through the ban is spent.
        expect(sessions.size).toBe(0);
    });

    /* Regression: the clear used to be `updateOne({ id }, { banned: null })`,
     * so a newer ban issued between the read and the write had its pointer
     * nulled - the player unbanned while that ban's row still read as active.
     * `BanService.expire()` had already been fixed for exactly this. */
    test("leaves a newer ban alone when one lands mid-request", async () => {
        const { app, users, bans, sessions, release } = makeApp(
            makePlayer(OLD_BAN),
        );
        const { handled } = lift(app);

        // A second moderator's POST /bans, while this request is reading.
        users.set(PLAYER, makePlayer(NEW_BAN));
        release();

        await expect(handled).rejects.toBeInstanceOf(BanChangedError);

        expect(users.get(PLAYER)!.banned).toBe(NEW_BAN);
        expect(bans.get(NEW_BAN)!.revokedAt).toBeNull();
        // Not the one this request meant to lift either - it did nothing.
        expect(bans.get(OLD_BAN)!.revokedAt).toBeNull();
        expect(sessions.size).toBe(2);
    });
});

describe("GET /bans/:id", () => {
    const BAN = {
        id: OLD_BAN,
        player: PLAYER,
        moderator: MODERATOR,
        reason: null,
        until: null,
        revokedBy: null,
        revokedAt: null,
    };

    function read(viewer: {
        user?: Partial<MongoUser> | null;
        banned?: Partial<MongoUser> | null;
    }) {
        let reads = 0;
        let body: unknown;
        const reply = {
            code: () => reply,
            send(value: unknown) {
                body = value;
                return reply;
            },
        };
        const request = {
            params: { id: OLD_BAN.toString() },
            user: viewer.user ?? null,
            banned: viewer.banned ?? null,
            server: {
                repository: {
                    bans: {
                        async findById() {
                            reads++;
                            return BAN;
                        },
                    },
                },
            },
        };

        const handled = (
            get.handler as unknown as (
                request: FastifyRequest,
                reply: FastifyReply,
            ) => Promise<unknown>
        )(request as never, reply as never);

        return { handled, reads: () => reads, body: () => body };
    }

    test("refuses an anonymous caller before reading anything", async () => {
        const { handled, reads } = read({});

        await expect(handled).rejects.toBeInstanceOf(NotAuthorizedError);
        expect(reads()).toBe(0);
    });

    /* A refusal of its own told a signed-in player which ids exist. */
    test("answers somebody else's ban as no ban at all", async () => {
        const { handled } = read({
            user: { id: 77n, role: UserRole.User },
        });

        await expect(handled).rejects.toBeInstanceOf(EntityNotFoundError);
    });

    test("lets the banned player read their own, without staff ids", async () => {
        const { handled, body } = read({
            banned: { id: PLAYER, role: UserRole.User },
        });

        await handled;
        expect(body()).not.toHaveProperty("moderator");
        expect(body()).not.toHaveProperty("revokedBy");
        expect(body()).toHaveProperty("id", OLD_BAN);
    });
});

/* Regression: a rollback's `ban: true` skipped issuing a ban whenever
 * `player.banned` was set - including in the minute after that ban expired and
 * before the sweep cleared it, after which the sweep freed the player. */
describe("liveBan", () => {
    const at = (offset: number) => new Date(Date.now() + offset);

    function appWith(ban: { until: Date | null; revokedAt: Date | null }) {
        return {
            repository: {
                bans: {
                    findById: async (id: bigint) => ({ id, ...ban }),
                },
            },
        } as never;
    }

    test("is the ban while it is still running", async () => {
        const ban = await liveBan(
            appWith({ until: at(60_000), revokedAt: null }),
            makePlayer(OLD_BAN),
        );

        expect(ban?.id).toBe(OLD_BAN);
    });

    test("is nothing once the ban has expired, swept or not", async () => {
        expect(
            await liveBan(
                appWith({ until: at(-1_000), revokedAt: null }),
                makePlayer(OLD_BAN),
            ),
        ).toBeNull();
    });

    test("is nothing for a revoked ban, and a permanent one counts", async () => {
        expect(
            await liveBan(
                appWith({ until: null, revokedAt: at(-1_000) }),
                makePlayer(OLD_BAN),
            ),
        ).toBeNull();
        expect(
            await liveBan(
                appWith({ until: null, revokedAt: null }),
                makePlayer(OLD_BAN),
            ),
        ).not.toBeNull();
    });

    test("is nothing for a player with no ban pointer", async () => {
        expect(
            await liveBan(
                appWith({ until: null, revokedAt: null }),
                makePlayer(null),
            ),
        ).toBeNull();
    });
});
