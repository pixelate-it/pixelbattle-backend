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
            _id: bigint;
            token: string;
            userId: bigint;
            ip?: string;
            ua?: string;
        },
        limit = 5,
    ) {
        const { _id: id, token, userId, ip, ua } = data;

        const sessionCount = await this.countDocuments({ userId });

        if (sessionCount >= limit) {
            const [oldest] = await this.findMany(
                { userId },
                { orderBy: ["lastUsed", "asc"], limit: 1 },
            );

            if (oldest) {
                await this.deleteOne({ id: oldest.id });
            }
        }

        return this.insertOne({
            id,
            token,
            userId,
            ip: ip ?? null,
            ua: ua ?? null,
            lastUsed: new Date(),
        });
    }

    async updateActivity(id: bigint) {
        return this.updateOne({ id }, { lastUsed: new Date() });
    }

    async findByToken(token: string) {
        return this.findOne({ token });
    }

    /** Everything not presented in `maxAgeMs` - `SessionCleanupService`. */
    async deleteStale(maxAgeMs: number): Promise<number> {
        return this.deleteMany((eb) =>
            eb("lastUsed", "<", new Date(Date.now() - maxAgeMs)),
        );
    }
}
