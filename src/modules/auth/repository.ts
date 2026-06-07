import { BaseRepository } from "@core/database";
import type { Collection } from "mongodb";
import type { MongoSession } from "./entity";

export class SessionRepository extends BaseRepository<MongoSession, "_id"> {
    constructor(collection: Collection<MongoSession>) {
        super(collection, ["_id", "token"]);
    }

    async createWithLimit(
        data: {
            _id: bigint;
            token: string;
            userId: bigint;
            ip?: string;
            ua?: string;
        },
        limit = 5
    ) {
        const { _id, token, userId, ip, ua } = data;

        const sessionCount = await this.collection.countDocuments({ userId });

        if (sessionCount >= limit) {
            const oldest = await this.collection.findOne(
                { userId },
                { sort: { lastUsed: 1 } }
            );

            if (oldest) {
                await this.deleteOne({ _id: oldest._id });
            }
        }

        return this.insertOne({
            _id,
            token,
            userId,
            ip: ip ?? null,
            ua: ua ?? null,
            lastUsed: new Date(),
            createdAt: new Date()
        });
    }

    async updateActivity(_id: bigint) {
        return this.updateOne({ _id }, { $set: { lastUsed: new Date() } });
    }

    async findByToken(token: string) {
        return this.findOne({ token });
    }
}
