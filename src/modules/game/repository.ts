import { BaseRepository } from "@core/database";
import type { Collection } from "mongodb";
import type { MongoGame } from "./entity";

export class GameRepository extends BaseRepository<MongoGame> {
    protected constructor(collection: Collection<MongoGame>) {
        super(collection, ["_id", "name"]);
    }

    static async init(collection: Collection<MongoGame>) {
        return new GameRepository(collection);
    }
}
