import { BaseRepository } from "@core/database";
import type { Collection } from "mongodb";
import type { MongoTag } from "./entity";

export class TagRepository extends BaseRepository<MongoTag> {
    constructor(collection: Collection<MongoTag>) {
        super(collection, ["_id", "name"]);
    }

    async findByName(name: string) {
        return this.findByField("name", name);
    }
}
