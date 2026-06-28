import { BaseRepository } from "@core/database";
import type { Collection } from "mongodb";
import type { MongoBan } from "./entity";
import { snowflake } from "@utils";

export class BanRepository extends BaseRepository<MongoBan> {
    protected constructor(collection: Collection<MongoBan>) {
        super(collection, ["_id", "player"]);
    }

    static async init(collection: Collection<MongoBan>) {
        await collection.createIndexes([
            { key: { player: 1 } },
            { key: { until: 1 } },
            { key: { createdAt: -1 } }
        ]);

        return new BanRepository(collection);
    }

    create({ player, moderator, reason, until }: Omit<MongoBan, "_id">) {
        return this.insertOne({
            _id: snowflake.generate(),
            player,
            moderator,
            reason,
            until
        });
    }

    async expired() {
        return this.collection
            .find({
                until: { $lte: new Date(), $ne: null },
                revokedAt: { $exists: false }
            })
            .toArray();
    }
}
