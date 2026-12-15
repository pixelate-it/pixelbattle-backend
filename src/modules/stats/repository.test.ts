import { describe, expect, it } from "bun:test";
import { Database as BunSqliteDatabase } from "bun:sqlite";
import { Kysely } from "kysely";
// Deep import, for the reason `base.repository.test.ts` gives.
import { BunSqliteDialect } from "kysely-bun-sqlite/dist/index.js";
import type { Database } from "@core/database/schema";
import { SeasonStatsRepository } from "./repository";

/**
 * Against a real Kysely over `bun:sqlite`, as `territories/repository.test.ts`
 * is: what matters is the SQL - that a re-run removes the rows it no longer
 * writes, and that a failure partway leaves the season as it was. Times are
 * plain numbers, since `bun:sqlite` binds no `Date`, and integers come back
 * as numbers rather than bigints, so they are compared through `Number`.
 */
async function makeRepo() {
    const db = new Kysely<Database>({
        dialect: new BunSqliteDialect({
            database: new BunSqliteDatabase(":memory:"),
        }),
    });

    await db.schema
        .createTable("user_season_stats")
        .addColumn("id", "bigint", (c) => c.primaryKey())
        .addColumn("game", "bigint", (c) => c.notNull())
        .addColumn("user", "bigint", (c) => c.notNull())
        .addColumn("placed", "integer", (c) => c.notNull())
        .addColumn("survived", "integer", (c) => c.notNull())
        .addColumn("firstAt", "integer", (c) => c.notNull())
        .addColumn("lastAt", "integer", (c) => c.notNull())
        .addColumn("tag", "bigint")
        .addColumn("rank", "integer", (c) => c.notNull())
        .addColumn("achievements", "text", (c) => c.notNull())
        .addColumn("behavior", "text")
        .execute();

    await db.schema
        .createIndex("user_season_stats_user_game_uidx")
        .on("user_season_stats")
        .columns(["user", "game"])
        .unique()
        .execute();

    const rows = async (game: bigint) =>
        (
            await db
                .selectFrom("user_season_stats")
                .select(["id", "user", "placed"])
                .where("game", "=", game)
                .orderBy("user")
                .execute()
        ).map((row) => ({
            id: Number(row.id),
            user: Number(row.user),
            placed: row.placed,
        }));

    return { repo: SeasonStatsRepository.init(db), rows, db };
}

const row = (
    user: bigint | null,
    placed: number,
    behavior: Record<string, number> | null = null,
) =>
    ({
        user,
        placed,
        survived: 0,
        firstAt: 1,
        lastAt: 2,
        tag: null,
        rank: 1,
        achievements: "0",
        behavior,
    }) as never;

describe("SeasonStatsRepository.writeSeason", () => {
    it("preserves extension data when re-running without the extension", async () => {
        const { repo, db } = await makeRepo();
        await repo.writeSeason(1n, [row(10n, 5, { sample: 1 })]);
        await repo.writeSeason(1n, [row(10n, 6)]);
        const stored = () =>
            db
                .selectFrom("user_season_stats")
                .select("behavior")
                .executeTakeFirstOrThrow();
        expect((await stored()).behavior as unknown).toEqual(
            JSON.stringify({ sample: 1 }),
        );
        await repo.writeSeason(1n, [row(10n, 7, { sample: 2 })]);
        expect((await stored()).behavior as unknown).toEqual(
            JSON.stringify({ sample: 2 }),
        );
    });

    it("drops a player a re-run no longer writes, and keeps the others' ids", async () => {
        const { repo, rows } = await makeRepo();

        await repo.writeSeason(1n, [row(10n, 5), row(11n, 7)]);
        await repo.writeSeason(2n, [row(10n, 1)]);
        const [first] = await rows(1n);

        await repo.writeSeason(1n, [row(10n, 6)]);

        expect(await rows(1n)).toEqual([
            { id: first!.id, user: 10, placed: 6 },
        ]);
        // Another season's row for the same player is not its business.
        expect((await rows(2n)).map((r) => r.user)).toEqual([10]);
    });

    it("leaves the season as it was when a later batch fails", async () => {
        const { repo, rows } = await makeRepo();

        await repo.writeSeason(1n, [row(1n, 1)]);
        const before = await rows(1n);

        /* 500 rows to a batch: the first commits nothing on its own any more,
         * and the second fails on its null user. */
        const run = [
            ...Array.from({ length: 500 }, (_, i) => row(BigInt(100 + i), 9)),
            row(null, 9),
        ];

        await expect(repo.writeSeason(1n, run)).rejects.toThrow();
        expect(await rows(1n)).toEqual(before);
    });
});
