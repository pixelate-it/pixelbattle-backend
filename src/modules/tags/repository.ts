import { BaseRepository } from "@core/database";
import type { Collection } from "mongodb";
import type { MongoTag } from "./entity";

export class TagRepository extends BaseRepository<MongoTag> {
    protected constructor(collection: Collection<MongoTag>) {
        super(collection, ["_id", "name"]);
    }

    static async init(collection: Collection<MongoTag>) {
        await collection.createIndex({ name: 1 }, { unique: true });

        return new TagRepository(collection);
    }

    async findByName(name: string) {
        return this.findByField("name", name);
    }
}
