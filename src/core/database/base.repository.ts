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
import { metrics } from "@utils";

/**
 * Distinguishes "looked up and confirmed absent" from "never looked up" -
 * both would otherwise read back as `null` from `CacheManager.get()`. Module
 * scoped, not per-instance: it is never compared across repositories, so one
 * symbol for the whole process is simpler than minting one per table for no
 * benefit.
 */
const NOT_FOUND: unique symbol = Symbol("not-found");

/**
 * A secondary-key pointer that no longer agrees with the row it resolves to
 * - distinct from `NOT_FOUND` because it isn't a statement about whether the
 * row exists, only about whether this particular pointer can still be
 * trusted. See `resolveCached`.
 */
const STALE: unique symbol = Symbol("stale-pointer");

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
 * What `updateMany`/`deleteMany` invalidate afterward - required, not an
 * optional follow-up call a caller can forget. Either the rows the caller
 * read *before* the write (so their secondary keys are still the ones the
 * cache is holding), or the literal admission that none of them could ever
 * have been cached - a bulk sweep of rows nothing has read recently enough
 * for a stale entry to matter (`SessionCleanupService`'s note on
 * `deleteStale` is the reference case). Spelling that out at the call site
 * is the point: "nothing to invalidate" and "I forgot to invalidate" used to
 * look identical.
 */
