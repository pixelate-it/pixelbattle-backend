import { BaseRepository } from "@core/database";
import type { Model } from "mongoose";
import type { MongoSession } from "@models";

export class SessionRepository extends BaseRepository<MongoSession, "_id"> {
    constructor(model: Model<MongoSession>) {
        super(model, ["_id", "token"]);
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

        const sessionCount = await this.model.countDocuments({ userId });

        if (sessionCount >= limit) {
            const oldest = await this.model
                .findOne({ userId })
                .sort({ lastUsed: 1 })
                .lean();

            if (oldest) {
                await this.deleteOne({ _id: oldest._id });
            }
        }

        return this.insertOne({
            _id,
            token,
            userId,
            ip,
            ua,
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
