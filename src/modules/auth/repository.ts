import { BaseRepository } from "@core/database";
import type { Database } from "@core/database/schema";
import type { Kysely } from "kysely";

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
            token,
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
        for (const session of overflow) await this.deleteOne({ id: session.id });

        return inserted;
    }

    async updateActivity(id: bigint) {
        return this.updateOne({ id }, { lastUsed: new Date() });
    }

    async findByToken(token: string) {
        return this.findOne({ token });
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
