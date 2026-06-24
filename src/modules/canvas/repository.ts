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

    async clear(width: number, height: number, color: number) {
        await this.collection.deleteMany({});

        const pixels = Array.from({ length: width * height }, (_, _id) => ({
            _id,
            author: null,
            tag: null,
            color
        }));

        await this.collection.insertMany(pixels);

        return pixels;
    }
}
