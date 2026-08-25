import { BaseRepository } from "@core/database";
import type { Database } from "@core/database/schema";
import type { Kysely } from "kysely";
import type { MongoBan } from "./entity";
import { snowflake } from "@utils";

export class BanRepository extends BaseRepository<Database, "bans", "id"> {
    protected constructor(db: Kysely<Database>) {
        // Only "id" is cached: "player" is not unique (a player can have
        // many bans over time), so it can't safely back a single-entry
        // secondary-key cache lookup.
        super(db, "bans", ["id"]);
    }

    static init(db: Kysely<Database>) {
        return new BanRepository(db);
    }

    create({
        player,
        moderator,
        reason,
        until,
    }: Omit<MongoBan, "id" | "revokedAt" | "revokedBy">) {
        return this.insertOne({
            id: snowflake.generate(),
            player,
            moderator,
            reason,
            until,
            revokedAt: null,
            revokedBy: null,
        });
    }

    // Always hits the DB: the "active ban for this player" query depends on
    // revokedAt/until, not just the player field, so it can't be served from
    // the generic single-field cache.
    async findActiveByPlayer(player: bigint) {
        return this.findOne((eb) =>
            eb.and([
                eb("player", "=", player),
                eb("revokedAt", "is", null),
                eb.or([eb("until", "is", null), eb("until", ">", new Date())]),
            ]),
        );
    }

    async expired() {
        return this.findMany((eb) =>
            eb.and([
                eb("until", "is not", null),
                eb("until", "<=", new Date()),
                eb("revokedAt", "is", null),
            ]),
        );
    }
}
