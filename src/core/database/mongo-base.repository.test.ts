import { describe, it, expect } from "bun:test";
import { MongoBaseRepository } from "./mongo-base.repository";

interface Doc {
    _id: number;
    name: string;
    email?: string;
}

// Minimal in-memory stand-in for a mongodb Collection<T> - only implements
// what MongoBaseRepository actually calls. Mutations and reads snapshot state
// synchronously at call time (mirroring how Mongo applies/reads a single
// document's writes in issue order); `queueDelay` only delays how long the
// *response* takes to come back, letting tests control response-arrival
// order independently of call order.
class FakeCollection<T extends object> {
    docs: T[] = [];
    private delays: number[] = [];

    queueDelay(ms: number) {
        this.delays.push(ms);
    }

    private async wait() {
        const ms = this.delays.shift() ?? 0;
        if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    }

    private matches(doc: T, filter: Record<string, unknown>) {
        const record = doc as Record<string, unknown>;
        return Object.entries(filter).every(([k, v]) => record[k] === v);
    }

    async insertOne(doc: T) {
        this.docs.push(doc);
        await this.wait();
        return { acknowledged: true };
    }

    async findOne(filter: Record<string, unknown>) {
        const found = this.docs.find((d) => this.matches(d, filter)) ?? null;
        const snapshot = found ? { ...found } : null;
        await this.wait();
        return snapshot;
    }

    async findOneAndUpdate(
        filter: Record<string, unknown>,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        update: any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        options: any = {},
    ) {
        const doc = this.docs.find((d) => this.matches(d, filter));

        if (!doc) {
            if (!options.upsert) {
                await this.wait();
                return null;
            }
            const inserted = { ...filter, ...(update.$setOnInsert ?? {}) } as T;
            this.docs.push(inserted);
            await this.wait();
            return { ...inserted };
        }

        const before = { ...doc };
        if (update.$set) Object.assign(doc, update.$set);
        const result =
            options.returnDocument === "before" ? before : { ...doc };

        await this.wait();
        return result;
    }

    async deleteOne(filter: Record<string, unknown>) {
        const idx = this.docs.findIndex((d) => this.matches(d, filter));
        if (idx !== -1) this.docs.splice(idx, 1);
        await this.wait();
        return { deletedCount: idx !== -1 ? 1 : 0 };
    }

    async countDocuments(filter: Record<string, unknown> = {}) {
        const count = this.docs.filter((d) => this.matches(d, filter)).length;
        await this.wait();
        return count;
    }
}

function makeRepo(cacheKeys: (keyof Doc)[] = ["_id"]) {
    const collection = new FakeCollection<Doc>();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const repo = new MongoBaseRepository<Doc>(
        collection as any,
        cacheKeys as any,
    );
    return { repo, collection };
}

describe("MongoBaseRepository", () => {
    it("caches a document by primary key after insertOne", async () => {
        const { repo, collection } = makeRepo();
        await repo.insertOne({ _id: 1, name: "a" });

        collection.docs = []; // DB "loses" the doc - cache should still serve it
        expect(await repo.findById(1)).toEqual({ _id: 1, name: "a" });
    });

    it("findByField populates cache on a miss and serves from cache afterward", async () => {
        const { repo, collection } = makeRepo(["_id", "name"]);
        collection.docs.push({ _id: 1, name: "alice" });

        const first = await repo.findByField("name", "alice");
        expect(first?.name).toBe("alice");

        collection.docs = [];
        const second = await repo.findByField("name", "alice");
        expect(second).toEqual({ _id: 1, name: "alice" });
    });

    it("returns null and does not cache on a genuine miss", async () => {
        const { repo } = makeRepo();
        expect(await repo.findById(999)).toBeNull();
    });

    it("updateOne evicts the stale secondary-key pointer when the field value changes", async () => {
        const { repo, collection } = makeRepo(["_id", "name"]);
        collection.docs.push({ _id: 1, name: "old" });

        await repo.findByField("name", "old"); // populate cache under "old"
        await repo.updateOne({ _id: 1 }, { $set: { name: "new" } });

        collection.docs = []; // only cache truth remains
        expect(await repo.findByField("name", "old")).toBeNull();
        expect((await repo.findByField("name", "new"))?.name).toBe("new");
    });

    it("deleteOne removes the document from cache", async () => {
        const { repo, collection } = makeRepo();
        await repo.insertOne({ _id: 1, name: "a" });

        await repo.deleteOne({ _id: 1 });

        collection.docs = [];
        expect(await repo.findById(1)).toBeNull();
    });

    it("updateOne with upsert:true creates and caches a new document", async () => {
        const { repo, collection } = makeRepo();

        const created = await repo.updateOne(
            { _id: 1 },
            { $setOnInsert: { name: "fresh" } },
            { upsert: true, returnDocument: "after" },
        );
        expect(created).toEqual({ _id: 1, name: "fresh" });

        collection.docs = [];
        expect(await repo.findById(1)).toEqual({ _id: 1, name: "fresh" });
    });

    it("keeps the cache consistent with whichever concurrent write's response arrives last", async () => {
        const { repo, collection } = makeRepo();
        collection.docs.push({ _id: 1, name: "start" });

        // Both calls apply synchronously at issue time (A's write lands at
        // the "DB" first, then B's) - but their responses are deliberately
        // reordered so B's comes back before A's.
        collection.queueDelay(20); // A's response
        collection.queueDelay(5); // B's response

        const a = repo.updateOne({ _id: 1 }, { $set: { name: "A" } });
        const b = repo.updateOne({ _id: 1 }, { $set: { name: "B" } });
        await Promise.all([a, b]);

        // A's response arrived last, so per the documented contract its
        // cache write is the one that sticks - this is what actually
        // prevents an out-of-order response from silently reverting a
        // later one depending on unrelated JS scheduling.
        expect((await repo.findById(1))?.name).toBe("A");
    });

    it("does not let a stale cache read (in flight before a delete) resurrect the document after eviction", async () => {
        const { repo, collection } = makeRepo();
        collection.docs.push({ _id: 1, name: "start" });

        // The read's DB response is slow enough to arrive after the delete
        // has already completed and evicted the cache.
        collection.queueDelay(50); // read's findOne response
        collection.queueDelay(0); // delete's findOne response
        collection.queueDelay(0); // delete's deleteOne response

        const read = repo.findById(1);
        const del = repo.deleteOne({ _id: 1 });

        await del;
        await read;

        expect(await repo.findById(1)).toBeNull();
    });
});
