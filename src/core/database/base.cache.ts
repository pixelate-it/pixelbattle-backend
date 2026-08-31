export class CacheManager<T> {
    private readonly store = new Map<
        string,
        { value: T | string; expires: number }
    >();

    /**
     * `sweepIntervalMs` is only the cleanup granularity, same idiom as
     * `Cooldown` (utils/cooldown.ts) - the TTL of any given entry comes from
     * `set()`, not from here. Without a sweep, a key cached once and never
     * looked up again (`get()` only evicts lazily, on access) would sit past
     * its own expiry until the process restarts - unref'd so it never keeps
     * the process alive, and safe to run at this default even for a
     * short-lived instance (a repository created and dropped inside a
     * single test, say) since nothing holds a reference to a fired-but-empty
     * timer.
     */
    constructor(sweepIntervalMs = 60_000) {
        setInterval(() => this.sweep(), sweepIntervalMs).unref();
    }

    set<K extends string>(key: K, value: T | string, ttl: number) {
        this.store.set(key, { value, expires: Date.now() + ttl });
    }

    get<K extends string>(key: K): T | string | null {
        const data = this.store.get(key);
        if (!data) return null;

        if (Date.now() > data.expires) {
            this.store.delete(key);
            return null;
        }

        return data.value as T;
    }

    del<K extends string>(key: K) {
        this.store.delete(key);
    }

    clear() {
        this.store.clear();
    }

    get size(): number {
        return this.store.size;
    }

    private sweep() {
        const now = Date.now();
        for (const [key, data] of this.store) {
            if (now > data.expires) this.store.delete(key);
        }
    }
}
