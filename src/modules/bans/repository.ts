import { BaseRepository } from "@core/database";
import type { Collection } from "mongodb";
import type { MongoBan } from "./entity";
import { snowflake } from "@utils";

export class BanRepository extends BaseRepository<MongoBan> {
    constructor(collection: Collection<MongoBan>) {
        super(collection, ["_id", "player"]);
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
}
