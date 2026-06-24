import { BaseRepository } from "@core/database";
import type { Collection } from "mongodb";
import type { MongoUser } from "./entity";

export class UserRepository extends BaseRepository<MongoUser> {
    protected constructor(collection: Collection<MongoUser>) {
        super(collection, ["_id", "username"]);
    }

    static async init(collection: Collection<MongoUser>) {
        await collection.createIndexes([
            { key: { tag: 1 } },
            { key: { email: 1 }, unique: true },
            { key: { username: 1 }, unique: true }
        ]);

        return new UserRepository(collection);
    }

    async findByUsername(username: string) {
        return this.findByField("username", username);
    }

    async search(query: string) {
        return this.collection
            .find({ username: { $regex: `^${query}`, $options: "i" } })
            .project({ _id: 1, username: 1, role: 1 })
            .limit(10)
            .toArray();
    }
}
