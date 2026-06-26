import { BaseRepository } from "@core/database";
import type { Collection } from "mongodb";
import type { MongoPixel } from "./entity";

export class CanvasRepository extends BaseRepository<MongoPixel> {
    protected constructor(collection: Collection<MongoPixel>) {
        super(collection, ["_id"]);
    }

    static async init(collection: Collection<MongoPixel>) {
        return new CanvasRepository(collection);
    }

    async fetch() {
        return this.collection.find({}).sort({ _id: 1 }).toArray();
    }

    async bulkUpdate(updates: MongoPixel[]) {
        await this.collection.bulkWrite(
            updates.map((update) => {
                const { _id, ...$set } = update;

                return {
                    updateOne: {
                        filter: { _id },
                        update: { $set }
                    }
                };
            })
        );
    }
}
