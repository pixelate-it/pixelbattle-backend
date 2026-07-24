import { BaseRepository } from "@core/database";
import type { Collection } from "mongodb";
import type { MongoBan } from "./entity";
import { snowflake } from "@utils";

export class BanRepository extends BaseRepository<MongoBan> {
    protected constructor(collection: Collection<MongoBan>) {
        // Only "_id" is cached: "player" is not unique (a player can have
        // many ban documents over time), so it can't safely back a
        // single-entry secondary-key cache lookup.
        super(collection, ["_id"]);
    }

    static async init(collection: Collection<MongoBan>) {
        await collection.createIndexes([
            { key: { player: 1 } },
            { key: { until: 1 } },
            { key: { createdAt: -1 } },
        ]);

        return new BanRepository(collection);
    }

    create({ player, moderator, reason, until }: Omit<MongoBan, "_id">) {
        return this.insertOne({
            _id: snowflake.generate(),
            player,
            moderator,
            reason,
            until,
        });
    }

    // Always hits the DB: the "active ban for this player" query depends on
    // revokedAt/until, not just the player field, so it can't be served from
    // the generic single-field cache.
    async findActiveByPlayer(player: bigint) {
        return this.collection.findOne({
            player,
            revokedAt: { $exists: false },
            $or: [{ until: null }, { until: { $gt: new Date() } }],
        });
    }

    async expired() {
        return this.collection
            .find({
                until: { $lte: new Date(), $ne: null },
                revokedAt: { $exists: false },
            })
            .toArray();
    }
}
