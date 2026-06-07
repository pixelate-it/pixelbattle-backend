import { BaseRepository } from "@core/database";
import type { Collection } from "mongodb";
import type { MongoBan } from "./entity";

export class BanRepository extends BaseRepository<MongoBan> {
    constructor(collection: Collection<MongoBan>) {
        super(collection, ["_id", "player"]);
    }
}
