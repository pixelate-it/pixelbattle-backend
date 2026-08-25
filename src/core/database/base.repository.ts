import type {
    Kysely,
    Selectable,
    Insertable,
    Updateable,
    Expression,
    ExpressionBuilder,
    SqlBool,
} from "kysely";
import { CacheManager } from "./base.cache";

/**
 * Either a plain equality filter (every key ANDed together, `null` compiled
 * to `IS NULL`) or a raw Kysely expression-builder callback for anything a
 * flat equality object can't express (`OR`, `<`, `IS NULL` mixed with other
 * operators, ...). The plain-object form is also the only one the cache
 * shortcut in `findOne` can recognise - a callback is opaque.
 */
export type WhereFilter<DB, TB extends keyof DB & string> =
    | Partial<Selectable<DB[TB]>>
    | ((eb: ExpressionBuilder<DB, TB>) => Expression<SqlBool>);

/**
 * Kysely's `where` is deliberately not typeable as one shared shape across
 * select/update/delete query builders - each overloads it against its own
 * table-alias type, and TypeScript won't accept a function generic enough to
 * chain onto all three. Untyped here so the three query-building call sites
 * below don't have to be; every caller re-asserts a concrete return type
 * immediately, so this doesn't leak.
 */
function applyWhere(qb: any, filter: WhereFilter<any, any>): any {
    if (typeof filter === "function") {
        return qb.where(filter);
    }

    let result = qb;
    for (const [key, value] of Object.entries(filter)) {
        result =
            value === null
                ? result.where(key, "is", null)
                : result.where(key, "=", value);
    }
    return result;
}

export class BaseRepository<
    DB,
    TB extends keyof DB & string,
    K extends keyof Selectable<DB[TB]> = never,
