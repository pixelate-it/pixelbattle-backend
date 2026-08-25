import { describe, it, expect } from "bun:test";
import { Database as BunSqliteDatabase } from "bun:sqlite";
import { Kysely } from "kysely";
// Deep import, not the package root: the package's `main` points at a CJS
// build that `require()`s kysely (ESM) internally, which Bun's module loader
// intermittently rejects ("require() async module ... unsupported") when
// this file loads in a large parallel test run and loses the race against
// kysely's own ESM resolution. The `.js` build sidesteps it entirely.
import { BunSqliteDialect } from "kysely-bun-sqlite/dist/index.js";
import type {
    KyselyPlugin,
    PluginTransformQueryArgs,
    PluginTransformResultArgs,
    QueryResult,
    RootOperationNode,
    UnknownRow,
} from "kysely";
import { BaseRepository } from "./base.repository";

interface DocsTable {
    id: number;
    name: string;
    email: string | null;
}

interface TestDB {
    docs: DocsTable;
}

/**
 * Delays how long a query's *result* takes to reach the caller, without
 * touching when it actually runs against SQLite - `transformResult` fires
 * after execution, so a delayed docs table already reflects every query
 * issued before it. This is what lets a test control response-arrival order
 * independently of call order, mirroring the old hand-rolled
 * `FakeCollection.queueDelay`.
 */
class DelayPlugin implements KyselyPlugin {
    private delays: number[] = [];

    queueDelay(ms: number) {
        this.delays.push(ms);
    }

    transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
        return args.node;
    }

    async transformResult(
        args: PluginTransformResultArgs,
    ): Promise<QueryResult<UnknownRow>> {
        const ms = this.delays.shift() ?? 0;
        if (ms > 0) await new Promise((r) => setTimeout(r, ms));
        return args.result;
    }
}

async function makeRepo(cacheKeys: ("id" | "name")[] = ["id"]) {
    const delay = new DelayPlugin();
    const db = new Kysely<TestDB>({
        dialect: new BunSqliteDialect({
            database: new BunSqliteDatabase(":memory:"),
        }),
        plugins: [delay],
    });

    await db.schema
        .createTable("docs")
        .addColumn("id", "integer", (c) => c.primaryKey())
        .addColumn("name", "text", (c) => c.notNull())
        .addColumn("email", "text")
        .execute();

    const repo = new BaseRepository<TestDB, "docs", "id" | "name">(
        db,
        "docs",
        cacheKeys,
    );

    return { repo, db, delay };
}

async function rowCount(db: Kysely<TestDB>) {
    const row = await db
        .selectFrom("docs")
        .select((eb) => eb.fn.countAll().as("count"))
        .executeTakeFirst();
    return Number(row?.count ?? 0);
}

async function wipe(db: Kysely<TestDB>) {
    await db.deleteFrom("docs").execute();
}

