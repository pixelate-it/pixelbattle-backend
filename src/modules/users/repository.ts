import { BaseRepository } from "@core/database";
import type { Collection } from "mongodb";
import { UserRole, type MongoUser } from "./entity";

export class UserRepository extends BaseRepository<MongoUser> {
    protected constructor(collection: Collection<MongoUser>) {
        super(collection, ["_id", "username"]);
    }

    static async init(collection: Collection<MongoUser>) {
        await collection.createIndexes([
            { key: { tag: 1 } },
            { key: { username: 1 }, unique: true },
        ]);

        return new UserRepository(collection);
    }

    async findByUsername(username: string) {
        return this.findByField("username", username);
    }

    async search(query: string) {
        const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

        return this.collection
            .find({ username: { $regex: `^${escaped}`, $options: "i" } })
            .project({ _id: 1, username: 1, role: 1 })
            .limit(10)
            .toArray();
    }

    async upsert(
        providerName: string,
        _id: bigint,
        data: { id: string; username: string },
    ) {
        return this.updateOne(
            { _id },
            {
                $set: {
                    [`connections.${providerName}`]: { visible: true, ...data },
                },
                $setOnInsert: {
                    username: data.username,
                    tag: null,
                    badges: 0,
                    avatar: null,
                    banned: null,
                    role: UserRole.User,
                },
            },
            { upsert: true },
        );
    }
}
