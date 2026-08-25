import type {
    Collection,
    Filter,
    UpdateFilter,
    FindOptions,
    FindOneAndUpdateOptions,
    Document,
} from "mongodb";
import { CacheManager } from "./base.cache";

export class MongoBaseRepository<
    T extends Document,
    K extends keyof T = "_id",
> {
    protected cache = new CacheManager<T>();
    private readonly primaryKey: K;
    private readonly secondaryKeys: Exclude<keyof T, K>[];

    // Monotonic counter used to order cache writes by DB-response completion
    // time rather than by which call happens to resume first, so a write
    // from a stale/overlapping request can't clobber a newer one.
    private writeSeq = 0;
    private readonly docSeq = new Map<string, number>();

    constructor(
        readonly collection: Collection<T>,
        cacheKeys: (keyof T)[] = ["_id" as any],
        protected readonly cacheTTL = 60000,
    ) {
        this.primaryKey = cacheKeys[0] as K;
        this.secondaryKeys = cacheKeys.slice(1) as Exclude<keyof T, K>[];
    }

    // === Вспомогательные методы кэша ===

    protected nextSeq(): number {
        return ++this.writeSeq;
    }

    private masterKeyOf(document: T): string {
        return `${String(this.primaryKey)}:${document[this.primaryKey]}`;
    }

    private admitWrite(masterKey: string, seq: number): boolean {
        const last = this.docSeq.get(masterKey) ?? 0;
        if (seq < last) return false;
        this.docSeq.set(masterKey, seq);
        return true;
    }

    protected saveToCache(document: T | null, seq = this.nextSeq()): T | null {
        if (!document) return null;

        const masterKey = this.masterKeyOf(document);
        if (!this.admitWrite(masterKey, seq)) return document;

        this.cache.set(masterKey, document, this.cacheTTL);

        for (const key of this.secondaryKeys) {
            const val = document[key];
            if (val != null) {
                this.cache.set(
                    `${String(key)}:${val}`,
                    masterKey,
                    this.cacheTTL,
                );
            }
        }

        return document;
    }

    protected evictCache(document: T, seq = this.nextSeq()): void {
        const masterKey = this.masterKeyOf(document);
        if (!this.admitWrite(masterKey, seq)) return;

        this.cache.del(masterKey);

        for (const key of this.secondaryKeys) {
            const val = document[key];
            if (val != null) {
                this.cache.del(`${String(key)}:${val}`);
            }
        }
    }

    /**
     * Drops cached copies of documents changed behind this repository's back.
     *
     * There is no `updateMany` here, so a bulk write has to go through the
     * driver - and the cache never hears about it. Every such caller **must**
     * call this with the documents it touched, read *before* the write so the
     * secondary keys are still the ones the cache is holding.
     *
     * The stale window is otherwise a full `cacheTTL`, during which reads
     * return the pre-write document. That is not cosmetic: a request handler
     * deciding on `user.tag` would enforce a membership the database no longer
     * has, and the caller cannot tell the difference.
     */
    public invalidate(documents: readonly T[]): void {
        // One sequence for the batch: they all belong to the same write.
        const seq = this.nextSeq();

        for (const document of documents) this.evictCache(document, seq);
    }

    private resolveCached(value: T | string | null): T | null {
        if (
            typeof value === "string" &&
            value.startsWith(`${String(this.primaryKey)}:`)
        ) {
            const master = this.cache.get(value);
            return master && typeof master === "object" ? (master as T) : null;
        }
        return value as T | null;
    }

    // === Create методы ===

    async insertOne(data: T): Promise<T> {
        await this.collection.insertOne(data as any);
        this.saveToCache(data);
        return data;
    }

    // === Read методы ===

    async findByField<F extends keyof T>(
        field: F,
        value: T[F],
        options?: FindOptions,
    ): Promise<T | null> {
        const key = `${String(field)}:${String(value)}`;
        const cached = this.cache.get(key);
        if (cached) return this.resolveCached(cached);

        // Captured before the query is even sent, not after it resolves: a
        // read reflects whatever the DB had at issue time, not at response
        // time, so a slow read that started before a concurrent write must
        // not be able to out-rank that write's cache eviction just because
        // its response happened to arrive later.
        const seq = this.nextSeq();
        const doc = await this.collection.findOne(
            { [field]: value } as Filter<T>,
            options,
        );
        return this.saveToCache(doc as T | null, seq);
    }

    async findById(id: T[K], options?: FindOptions): Promise<T | null> {
        return this.findByField(this.primaryKey, id as any, options);
    }

    async findOne(filter: Filter<T>, options?: FindOptions): Promise<T | null> {
        const keys = Object.keys(filter);
        if (keys.length === 1) {
            const field = keys[0] as keyof T;
            if (
                field === this.primaryKey ||
                this.secondaryKeys.includes(field as any)
            ) {
                const value = (filter as any)[field];
                const key = `${String(field)}:${String(value)}`;
                const cached = this.cache.get(key);
                if (cached) return this.resolveCached(cached);
            }
        }

        const seq = this.nextSeq();
        const doc = await this.collection.findOne(filter, options);
        return this.saveToCache(doc as T | null, seq);
    }

    async countDocuments(filter: Filter<T> = {}): Promise<number> {
        return this.collection.countDocuments(filter);
    }

    // == Update методы ===

    async updateOne(
        filter: Filter<T>,
        update: UpdateFilter<T>,
        options: FindOneAndUpdateOptions = { returnDocument: "after" },
    ): Promise<T | null> {
        const returnAfter = options.returnDocument !== "before";

        const result = await this.collection.findOneAndUpdate(filter, update, {
            ...options,
            returnDocument: returnAfter ? "after" : "before",
        });

        if (!result) return null;

        // Assigned immediately once the DB has responded, so this update's
        // cache writes are ordered against any other concurrent write to the
        // same document by DB-response order, not by JS scheduling order.
        const seq = this.nextSeq();

        const targetDoc = result as T;
        const masterKey = this.masterKeyOf(targetDoc);

        const cachedOld = this.cache.get(masterKey);

        if (cachedOld && typeof cachedOld === "object") {
            this.evictCache(cachedOld as T, seq);
        } else if (this.admitWrite(masterKey, seq)) {
            this.cache.del(masterKey);
        }

        if (returnAfter) {
            this.saveToCache(targetDoc, seq);
        }

        return targetDoc;
    }

    // === Delete методы ===

    async deleteOne(filter: Filter<T>): Promise<T | null> {
        const doc = await this.collection.findOne(filter);
        if (!doc) return null;

        const targetDoc = doc as T;

        await this.collection.deleteOne({
            [this.primaryKey]: targetDoc[this.primaryKey],
        } as Filter<T>);

        this.evictCache(targetDoc, this.nextSeq());

        return targetDoc;
    }
}
