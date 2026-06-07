import type {
    Collection,
    Filter,
    UpdateFilter,
    FindOptions,
    FindOneAndUpdateOptions,
    Document
} from "mongodb";
import { CacheManager } from "./base.cache";

export class BaseRepository<T extends Document, K extends keyof T = "_id"> {
    protected cache = new CacheManager<T>();
    private readonly primaryKey: K;
    private readonly secondaryKeys: Exclude<keyof T, K>[];

    constructor(
        protected readonly collection: Collection<T>,
        cacheKeys: (keyof T)[] = ["_id" as any],
        protected readonly cacheTTL = 60000
    ) {
        this.primaryKey = cacheKeys[0] as K;
        this.secondaryKeys = cacheKeys.slice(1) as Exclude<keyof T, K>[];
    }

    // === Вспомогательные методы кэша ===

    protected saveToCache(document: T | null): T | null {
        if (!document) return null;

        const masterKey = `${String(this.primaryKey)}:${document[this.primaryKey]}`;
        this.cache.set(masterKey, document, this.cacheTTL);

        for (const key of this.secondaryKeys) {
            const val = document[key];
            if (val != null) {
                this.cache.set(
                    `${String(key)}:${val}`,
                    masterKey,
                    this.cacheTTL
                );
            }
        }

        return document;
    }

    protected evictCache(document: T): void {
        const masterKey = `${String(this.primaryKey)}:${document[this.primaryKey]}`;
        this.cache.del(masterKey);

        for (const key of this.secondaryKeys) {
            const val = document[key];
            if (val != null) {
                this.cache.del(`${String(key)}:${val}`);
            }
        }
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
        options?: FindOptions
    ): Promise<T | null> {
        const key = `${String(field)}:${String(value)}`;
        const cached = this.cache.get(key);
        if (cached) return this.resolveCached(cached);

        const doc = await this.collection.findOne(
            { [field]: value } as Filter<T>,
            options
        );
        return this.saveToCache(doc as T | null);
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

        const doc = await this.collection.findOne(filter, options);
        return this.saveToCache(doc as T | null);
    }

    async findAll(filter: Filter<T> = {}, options?: FindOptions): Promise<T[]> {
        const docs = await this.collection.find(filter, options).toArray();
        return docs as T[];
    }

    async countDocuments(filter: Filter<T> = {}): Promise<number> {
        return this.collection.countDocuments(filter);
    }

    // == Update методы ===

    async updateOne(
        filter: Filter<T>,
        update: UpdateFilter<T>,
        options: FindOneAndUpdateOptions = { returnDocument: "after" }
    ): Promise<T | null> {
        const returnAfter = options.returnDocument !== "before";

        const result = await this.collection.findOneAndUpdate(filter, update, {
            ...options,
            returnDocument: returnAfter ? "after" : "before"
        });

        if (!result) return null;

        const targetDoc = result as T;
        const masterKey = `${String(this.primaryKey)}:${targetDoc[this.primaryKey]}`;

        const cachedOld = this.cache.get(masterKey);

        if (cachedOld && typeof cachedOld === "object") {
            this.evictCache(cachedOld as T);
        } else {
            this.cache.del(masterKey);
        }

        if (returnAfter && cachedOld) {
            this.saveToCache(targetDoc);
        }

        return targetDoc;
    }

    // === Delete методы ===

    async deleteOne(filter: Filter<T>): Promise<T | null> {
        const doc = await this.collection.findOne(filter);
        if (!doc) return null;

        const targetDoc = doc as T;
        this.evictCache(targetDoc);

        await this.collection.deleteOne({
            [this.primaryKey]: targetDoc[this.primaryKey]
        } as Filter<T>);

        return targetDoc;
    }
}