> {
    protected cache = new CacheManager<Selectable<DB[TB]>>();
    private readonly primaryKey: K;
    private readonly secondaryKeys: Exclude<keyof Selectable<DB[TB]>, K>[];

    // Monotonic counter used to order cache writes by DB-response completion
    // time rather than by which call happens to resume first, so a write
    // from a stale/overlapping request can't clobber a newer one.
    private writeSeq = 0;
    private readonly docSeq = new Map<string, number>();

    constructor(
        protected readonly db: Kysely<DB>,
        protected readonly table: TB,
        cacheKeys: K[],
        protected readonly cacheTTL = 60000,
    ) {
        this.primaryKey = cacheKeys[0]!;
        this.secondaryKeys = cacheKeys.slice(1) as unknown as Exclude<
            keyof Selectable<DB[TB]>,
            K
        >[];
    }

    // === Cache helper methods ===

    protected nextSeq(): number {
        return ++this.writeSeq;
    }

    private masterKeyOf(document: Selectable<DB[TB]>): string {
        return `${String(this.primaryKey)}:${document[this.primaryKey]}`;
    }

    private admitWrite(masterKey: string, seq: number): boolean {
        const last = this.docSeq.get(masterKey) ?? 0;
        if (seq < last) return false;
        this.docSeq.set(masterKey, seq);
        return true;
    }

    protected saveToCache(
        document: Selectable<DB[TB]> | null,
        seq = this.nextSeq(),
    ): Selectable<DB[TB]> | null {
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

    protected evictCache(
        document: Selectable<DB[TB]>,
        seq = this.nextSeq(),
    ): void {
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
    public invalidate(documents: readonly Selectable<DB[TB]>[]): void {
        // One sequence for the batch: they all belong to the same write.
        const seq = this.nextSeq();

        for (const document of documents) this.evictCache(document, seq);
    }

    private resolveCached(
        value: Selectable<DB[TB]> | string | null,
    ): Selectable<DB[TB]> | null {
        if (
            typeof value === "string" &&
            value.startsWith(`${String(this.primaryKey)}:`)
        ) {
            const master = this.cache.get(value);
            return master && typeof master === "object"
                ? (master as Selectable<DB[TB]>)
                : null;
        }
        return value as Selectable<DB[TB]> | null;
    }

    // === Create methods ===

    /**
     * Caches and returns the row Postgres actually stored, not the
     * `Insertable` data handed in - the two agree for every plain column,
     * but not for a `ColumnType` one (a JSONB column's insert shape is a
     * `JSON.stringify`d string; its select shape, what a reader expects
     * back, is the parsed value). Echoing the input back used to be enough
     * because it happened to match; it silently cached the wrong shape the
     * moment a table's first `ColumnType` column showed up.
     */
    async insertOne(data: Insertable<DB[TB]>): Promise<Selectable<DB[TB]>> {
        const result: Selectable<DB[TB]> = await (
            this.db.insertInto(this.table) as any
        )
            .values(data)
            .returningAll()
            .executeTakeFirstOrThrow();

        return this.saveToCache(result)!;
    }

    // === Read methods ===

    async findByField<F extends keyof Selectable<DB[TB]> & string>(
        field: F,
        value: Selectable<DB[TB]>[F],
    ): Promise<Selectable<DB[TB]> | null> {
        const key = `${field}:${String(value)}`;
        const cached = this.cache.get(key);
        if (cached) return this.resolveCached(cached);

        // Captured before the query is even sent, not after it resolves: a
        // read reflects whatever the DB had at issue time, not at response
        // time, so a slow read that started before a concurrent write must
        // not be able to out-rank that write's cache eviction just because
        // its response happened to arrive later.
        const seq = this.nextSeq();
        const doc: Selectable<DB[TB]> | undefined = await (
            this.db.selectFrom(this.table).selectAll() as any
        )
            .where(field, value === null ? "is" : "=", value)
            .executeTakeFirst();

        return this.saveToCache(
            (doc ?? null) as Selectable<DB[TB]> | null,
            seq,
        );
    }

    async findById(
        id: Selectable<DB[TB]>[K],
    ): Promise<Selectable<DB[TB]> | null> {
        return this.findByField(this.primaryKey as any, id as any);
    }

    async findOne(
        filter: WhereFilter<DB, TB>,
    ): Promise<Selectable<DB[TB]> | null> {
        if (typeof filter === "object") {
            const keys = Object.keys(filter);
            if (keys.length === 1) {
                const field = keys[0] as keyof Selectable<DB[TB]>;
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
        }

        const seq = this.nextSeq();
        const doc: Selectable<DB[TB]> | undefined = await applyWhere(
            this.db.selectFrom(this.table).selectAll(),
            filter,
        ).executeTakeFirst();

        return this.saveToCache(
            (doc ?? null) as Selectable<DB[TB]> | null,
            seq,
        );
    }

    async countDocuments(filter: WhereFilter<DB, TB> = {}): Promise<number> {
        const row: { count: unknown } | undefined = await applyWhere(
            (this.db.selectFrom(this.table) as any).select(
                (eb: ExpressionBuilder<DB, TB>) => eb.fn.countAll().as("count"),
            ),
            filter,
        ).executeTakeFirst();

        return Number(row?.count ?? 0);
    }

    /**
     * Every row matching a filter, uncached - same non-caching contract as
     * `countDocuments`. Replaces reaching for `this.db`/raw driver access
     * for the "batched lookup" and "list with a condition" queries several
     * routes and services need (a page of a tag's members, `id IN (...)`
     * hydration, "every moderator"), which is what `.collection.find(...)`
     * did directly on the Mongo side.
     */
    async findMany(
        filter: WhereFilter<DB, TB> = {},
        options: {
            /* A single [column, direction] tuple, or several - applied in
             * order, so the second is only a tie-break for the first. */
            orderBy?:
                | [keyof Selectable<DB[TB]> & string, "asc" | "desc"]
                | [keyof Selectable<DB[TB]> & string, "asc" | "desc"][];
            limit?: number;
            offset?: number;
        } = {},
    ): Promise<Selectable<DB[TB]>[]> {
        let query = applyWhere(
            this.db.selectFrom(this.table).selectAll(),
            filter,
        );

        if (options.orderBy) {
            const legs = Array.isArray(options.orderBy[0])
                ? (options.orderBy as [
                      keyof Selectable<DB[TB]> & string,
                      "asc" | "desc",
                  ][])
                : [
                      options.orderBy as [
                          keyof Selectable<DB[TB]> & string,
                          "asc" | "desc",
                      ],
                  ];

            for (const [column, direction] of legs) {
                query = query.orderBy(column, direction);
            }
        }
        if (options.limit != null) query = query.limit(options.limit);
        if (options.offset != null) query = query.offset(options.offset);

        return query.execute();
    }

    /**
     * A batch of rows by primary key - the "hydrate these ids in one
     * round-trip" query nearly every route with a list needs. Empty-safe on
     * purpose: `findMany((eb) => eb(pk, "in", ids))` with an empty `ids` compiles
     * to a bare `IN ()`, which Postgres refuses outright ("syntax error at
     * or near \")\"") rather than matching nothing the way an empty result
     * set would suggest - confirmed against a real connection, the same way
     * the JSONB and bigint-parsing bugs were. Every call site that batches
     * ids from another query's results (a page of standings, a season's
     * flagged list, a hydrated leaderboard) can legitimately hit zero, so
     * guarding it here once is what keeps that from becoming a second
     * "found because a route finally ran against real data" bug.
     */
    async findByIds(
        ids: readonly Selectable<DB[TB]>[K][],
    ): Promise<Selectable<DB[TB]>[]> {
        if (!ids.length) return [];

        return this.findMany((eb) =>
            eb(this.primaryKey as any, "in", ids as any),
        );
    }

    // == Update methods ===

    async updateOne(
        filter: WhereFilter<DB, TB>,
        data: Updateable<DB[TB]>,
    ): Promise<Selectable<DB[TB]> | null> {
        const result: Selectable<DB[TB]> | undefined = await applyWhere(
            (this.db.updateTable(this.table) as any).set(data),
            filter,
        )
            .returningAll()
            .executeTakeFirst();

        if (!result) return null;

        // Assigned immediately once the DB has responded, so this update's
        // cache writes are ordered against any other concurrent write to the
        // same document by DB-response order, not by JS scheduling order.
        const seq = this.nextSeq();

        const targetDoc = result as Selectable<DB[TB]>;
        const masterKey = this.masterKeyOf(targetDoc);

        const cachedOld = this.cache.get(masterKey);

        if (cachedOld && typeof cachedOld === "object") {
            this.evictCache(cachedOld as Selectable<DB[TB]>, seq);
        } else if (this.admitWrite(masterKey, seq)) {
            this.cache.del(masterKey);
        }

        this.saveToCache(targetDoc, seq);

        return targetDoc;
    }

    /**
     * Updates every row matching a filter and returns how many changed.
     *
     * There is no per-row cache maintenance here, the same way Mongo's
     * `updateMany` never touched this class's cache: the caller **must**
     * read the affected rows before calling this and pass them to
     * `invalidate()` afterward, or every one of them keeps serving its
     * pre-write cached copy for a full `cacheTTL`.
     */
    async updateMany(
        filter: WhereFilter<DB, TB>,
        data: Updateable<DB[TB]>,
    ): Promise<number> {
        const result = await applyWhere(
            (this.db.updateTable(this.table) as any).set(data),
            filter,
        ).executeTakeFirst();

        return Number(result?.numUpdatedRows ?? 0);
    }

    // === Delete methods ===

    async deleteOne(
        filter: WhereFilter<DB, TB>,
    ): Promise<Selectable<DB[TB]> | null> {
        const doc: Selectable<DB[TB]> | undefined = await applyWhere(
            this.db.selectFrom(this.table).selectAll(),
            filter,
        ).executeTakeFirst();

        if (!doc) return null;

        const targetDoc = doc as Selectable<DB[TB]>;

        await (this.db.deleteFrom(this.table) as any)
            .where(this.primaryKey, "=", targetDoc[this.primaryKey])
            .execute();

        this.evictCache(targetDoc, this.nextSeq());

        return targetDoc;
    }

    /**
     * Deletes every row matching a filter and returns how many were removed.
     *
     * No per-row cache maintenance, same rule as `updateMany`: the caller
     * must `invalidate()` anything it read before calling this, or those
     * rows keep resolving from cache for a full `cacheTTL` after they were
     * actually deleted.
     */
    async deleteMany(filter: WhereFilter<DB, TB>): Promise<number> {
        const result = await applyWhere(
            this.db.deleteFrom(this.table),
            filter,
        ).executeTakeFirst();

        return Number(result?.numDeletedRows ?? 0);
    }
}
