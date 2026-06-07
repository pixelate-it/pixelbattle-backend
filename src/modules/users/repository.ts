import { BaseRepository } from "@core/database";
import type { Collection } from "mongodb";
import type { MongoUser } from "./entity";

export class UserRepository extends BaseRepository<MongoUser> {
    constructor(collection: Collection<MongoUser>) {
        super(collection, ["_id", "username"]);
    }

    async findByUsername(username: string) {
        return this.findByField("username", username);
    }
}
