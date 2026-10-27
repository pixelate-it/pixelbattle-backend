import { createHash } from "crypto";
import { BaseRepository } from "@core/database";
import type { Database } from "@core/database/schema";
import type { Kysely } from "kysely";

/**
 * One-way digest of a session's bearer token, computed identically on every
 * write and read path so the `sessions.token` column never holds the value a
 * client actually presents.
 *
 * The token itself is already CSPRNG-generated (32 bytes, see
 * `@utils/generator`), so this is not a KDF and doesn't need to be one - the
 * point is not to resist brute force (256 bits of entropy already does that)
 * but to keep a database read from handing out a directly usable 30-day
 * bearer credential. SHA-256 is deterministic, which `findByToken`'s
 * equality lookup needs, and fast, which a per-request hash needs.
 */
function hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

export class SessionRepository extends BaseRepository<
    Database,
    "sessions",
    "id" | "token"
> {
    protected constructor(db: Kysely<Database>) {
        super(db, "sessions", ["id", "token"]);
    }

    static init(db: Kysely<Database>) {
        return new SessionRepository(db);
    }

    async createWithLimit(
        data: {
            id: bigint;
            token: string;
            userId: bigint;
            ip?: string;
            ua?: string;
        },
        limit = 5,
    ) {
        const { id, token, userId, ip, ua } = data;

        const inserted = await this.insertOne({
            id,
            token: hashToken(token),
            userId,
            ip: ip ?? null,
            ua: ua ?? null,
            lastUsed: new Date(),
        });

        /* Pruned after the insert rather than counted-and-evicted before it:
         * a count read before this row exists can't see a concurrent login
         * for the same account that is doing the same thing at the same
         * moment, so two logins racing the old check-then-act could both
         * read "under the limit" and both insert, leaving the account with
         * more live sessions than `limit`. Reading the overflow fresh, right
         * now, is self-correcting instead - it prunes whatever is actually
         * there, including any overshoot a previous race left behind, rather
         * than trusting a count taken before this session (or a concurrent
         * one) existed. */
        const overflow = await this.findMany(
            { userId },
            { orderBy: ["lastUsed", "desc"], offset: limit },
        );
        for (const session of overflow)
            await this.deleteOne({ id: session.id });

        return inserted;
    }

    async updateActivity(id: bigint) {
        return this.updateOne({ id }, { lastUsed: new Date() });
    }

    async findByToken(token: string) {
        return this.findOne({ token: hashToken(token) });
    }

    /**
     * Looks a session up by its raw bearer token and deletes it in one call,
     * so a caller never has to hash the value itself (and can't accidentally
     * delete by the raw, unhashed value the way a bare
     * `deleteOne({ token })` would).
     */
    async deleteByToken(token: string) {
        return this.deleteOne({ token: hashToken(token) });
    }

    /**
     * Deletes session `id` only while `userId` is not banned, in one
     * statement - `endSessions`, ending the sessions with a ban.
     *
     * The user row is read `FOR SHARE`, which is what closes the race rather
     * than narrowing it: a ban's pointer write already in flight makes this
     * wait for it and then re-check the row it wrote, and one arriving after
     * waits for this delete. A read and a delete as two round trips left a
     * ban landing between them, and the session went under the new ban.
     */
    async deleteUnlessBanned(id: bigint, userId: bigint) {
        return this.deleteOne((eb) =>
            eb.and([
                eb("id", "=", id),
                eb.exists(
                    eb
                        .selectFrom("users")
                        .select("users.id")
                        .where("users.id", "=", userId)
                        .where("users.banned", "is", null)
                        .forShare(),
                ),
            ]),
        );
    }

    /**
     * Everything not presented in `maxAgeMs` - `SessionCleanupService`.
     *
     * "nothing-cached" rather than a read-then-invalidate: a session stale
     * enough to sweep (`MAX_AGE_MS`, 30 days) is, by definition, one nothing
     * has read recently enough for this repository's `cacheTTL` (60s) to
     * still be holding it.
     */
    async deleteStale(maxAgeMs: number): Promise<number> {
        return this.deleteMany(
            (eb) => eb("lastUsed", "<", new Date(Date.now() - maxAgeMs)),
            "nothing-cached",
        );
    }
}
