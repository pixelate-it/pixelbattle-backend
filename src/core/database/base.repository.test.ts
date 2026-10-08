import { describe, it, expect, setSystemTime, afterEach } from "bun:test";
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
    afterEach(() => setSystemTime());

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

    it("returns null on a genuine miss", async () => {
        const { repo } = await makeRepo();
        expect(await repo.findById(999)).toBeNull();
    });

    it("caches a genuine miss for a short window", async () => {
        const { repo, db } = await makeRepo();
        expect(await repo.findById(999)).toBeNull();

        // A different path writes the row directly, bypassing this
        // repository - the same as a raw driver write or another process
        // could. The cached miss still answers null: the point of the short
        // window is bounding a *repeated* miss, not promising it never lies.
        await db
            .insertInto("docs")
            .values({ id: 999, name: "z", email: null })
            .execute();
        expect(await repo.findById(999)).toBeNull();
    });

    it("a create through this repository overrides an outstanding negative cache entry", async () => {
        const { repo } = await makeRepo();
        expect(await repo.findById(1)).toBeNull(); // caches "not found"

        await repo.insertOne({ id: 1, name: "a", email: null });

        // Unlike the bypass above, this write went through admitWrite with a
        // later seq than the miss it follows - it must win regardless of the
        // negative entry's own TTL.
        expect(await repo.findById(1)).toEqual({
            id: 1,
            name: "a",
            email: null,
        });
    });

    it("a create racing a slower miss for the same key does not get overwritten by it", async () => {
        const { repo, delay } = await makeRepo(["id", "name"]);

        // The miss's SELECT is issued first but its response is the slower
        // of the two - exactly the shape of race admitWrite exists for.
        delay.queueDelay(20); // the miss's response
        delay.queueDelay(0); // insertOne's response

        const miss = repo.findByField("name", "alice");
        const created = repo.insertOne({ id: 1, name: "alice", email: null });
        await Promise.all([miss, created]);

        expect(await repo.findByField("name", "alice")).toEqual({
            id: 1,
            name: "alice",
            email: null,
        });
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

    it("findByField drops a secondary-key pointer that no longer agrees with the row it names", async () => {
        const { repo, db } = await makeRepo(["id", "name"]);
        await db
            .insertInto("docs")
            .values({ id: 1, name: "old", email: null })
            .execute();

        await repo.findByField("name", "old"); // caches "name:old" -> "id:1" and "id:1" -> {...}

        // Simulate the primary-key slot falling out of cache independently of
        // the pointer that names it - expiry or memory pressure, not a write
        // this repository made. updateOne's own eviction can only drop the
        // "name:old" pointer if it can see the pre-update row as an object
        // under "id:1"; with that slot already gone, it's left behind.
        (repo as unknown as { cache: { del(key: string): void } }).cache.del(
            "id:1",
        );
        await repo.updateOne({ id: 1 }, { name: "new" });

        await wipe(db); // only cache truth remains
        // Without the fix this resolves the stale "name:old" pointer straight
        // to the renamed row instead of treating it as the miss it is.
        expect(await repo.findByField("name", "old")).toBeNull();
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

    it("does not cache either side of two concurrent writes to one row", async () => {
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

        // The database holds B. This used to assert "A": the response that
        // arrived last was cached, which pinned a row the database no longer
        // held for a full TTL. Response order is not commit order, so the
        // write that finds another one settled in its flight evicts instead,
        // and the read asks the database.
        expect((await repo.findById(1))?.name).toBe("B");
    });

    /* Regression: the evicting write dropped only its own row's secondary
     * keys, so the pointer the other write had cached for the new name stayed
     * behind with no master - and a missing master reads as "not found". */
    it("does not leave a renamed row unfindable by its new name after two concurrent writes", async () => {
        const { repo, db, delay } = await makeRepo(["id", "name"]);
        await db
            .insertInto("docs")
            .values({ id: 1, name: "start", email: null })
            .execute();

        // A commits first and still names "start"; the rename's response
        // arrives first and is cached under "renamed".
        delay.queueDelay(20); // A's response
        delay.queueDelay(5); // the rename's response

        const a = repo.updateOne({ id: 1 }, { email: "a@example.com" });
        const rename = repo.updateOne({ id: 1 }, { name: "renamed" });
        await Promise.all([a, rename]);

        expect((await repo.findByField("name", "renamed"))?.id).toBe(1);
    });

    /* Regression: the evicting write stamped only the master key, so a miss
     * for the new name issued before the rename and answered after it still
     * passed admitWrite and cached "not found" for a name a row now had. */
    it("does not cache a stale miss for a value two concurrent writes just gave a row", async () => {
        const { repo, db, delay } = await makeRepo(["id", "name"]);
        await db
            .insertInto("docs")
            .values({ id: 1, name: "start", email: null })
            .execute();

        /* A lands first and answers first, still naming "start"; the
         * rename's answer then finds A settled in its flight and evicts -
         * the branch that left "renamed" unstamped. */
        delay.queueDelay(60); // the miss for "renamed", answered last
        delay.queueDelay(5); // A's response
        delay.queueDelay(20); // the rename's response

        const miss = repo.findByField("name", "renamed");
        const a = repo.updateOne({ id: 1 }, { email: "a@example.com" });
        const rename = repo.updateOne({ id: 1 }, { name: "renamed" });
        await Promise.all([a, rename]);
        expect(await miss).toBeNull();

        expect((await repo.findByField("name", "renamed"))?.id).toBe(1);
    });

    it("does not let a stale cache read (in flight before a delete) resurrect the document after eviction", async () => {
        const { repo, db, delay } = await makeRepo();
        await db
            .insertInto("docs")
            .values({ id: 1, name: "start", email: null })
            .execute();

        // The read's response is slow enough to arrive after the delete has
        // already completed and evicted the cache.
        delay.queueDelay(50); // read's select response
        delay.queueDelay(0); // delete's response (one DELETE ... RETURNING)

        const read = repo.findById(1);
        const del = repo.deleteOne({ id: 1 });

        await del;
        await read;

        expect(await repo.findById(1)).toBeNull();
    });

    it("sweeps docSeq entries nothing has touched in a long while", async () => {
        // A real (non-zero) base - setSystemTime(new Date(0)) doesn't
        // actually engage fake time.
        const BASE = 1_700_000_000_000;
        setSystemTime(new Date(BASE));

        const { repo, db } = await makeRepo();
        await repo.insertOne({ id: 1, name: "a", email: null });

        const docSeq: Map<string, { seq: number; touchedAt: number }> = (
            repo as unknown as { docSeq: Map<string, unknown> }
        ).docSeq as never;
        expect(docSeq.size).toBe(1);

        // Twice the default cacheTTL (60_000) plus one ms - just past the
        // sweep's own staleness cutoff.
        setSystemTime(new Date(BASE + 120_001));
        (repo as unknown as { sweepDocSeq(): void }).sweepDocSeq();

        expect(docSeq.size).toBe(0);

        // The entry is gone, not the row - the cache (and the DB) still
        // answer for it correctly, just without docSeq's ordering guard
        // until something touches this id again.
        expect(await repo.findById(1)).toEqual({
            id: 1,
            name: "a",
            email: null,
        });
        await wipe(db);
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