export type InvalidationHint<DB, TB extends keyof DB & string> =
    readonly Selectable<DB[TB]>[] | "nothing-cached";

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
    protected cache = new CacheManager<Selectable<DB[TB]> | typeof NOT_FOUND>();
    private readonly primaryKey: K;
    private readonly secondaryKeys: Exclude<keyof Selectable<DB[TB]>, K>[];

    // Monotonic counter used to order cache writes by DB-response completion
    // time rather than by which call happens to resume first, so a write
    // from a stale/overlapping request can't clobber a newer one.
    private writeSeq = 0;
    private readonly docSeq = new Map<
        string,
        { seq: number; touchedAt: number }
    >();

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

        // docSeq has no TTL of its own - unlike `cache`, nothing here ever
        // read it lazily on access, so without a sweep it grows by one entry
        // per distinct row ever written or read, for the life of the
        // process. Safe to drop an entry once it has gone twice `cacheTTL`
        // without a touch: that is a full TTL's margin past when the row's
        // own cache entry would have expired anyway, which comfortably
        // outlasts any real DB round-trip still in flight. Unref'd for the
        // same reason as `CacheManager`'s own sweep.
        setInterval(() => this.sweepDocSeq(), this.cacheTTL).unref();
    }

    private sweepDocSeq(): void {
        const staleBefore = Date.now() - this.cacheTTL * 2;
        for (const [key, entry] of this.docSeq) {
            if (entry.touchedAt < staleBefore) this.docSeq.delete(key);
        }
    }

    /**
     * How long a confirmed-absent lookup is trusted before Postgres is asked
     * again. Short relative to `cacheTTL` on purpose: unlike a real row,
     * "not found" is something a write elsewhere can falsify at any moment
     * (a signup claiming the username just checked as free) - `admitWrite`
     * already makes that race land correctly the instant it happens (see
     * `saveToCache`'s secondary-key loop), so this only bounds how long a
     * *repeated* miss with no write in between goes unconfirmed.
     */
    private get negativeCacheTTL(): number {
        return Math.min(this.cacheTTL, 5000);
    }

    /** Rows currently held in cache, for `metrics.db.cacheEntries`. */
    get cacheSize(): number {
        return this.cache.size;
    }

    /** Keys `docSeq` is still tracking, for `metrics.db.pendingWrites`. */
    get pendingWrites(): number {
        return this.docSeq.size;
    }

    // === Cache helper methods ===

    protected nextSeq(): number {
        return ++this.writeSeq;
    }

    private masterKeyOf(document: Selectable<DB[TB]>): string {
        return `${String(this.primaryKey)}:${document[this.primaryKey]}`;
    }

    private admitWrite(masterKey: string, seq: number): boolean {
        const last = this.docSeq.get(masterKey);
        if (last && seq < last.seq) return false;
        this.docSeq.set(masterKey, { seq, touchedAt: Date.now() });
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
            if (val == null) continue;

            const secondaryKey = `${String(key)}:${val}`;
            // Gated on its own, separately from the masterKey check above -
            // that one only protects this document against a stale copy of
            // *itself*. A secondary key can also race a negative-cache write
            // for the same key from an unrelated miss (see `findByField`),
            // which has nothing to do with whether this document is stale.
            if (this.admitWrite(secondaryKey, seq)) {
                this.cache.set(secondaryKey, masterKey, this.cacheTTL);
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
                const secondaryKey = `${String(key)}:${val}`;
                /* Stamped as well as dropped, as `saveToCache` stamps it:
                 * otherwise a miss for this value issued before the write and
                 * answered after it still passes `admitWrite`, and caches "no
                 * such row" for a value a row now has. */
                this.admitWrite(secondaryKey, seq);
                this.cache.del(secondaryKey);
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

    /**
     * Resolves a cache hit to the document it actually names.
     *
     * For a primary-key lookup `value` already *is* the document - nothing
     * to check, it's definitionally the row named by its own key. A
     * secondary-key hit is a pointer instead, and a pointer's TTL runs
     * independently of the row it points at: `updateOne` can only evict the
     * pointer for the value a row is *leaving* if it can see the pre-update
     * row, and it can't when that row's own primary-key slot has already
     * fallen out of cache on its own (expiry, memory pressure, ...). Left
     * unchecked, such a pointer resolves to whatever the row has become,
     * silently handing back the wrong document for the key that was actually
     * asked for. So a pointer is trusted only once re-checked against what it
     * currently points at: still true, it resolves normally; no longer true,
     * it's dropped here and the caller re-queries exactly as it would for a
     * genuine miss - `field`/`expected` are the key this lookup was actually
     * filed under, `cacheKey` is where to drop it from.
     */
    private resolveCached<F extends keyof Selectable<DB[TB]>>(
        value: Selectable<DB[TB]> | string | null,
        field: F,
        expected: Selectable<DB[TB]>[F],
        cacheKey: string,
    ): Selectable<DB[TB]> | null | typeof STALE {
        if (
            typeof value === "string" &&
            value.startsWith(`${String(this.primaryKey)}:`)
        ) {
            const master = this.cache.get(value);
            if (!master || typeof master !== "object") return null;

            const doc = master as Selectable<DB[TB]>;
            if (doc[field] !== expected) {
                this.cache.del(cacheKey);
                return STALE;
            }
            return doc;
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
        if (cached === NOT_FOUND) {
            metrics.db.cacheHits.inc();
            return null;
        }
        if (cached) {
            const resolved = this.resolveCached(cached, field, value, key);
            if (resolved !== STALE) {
                metrics.db.cacheHits.inc();
                return resolved;
            }
            // A pointer that no longer agrees with the row it names - already
            // dropped by resolveCached - falls through and re-queries exactly
            // like a genuine miss.
        }
        metrics.db.cacheMisses.inc();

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

        if (doc) return this.saveToCache(doc as Selectable<DB[TB]>, seq);

        // Same admitWrite this key's own positive writes go through (see
        // saveToCache's secondary-key loop) - a create that lands between
        // this query being issued and it resolving must win the cache, not
        // this now-stale miss.
        if (this.admitWrite(key, seq)) {
            this.cache.set(key, NOT_FOUND, this.negativeCacheTTL);
        }
        return null;
    }

    async findById(
        id: Selectable<DB[TB]>[K],
    ): Promise<Selectable<DB[TB]> | null> {
        return this.findByField(this.primaryKey as any, id as any);
    }

    async findOne(
        filter: WhereFilter<DB, TB>,
    ): Promise<Selectable<DB[TB]> | null> {
        // A single-key equality filter matching a cache key is exactly
        // findByField's own contract - delegating rather than re-running its
        // cache-hit/STALE-fallthrough/negative-cache sequence a second time
        // here keeps that logic, the trickiest in this class, in one place.
        if (typeof filter === "object") {
            const keys = Object.keys(filter);
            if (keys.length === 1) {
                const field = keys[0] as keyof Selectable<DB[TB]> & string;
                if (
                    field === this.primaryKey ||
                    this.secondaryKeys.includes(field as any)
                ) {
                    return this.findByField(field, (filter as any)[field]);
                }
            }
        }

        // No single cache key to speak of - an expression-builder callback,
        // or a multi-key filter - so this path only ever queries and warms
        // the positive cache; there's nowhere stable for a negative result
        // to live for a filter shape like this.

        // Captured before the query is sent, same as findByField above: a
        // read reflects whatever the DB had at issue time, so a slow read
        // that started before a concurrent write must not be able to
        // out-rank that write's cache eviction just because its response
        // happened to arrive later.
        const seq = this.nextSeq();
        const doc: Selectable<DB[TB]> | undefined = await applyWhere(
            this.db.selectFrom(this.table).selectAll(),
            filter,
        ).executeTakeFirst();

        return doc ? this.saveToCache(doc as Selectable<DB[TB]>, seq) : null;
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

    /**
     * The cache-refresh sequence a write outside `updateOne` still needs:
     * evict whatever was cached under the row's own primary key as its old
     * self - as a real object, walked for the secondary keys it's about to
     * stop matching; as anything else (a pointer, a negative marker, nothing),
     * just dropped - then cache the row this write actually produced. Shared
     * so `updateOne` and a subclass's raw/atomic write (an increment
     * `updateOne`'s flat `Updateable` shape can't express) can't drift apart
     * on this, the way `TagRepository.bumpMembers` once quietly did by hand.
     */
    protected swapCache(
        newDoc: Selectable<DB[TB]>,
        seq = this.nextSeq(),
    ): Selectable<DB[TB]> {
        const masterKey = this.masterKeyOf(newDoc);
        const cachedOld = this.cache.get(masterKey);

        if (cachedOld && typeof cachedOld === "object") {
            this.evictCache(cachedOld as Selectable<DB[TB]>, seq);
        } else if (this.admitWrite(masterKey, seq)) {
            this.cache.del(masterKey);
        }

        return this.saveToCache(newDoc, seq)!;
    }

    /**
     * Drops the cached copy of a row by id alone - correct only when the
     * table declares no secondary cache keys, since there is no full row
     * here to walk for their values (`evictCache` needs one for that; this
     * doesn't try). Use `invalidate()` instead once real pre-write rows are
     * on hand.
     */
    protected evictById(id: Selectable<DB[TB]>[K], seq = this.nextSeq()): void {
        const masterKey = `${String(this.primaryKey)}:${id}`;
        if (this.admitWrite(masterKey, seq)) {
            this.cache.del(masterKey);
        }
    }

    // == Update methods ===

    /**
     * Where the sequence stands now - taken just before a write is sent, and
     * handed to `settleWrite` once its row comes back. Not a ticket of its
     * own, just a watermark.
     */
    protected writeWatermark(): number {
        return this.writeSeq;
    }

    /**
     * Caches the row a write produced - unless another write to the same row
     * settled while this one was in flight.
     *
     * Responses arrive in whatever order the pool's connections return them,
     * not in commit order, so there is no telling which `RETURNING` row is
     * the newer one - and caching the older pinned a row the database no
     * longer held for a full TTL: an update racing a delete put a deleted
     * session back, an update racing an update kept the loser's columns.
     * Evicted instead; the next read asks the database, which does know.
     *
     * Every write that caches its own `RETURNING` row goes through this - a
     * subclass's raw statement (an increment, a lock-guarded transaction) as
     * much as `updateOne`, or it reopens the race this closes.
     */
    protected settleWrite(
        document: Selectable<DB[TB]>,
        issuedAt: number,
    ): Selectable<DB[TB]> {
        const seq = this.nextSeq();
        const masterKey = this.masterKeyOf(document);

        const last = this.docSeq.get(masterKey);
        if (last && last.seq > issuedAt) {
            /* The cached copy's keys as well as this row's, as `swapCache`
             * does. The two can disagree on a secondary key - a rename racing
             * another write to the row - and a pointer left behind by the
             * cached copy outlives its master: `resolveCached` reads a missing
             * master as "no such row", for that name, for a full TTL. */
            const cached = this.cache.get(masterKey);
            if (cached && typeof cached === "object")
                this.evictCache(cached as Selectable<DB[TB]>, seq);

            this.evictCache(document, seq);
            return document;
        }

        return this.swapCache(document, seq);
    }

    async updateOne(
        filter: WhereFilter<DB, TB>,
        data: Updateable<DB[TB]>,
    ): Promise<Selectable<DB[TB]> | null> {
        const issuedAt = this.writeWatermark();

        const result: Selectable<DB[TB]> | undefined = await applyWhere(
            (this.db.updateTable(this.table) as any).set(data),
            filter,
        )
            .returningAll()
            .executeTakeFirst();

        if (!result) return null;

        return this.settleWrite(result as Selectable<DB[TB]>, issuedAt);
    }

    /**
     * Updates every row matching a filter and returns how many changed.
     *
     * There is no per-row cache maintenance here, the same way Mongo's
     * `updateMany` never touched this class's cache - `invalidate` is what
     * closes that gap, evicting exactly the rows passed in (read by the
     * caller *before* this write, while their secondary keys still matched
     * the cache's).
     */
    async updateMany(
        filter: WhereFilter<DB, TB>,
        data: Updateable<DB[TB]>,
        invalidate: InvalidationHint<DB, TB>,
    ): Promise<number> {
        const result = await applyWhere(
            (this.db.updateTable(this.table) as any).set(data),
            filter,
        ).executeTakeFirst();

        if (invalidate !== "nothing-cached" && invalidate.length) {
            this.invalidate(invalidate);
        }

        return Number(result?.numUpdatedRows ?? 0);
    }

    // === Delete methods ===

    async deleteOne(
        filter: WhereFilter<DB, TB>,
    ): Promise<Selectable<DB[TB]> | null> {
        const doc: Selectable<DB[TB]> | undefined = await applyWhere(
            this.db.deleteFrom(this.table),
            filter,
        )
            .returningAll()
            .executeTakeFirst();

        if (!doc) return null;

        const targetDoc = doc as Selectable<DB[TB]>;

        this.evictCache(targetDoc, this.nextSeq());

        return targetDoc;
    }

    /**
     * Deletes every row matching a filter and returns how many were removed.
     * No per-row cache maintenance, same rule and reasoning as `updateMany`.
     */
    async deleteMany(
        filter: WhereFilter<DB, TB>,
        invalidate: InvalidationHint<DB, TB>,
    ): Promise<number> {
        const result = await applyWhere(
            this.db.deleteFrom(this.table),
            filter,
        ).executeTakeFirst();

        if (invalidate !== "nothing-cached" && invalidate.length) {
            this.invalidate(invalidate);
        }

        return Number(result?.numDeletedRows ?? 0);
    }
}
