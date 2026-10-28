import { beforeAll, describe, expect, spyOn, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { UserRole, type MongoUser } from "@modules/users";
import { snowflake, webhook } from "@utils";
import type { MongoBan } from "./entity";
import { AlreadyBannedError } from "./errors";
import { issueBan, liftBan, revokeUnenforced } from "./issue";

/* `issueBan` posts to the moderation webhook, whose URL comes from `.env`. */
beforeAll(() => {
    spyOn(webhook.moderation, "ban").mockResolvedValue(undefined as never);
});

const PLAYER = 1_001_000_000_000_000_001n;
const MODERATOR = 9n;

const user = (id: bigint, banned: bigint | null = null): MongoUser => ({
    id,
    username: `u${id}`,
    tag: null,
    role: UserRole.User,
    badges: "0",
    avatar: null,
    banned,
});

/**
 * Users, bans and sessions in memory. `updateOne` honours an equality filter
 * in full; the one expression filter in play - `issueBan`'s "only onto a
 * live ban" - is modelled by what it means rather than parsed.
 */
function makeApp() {
    const users = new Map([[PLAYER, user(PLAYER)]]);
    const bans = new Map<bigint, MongoBan>();
    const sessions = new Set([1n, 2n]);
    const fail = { pointer: false, sessions: false, freshIds: false };
    let nextBan = 100n;

    const matches = (row: object, filter: Record<string, unknown>) =>
        Object.entries(filter).every(
            ([key, value]) => (row as Record<string, unknown>)[key] === value,
        );

    const app = {
        log: { info() {}, warn() {}, error() {} },
        repository: {
            sessions: {
                findMany: async () => [...sessions].map((id) => ({ id })),
                // The ban check is part of the delete, as in the SQL.
                deleteUnlessBanned: async (id: bigint, player: bigint) => {
                    if (fail.sessions) throw new Error("statement timeout");
                    if (!users.get(player)?.banned) sessions.delete(id);
                },
            },
            users: {
                findById: async (id: bigint) => {
                    const row = users.get(id);
                    return row ? { ...row } : null;
                },
                updateOne: async (
                    filter: Record<string, unknown> | ((eb: never) => never),
                    change: Partial<MongoUser>,
                ) => {
                    const row = users.get(PLAYER)!;

                    if (typeof filter === "function") {
                        if (fail.pointer) throw new Error("connection lost");
                        const ban = bans.get(change.banned as bigint);
                        if (!ban || ban.revokedAt) return null;
                    } else if (!matches(row, filter)) return null;

                    const next = { ...row, ...change };
                    users.set(PLAYER, next);
                    return next;
                },
            },
            bans: {
                create: async (ban: Omit<MongoBan, "id">) => {
                    const live = [...bans.values()].some(
                        (row) => row.player === ban.player && !row.revokedAt,
                    );
                    if (live)
                        throw Object.assign(new Error("duplicate"), {
                            code: "23505",
                            constraint: "bans_player_live_uidx",
                        });

                    const row = {
                        ...ban,
                        id: fail.freshIds ? snowflake.generate() : nextBan++,
                        revokedBy: null,
                        revokedAt: null,
                    } as MongoBan;
                    bans.set(row.id, row);
                    return row;
                },
                findOne: async (filter: Record<string, unknown>) =>
                    [...bans.values()].find((row) => matches(row, filter)) ??
                    null,
                findActiveByPlayer: async (player: bigint) =>
                    [...bans.values()].find(
                        (row) => row.player === player && !row.revokedAt,
                    ) ?? null,
                updateOne: async (
                    filter: Record<string, unknown>,
                    change: Partial<MongoBan>,
                ) => {
                    const row = bans.get(filter.id as bigint);
                    if (!row || !matches(row, filter)) return null;

                    const next = { ...row, ...change };
                    bans.set(row.id, next);
                    return next;
                },
            },
        },
    } as unknown as FastifyInstance;

    const ban = (until: Date | null = null) =>
        issueBan(app, {
            player: users.get(PLAYER)!,
            moderator: user(MODERATOR),
            reason: null,
            until,
        });

    return { app, users, bans, sessions, fail, ban };
}

describe("issueBan", () => {
    /* Two writes and no transaction: a failed pointer write used to leave the
     * row live and nothing pointing at it - the player not banned, and every
     * retry refused as "already banned". */
    test("takes its row back when the pointer cannot be written", async () => {
        const { users, bans, fail, ban } = makeApp();

        fail.pointer = true;
        await expect(ban()).rejects.toThrow("connection lost");

        expect(users.get(PLAYER)!.banned).toBeNull();
        expect([...bans.values()].every((row) => row.revokedAt)).toBe(true);

        fail.pointer = false;
        const issued = await ban();
        expect(users.get(PLAYER)!.banned).toBe(issued.id);
    });

    test("replaces a live row nothing points at", async () => {
        const { users, bans, ban } = makeApp();

        const orphan = await ban();
        users.set(PLAYER, { ...users.get(PLAYER)!, banned: null });

        const issued = await ban();

        expect(users.get(PLAYER)!.banned).toBe(issued.id);
        expect(bans.get(orphan.id)!.revokedAt).not.toBeNull();
    });

    /* Between its insert and its pointer write another moderator's ban looks
     * exactly like an orphan. Revoking it made their pointer write fail. */
    test("leaves a young row with no pointer yet to its own moderator", async () => {
        const { users, bans, fail, ban } = makeApp();
        fail.freshIds = true;

        const inFlight = await ban();
        users.set(PLAYER, { ...users.get(PLAYER)!, banned: null });

        await expect(ban()).rejects.toBeInstanceOf(AlreadyBannedError);
        expect(bans.get(inFlight.id)!.revokedAt).toBeNull();
    });

    test("still refuses a ban the player is actually under", async () => {
        const { ban } = makeApp();

        await ban();

        await expect(ban()).rejects.toBeInstanceOf(AlreadyBannedError);
    });
});

describe("revokeUnenforced", () => {
    test("revokes a live row nothing points at", async () => {
        const { app, users, bans, ban } = makeApp();

        const orphan = await ban();
        users.set(PLAYER, { ...users.get(PLAYER)!, banned: null });

        await revokeUnenforced(app, users.get(PLAYER)!, MODERATOR);

        expect(bans.get(orphan.id)!.revokedAt).not.toBeNull();
    });

    /* An unban landing between another moderator's insert and their pointer
     * write: revoking the row made that write fail, and the ban silently did
     * not happen. */
    test("leaves a young row with no pointer yet to its own moderator", async () => {
        const { app, users, bans, fail, ban } = makeApp();
        fail.freshIds = true;

        const inFlight = await ban();
        users.set(PLAYER, { ...users.get(PLAYER)!, banned: null });

        await revokeUnenforced(app, users.get(PLAYER)!, MODERATOR);

        expect(bans.get(inFlight.id)!.revokedAt).toBeNull();
    });
});

describe("liftBan", () => {
    /* The sessions used to end after the revoke, with nothing to finish them
     * if that failed: the retry found no pointer and stopped, the sweep no
     * longer listed a revoked ban, and a refresh token held through the ban
     * kept working. */
    test("puts the pointer back when the sessions cannot be ended", async () => {
        const { app, users, bans, sessions, fail, ban } = makeApp();
        const issued = await ban();

        fail.sessions = true;
        await expect(
            liftBan(app, PLAYER, issued.id, MODERATOR),
        ).rejects.toThrow("statement timeout");

        expect(users.get(PLAYER)!.banned).toBe(issued.id);
        expect(bans.get(issued.id)!.revokedAt).toBeNull();

        fail.sessions = false;
        expect(await liftBan(app, PLAYER, issued.id, MODERATOR)).toBe(true);

        expect(users.get(PLAYER)!.banned).toBeNull();
        expect(bans.get(issued.id)!.revokedAt).not.toBeNull();
        expect(sessions.size).toBe(0);
    });

    /* A moderator re-banning the player while the lift signs them out: the
     * new ban keeps the sessions, as `issueBan` does, or the player is told
     * their session expired instead of that they are banned. */
    test("stops signing the player out once they are banned again", async () => {
        const { app, users, sessions, ban } = makeApp();
        const issued = await ban();

        const deleteUnlessBanned =
            app.repository.sessions.deleteUnlessBanned.bind(
                app.repository.sessions,
            );
        app.repository.sessions.deleteUnlessBanned = async (id, player) => {
            const deleted = await deleteUnlessBanned(id, player);
            users.set(PLAYER, { ...users.get(PLAYER)!, banned: 999n });
            return deleted;
        };

        expect(await liftBan(app, PLAYER, issued.id, MODERATOR)).toBe(true);

        expect(sessions.size).toBe(1);
    });

    test("changes nothing for a ban the pointer no longer names", async () => {
        const { app, users, sessions, ban } = makeApp();
        const issued = await ban();

        expect(await liftBan(app, PLAYER, issued.id + 1n, MODERATOR)).toBe(
            false,
        );

        expect(users.get(PLAYER)!.banned).toBe(issued.id);
        expect(sessions.size).toBe(2);
    });
});
