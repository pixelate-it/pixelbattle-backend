import { describe, expect, it } from "bun:test";
import { Database as BunSqliteDatabase } from "bun:sqlite";
import {
    DummyDriver,
    Kysely,
    PostgresAdapter,
    PostgresIntrospector,
    PostgresQueryCompiler,
} from "kysely";
// Deep import, for the reason `base.repository.test.ts` gives.
import { BunSqliteDialect } from "kysely-bun-sqlite/dist/index.js";
import type { Database } from "@core/database/schema";
import { GameStatus } from "./entity";
import { GameRepository } from "./repository";

/**
 * Against a real Kysely over `bun:sqlite`, as `territories/repository.test.ts`
 * is. The table carries only the columns the sort reads, and times are plain
 * numbers, since `bun:sqlite` binds no `Date`.
 */
async function makeRepo() {
    const db = new Kysely<Database>({
        dialect: new BunSqliteDialect({
            database: new BunSqliteDatabase(":memory:"),
        }),
    });

    await db.schema
        .createTable("games")
        .addColumn("id", "bigint", (c) => c.primaryKey())
        .addColumn("status", "integer", (c) => c.notNull())
        .addColumn("startsAt", "integer", (c) => c.notNull())
        .addColumn("endedAt", "integer")
        .execute();

    const insert = (
        id: number,
        status: GameStatus,
        startsAt: number,
        endedAt: number | null,
    ) =>
        db
            .insertInto("games")
            .values({ id, status, startsAt, endedAt } as never)
            .execute();

    return { repo: GameRepository.init(db), insert };
}

describe("GameRepository.findLastEnded", () => {
    /*
     * sqlite sorts a null last under `desc` and Postgres first, so the sqlite
     * cases below pass either way on that point. This is what holds it: the
     * query as Postgres would receive it.
     */
    it("asks Postgres for nulls last", async () => {
        const queries: string[] = [];
        const db = new Kysely<Database>({
            dialect: {
                createAdapter: () => new PostgresAdapter(),
                createDriver: () => new DummyDriver(),
                createIntrospector: (db) => new PostgresIntrospector(db),
                createQueryCompiler: () => new PostgresQueryCompiler(),
            },
            log: (event) => {
                queries.push(event.query.sql);
            },
        });

        await GameRepository.init(db).findLastEnded();

        expect(queries[0]).toContain(
            `order by "endedAt" desc nulls last, "startsAt" desc`,
        );
    });

    it("puts a season with no endedAt behind every one that has one", async () => {
        const { repo, insert } = await makeRepo();

        await insert(1, GameStatus.Ended, 100, null);
        await insert(2, GameStatus.Ended, 50, 400);
        await insert(3, GameStatus.Ended, 200, 300);
        await insert(4, GameStatus.Running, 500, null);

        expect(Number((await repo.findLastEnded())?.id)).toBe(2);
    });

    it("falls back to startsAt among seasons with no endedAt", async () => {
        const { repo, insert } = await makeRepo();

        await insert(1, GameStatus.Ended, 100, null);
        await insert(2, GameStatus.Ended, 200, null);

        expect(Number((await repo.findLastEnded())?.id)).toBe(2);
    });

    it("answers null when nothing has ended", async () => {
        const { repo, insert } = await makeRepo();

        await insert(1, GameStatus.Scheduled, 100, null);

        expect(await repo.findLastEnded()).toBeNull();
    });
});
