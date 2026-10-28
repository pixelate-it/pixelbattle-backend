import { BaseRepository } from "@core/database";
import type { Database } from "@core/database/schema";
import type { Kysely } from "kysely";
import { chunk } from "es-toolkit";
import { snowflake } from "@utils";
import type { MongoTerritorySeason, MongoTerritorySector } from "./entity";

/* Rows per insert - a season's map is at most a few thousand sectors, and
 * this keeps one statement well under Postgres' bind-parameter limit. */
const BATCH = 1000;

export type TerritorySeasonRow = Omit<MongoTerritorySeason, "id" | "game">;
export type TerritorySectorRow = Omit<MongoTerritorySector, "id" | "game">;

/** A tag's total over every season it has a row in. */
export interface CampaignRow {
    tag: bigint;
    score: number;
    seasons: number;
    peakSectors: number;
}

/**
 * A finished season's territories: one row per tag and its final map.
 *
 * Reads go straight to `this.db`, not through the cache: every read here is
 * a whole season's rows or an aggregate over many seasons, which is nothing a
 * per-row cache can serve, and the routes in front of it cache the response.
 * Rows are never fetched by id.
 */
export class TerritoryRepository extends BaseRepository<
    Database,
    "territory_seasons",
    "id"
> {
    protected constructor(db: Kysely<Database>) {
        super(db, "territory_seasons", ["id"]);
    }

    static init(db: Kysely<Database>) {
        return new TerritoryRepository(db);
    }

    /**
     * Replaces a season's rows and map, all or nothing.
     *
     * A delete and an insert in one transaction rather than an upsert: a
     * re-run must also *remove* what the previous run wrote and this one did
     * not - a sector nobody held at the end after all, a tag a rollback took
     * every pixel from. An upsert only ever adds.
     */
    async writeSeason(
        game: bigint,
        seasons: TerritorySeasonRow[],
        sectors: TerritorySectorRow[],
    ) {
        await this.db.transaction().execute(async (trx) => {
            await trx
                .deleteFrom("territory_sectors")
                .where("game", "=", game)
                .execute();
            await trx
                .deleteFrom("territory_seasons")
                .where("game", "=", game)
                .execute();

            for (const batch of chunk(seasons, BATCH)) {
                await trx
                    .insertInto("territory_seasons")
                    .values(
                        batch.map((row) => ({
                            id: snowflake.generate(),
                            game,
                            ...row,
                        })),
                    )
                    .execute();
            }

            for (const batch of chunk(sectors, BATCH)) {
                await trx
                    .insertInto("territory_sectors")
                    .values(
                        batch.map((row) => ({
                            id: snowflake.generate(),
                            game,
                            ...row,
                        })),
                    )
                    .execute();
            }
        });
    }

    /** One season's standings, best first, and its final map. */
    async forGame(game: bigint) {
        const [seasons, sectors] = await Promise.all([
            this.db
                .selectFrom("territory_seasons")
                .selectAll()
                .where("game", "=", game)
                .orderBy("score", "desc")
                .orderBy("tag", "asc")
                .execute(),
            this.db
                .selectFrom("territory_sectors")
                .selectAll()
                .where("game", "=", game)
                .orderBy("y", "asc")
                .orderBy("x", "asc")
                .execute(),
        ]);

        return { seasons, sectors };
    }

    /**
     * Every tag's total over all its seasons, best first.
     *
     * Summed when read, never kept: the season rows are rewritten whole by
     * every aggregation run, so a stored total would be one more thing that
     * could disagree with them. `SUM`/`COUNT` come back from `pg` as strings.
     */
    async campaign(limit = 25, skip = 0): Promise<CampaignRow[]> {
        const rows = await this.db
            .selectFrom("territory_seasons")
            .select((eb) => [
                "tag",
                eb.fn.sum<string>("score").as("score"),
                eb.fn.countAll<string>().as("seasons"),
                eb.fn.max("peakSectors").as("peakSectors"),
            ])
            .groupBy("tag")
            .orderBy("score", "desc")
            .orderBy("tag", "asc")
            .limit(limit)
            .offset(skip)
            .execute();

        return rows.map((row) => ({
            tag: row.tag,
            score: Number(row.score),
            seasons: Number(row.seasons),
            peakSectors: Number(row.peakSectors),
        }));
    }

    /** How many tags the campaign ranks. */
    async campaignSize(): Promise<number> {
        const row = await this.db
            .selectFrom("territory_seasons")
            .select((eb) => eb.fn.count<string>("tag").distinct().as("count"))
            .executeTakeFirst();

        return Number(row?.count ?? 0);
    }
}