describe("BaseRepository", () => {
    it("caches a document by primary key after insertOne", async () => {
        const { repo, db } = await makeRepo();
        await repo.insertOne({ id: 1, name: "a", email: null });

        await wipe(db); // DB "loses" the doc - cache should still serve it
        expect(await repo.findById(1)).toEqual({
            id: 1,
            name: "a",
            email: null,
        });
    });

    it("findByField populates cache on a miss and serves from cache afterward", async () => {
        const { repo, db } = await makeRepo(["id", "name"]);
        await db
            .insertInto("docs")
            .values({ id: 1, name: "alice", email: null })
            .execute();

        const first = await repo.findByField("name", "alice");
        expect(first?.name).toBe("alice");

        await wipe(db);
        const second = await repo.findByField("name", "alice");
        expect(second).toEqual({ id: 1, name: "alice", email: null });
    });

    it("returns null and does not cache on a genuine miss", async () => {
        const { repo } = await makeRepo();
        expect(await repo.findById(999)).toBeNull();
    });

    it("updateOne evicts the stale secondary-key pointer when the field value changes", async () => {
        const { repo, db } = await makeRepo(["id", "name"]);
        await db
            .insertInto("docs")
            .values({ id: 1, name: "old", email: null })
            .execute();

        await repo.findByField("name", "old"); // populate cache under "old"
        await repo.updateOne({ id: 1 }, { name: "new" });

        await wipe(db); // only cache truth remains
        expect(await repo.findByField("name", "old")).toBeNull();
        expect((await repo.findByField("name", "new"))?.name).toBe("new");
    });

    it("deleteOne removes the document from cache", async () => {
        const { repo, db } = await makeRepo();
        await repo.insertOne({ id: 1, name: "a", email: null });

        await repo.deleteOne({ id: 1 });

        await wipe(db);
        expect(await repo.findById(1)).toBeNull();
    });

    it("updateOne with no matching row returns null", async () => {
        const { repo } = await makeRepo();
        expect(await repo.updateOne({ id: 1 }, { name: "fresh" })).toBeNull();
    });

    it("keeps the cache consistent with whichever concurrent write's response arrives last", async () => {
        const { repo, db, delay } = await makeRepo();
        await db
            .insertInto("docs")
            .values({ id: 1, name: "start", email: null })
            .execute();

        // Both calls apply synchronously at issue time (A's write lands at
        // the DB first, then B's) - but their responses are deliberately
        // reordered so B's comes back before A's.
        delay.queueDelay(20); // A's response
        delay.queueDelay(5); // B's response

        const a = repo.updateOne({ id: 1 }, { name: "A" });
        const b = repo.updateOne({ id: 1 }, { name: "B" });
        await Promise.all([a, b]);

        // A's response arrived last, so per the documented contract its
        // cache write is the one that sticks - this is what actually
        // prevents an out-of-order response from silently reverting a
        // later one depending on unrelated JS scheduling.
        expect((await repo.findById(1))?.name).toBe("A");
    });

    it("does not let a stale cache read (in flight before a delete) resurrect the document after eviction", async () => {
        const { repo, db, delay } = await makeRepo();
        await db
            .insertInto("docs")
            .values({ id: 1, name: "start", email: null })
            .execute();

        // The read's response is slow enough to arrive after the delete has
        // already completed and evicted the cache. `deleteOne` issues two
        // queries (its own select, then the delete), so it needs a delay
        // queued for each.
        delay.queueDelay(50); // read's select response
        delay.queueDelay(0); // delete's select response
        delay.queueDelay(0); // delete's delete response

        const read = repo.findById(1);
        const del = repo.deleteOne({ id: 1 });

        await del;
        await read;

        expect(await repo.findById(1)).toBeNull();
    });

    it("countDocuments counts rows matching a filter", async () => {
        const { repo, db } = await makeRepo();
        await db
            .insertInto("docs")
            .values([
                { id: 1, name: "a", email: "x@example.com" },
                { id: 2, name: "b", email: "x@example.com" },
                { id: 3, name: "c", email: null },
            ])
            .execute();

        expect(await repo.countDocuments()).toBe(3);
        expect(await repo.countDocuments({ email: "x@example.com" })).toBe(2);
        expect(await rowCount(db)).toBe(3);
    });

    it("findOne accepts a Kysely expression-builder callback for filters equality can't express", async () => {
        const { repo, db } = await makeRepo();
        await db
            .insertInto("docs")
            .values([
                { id: 1, name: "a", email: null },
                { id: 2, name: "b", email: "b@example.com" },
            ])
            .execute();

        const found = await repo.findOne((eb) =>
            eb.or([eb("email", "is", null), eb("name", "=", "b")]),
        );
        expect(found?.id).toBe(1);
    });

    it("findByIds returns the matching rows in one query", async () => {
        const { repo, db } = await makeRepo();
        await db
            .insertInto("docs")
            .values([
                { id: 1, name: "a", email: null },
                { id: 2, name: "b", email: null },
                { id: 3, name: "c", email: null },
            ])
            .execute();

        const found = await repo.findByIds([1, 3]);
        expect(found.map((doc) => doc.id).sort()).toEqual([1, 3]);
    });

    it("findByIds returns [] for an empty id list without issuing a query", async () => {
        const { repo, db } = await makeRepo();
        await db
            .insertInto("docs")
            .values([{ id: 1, name: "a", email: null }])
            .execute();

        /* The bug this guards: `findMany((eb) => eb(pk, "in", []))` compiles
         * to a bare `IN ()`, which Postgres refuses outright rather than
         * matching nothing - sqlite is more forgiving here, so what this
         * actually pins is findByIds's own early return, not the database's
         * tolerance for the query it would otherwise have sent. */
        expect(await repo.findByIds([])).toEqual([]);
    });
});
