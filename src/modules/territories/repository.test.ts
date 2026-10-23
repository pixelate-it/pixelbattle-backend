import { describe, expect, it } from "bun:test";
import { Database as BunSqliteDatabase } from "bun:sqlite";
import { Kysely } from "kysely";
// Deep import, for the reason `base.repository.test.ts` gives.
import { BunSqliteDialect } from "kysely-bun-sqlite/dist/index.js";
import type { Database } from "@core/database/schema";
import { TerritoryRepository } from "./repository";

/**
 * Against a real Kysely over `bun:sqlite`, as `base.repository.test.ts` is:
 * what matters here is the SQL - that a rewrite removes what it no longer
 * writes, and that the campaign sums across seasons - and a stand-in would
 * only test itself. The tables are built by hand without their foreign keys,
 * which sqlite would need the referenced tables for.
 *
 * sqlite hands integers back as numbers rather than bigints, so ids and
 * coordinates are compared through `Number`.
 */
async function makeRepo() {
    const db = new Kysely<Database>({
        dialect: new BunSqliteDialect({
            database: new BunSqliteDatabase(":memory:"),
        }),
    });

    await db.schema
        .createTable("territory_seasons")
        .addColumn("id", "bigint", (c) => c.primaryKey())
        .addColumn("game", "bigint", (c) => c.notNull())
        .addColumn("tag", "bigint", (c) => c.notNull())
        .addColumn("score", "double precision", (c) => c.notNull())
        .addColumn("peakSectors", "integer", (c) => c.notNull())
        .addColumn("finalSectors", "integer", (c) => c.notNull())
        .execute();

    await db.schema
        .createTable("territory_sectors")
        .addColumn("id", "bigint", (c) => c.primaryKey())
        .addColumn("game", "bigint", (c) => c.notNull())
        .addColumn("x", "integer", (c) => c.notNull())
        .addColumn("y", "integer", (c) => c.notNull())
        .addColumn("tag", "bigint", (c) => c.notNull())
        .execute();

    return TerritoryRepository.init(db);
}

const season = (tag: bigint, score: number, peakSectors = 1) => ({
    tag,
    score,
    peakSectors,
    finalSectors: 1,
});

describe("TerritoryRepository", () => {
    it("replaces a season whole, dropping what a re-run no longer writes", async () => {
        const repo = await makeRepo();

        await repo.writeSeason(
            1n,
            [season(5n, 10), season(6n, 3)],
            [
                { x: 0, y: 0, tag: 5n },
                { x: 1, y: 0, tag: 6n },
            ],
        );
        await repo.writeSeason(1n, [season(5n, 12)], [{ x: 0, y: 0, tag: 5n }]);

        const { seasons, sectors } = await repo.forGame(1n);

        expect(seasons.map((row) => [Number(row.tag), row.score])).toEqual([
            [5, 12],
        ]);
        expect(sectors.map((row) => [row.x, row.y, Number(row.tag)])).toEqual([
            [0, 0, 5],
        ]);
    });

    it("leaves other seasons alone", async () => {
        const repo = await makeRepo();

        await repo.writeSeason(1n, [season(5n, 10)], []);
        await repo.writeSeason(2n, [season(5n, 4)], []);
        await repo.writeSeason(2n, [], []);

        expect((await repo.forGame(1n)).seasons).toHaveLength(1);
    });

    it("sums the campaign across seasons, best first", async () => {
        const repo = await makeRepo();

        await repo.writeSeason(1n, [season(5n, 10, 3), season(6n, 8, 9)], []);
        await repo.writeSeason(2n, [season(6n, 5, 2)], []);

        const campaign = await repo.campaign();

        expect(
            campaign.map((row) => ({ ...row, tag: Number(row.tag) })),
        ).toEqual([
            { tag: 6, score: 13, seasons: 2, peakSectors: 9 },
            { tag: 5, score: 10, seasons: 1, peakSectors: 3 },
        ]);
        expect(await repo.campaignSize()).toBe(2);
    });

    it("orders a season's standings and map", async () => {
        const repo = await makeRepo();

        await repo.writeSeason(
            1n,
            [season(5n, 1), season(6n, 7)],
            [
                { x: 1, y: 1, tag: 6n },
                { x: 0, y: 1, tag: 6n },
                { x: 3, y: 0, tag: 5n },
            ],
        );

        const { seasons, sectors } = await repo.forGame(1n);

        expect(seasons.map((row) => Number(row.tag))).toEqual([6, 5]);
        expect(sectors.map((row) => [row.x, row.y])).toEqual([
            [3, 0],
            [0, 1],
            [1, 1],
        ]);
    });
});
