import { RedisClient } from "bun";
import type { FastifyBaseLogger } from "fastify";
import { clientKey } from "@utils";

/**
 * Where a persisted lockout lives, and the only thing this file assumes
 * about it - `EscalatingLockout` (`@utils/cooldown`) stays Redis-agnostic on
 * purpose, so it is testable as pure logic and swappable for a different
 * store without touching it. `ipLockout.restoreLockout`/`.lockoutUntil` are
 * the two hooks this reads and writes through.
 */
export interface LockoutRecord {
    ip: string;
    /** Absolute epoch ms this lockout expires. */
    until: number;
    tier: number;
}

/** What the persistence hook in `lifecycle.ts`'s `violation()` needs. */
export interface LockoutStore {
    save(record: LockoutRecord): Promise<void>;
    loadAll(): Promise<LockoutRecord[]>;
    close(): void;
}

const KEY_PREFIX = "ws:lockout:";

/**
 * The slice of `Bun.RedisClient` this file actually calls, pulled out so a
 * test can hand in a plain object instead of a live connection - the same
 * reason `lifecycle.ts` takes an `AppSocket` rather than a library's socket.
 */
export interface RedisLike {
    connect(): Promise<void>;
    hset(key: string, fields: Record<string, string>): Promise<number>;
    pexpire(key: string, ms: number): Promise<number>;
    keys(pattern: string): Promise<string[]>;
    hgetall(key: string): Promise<Record<string, string>>;
    close(): void;
}

/**
 * Mirrors an *active* lockout to Redis (or Valkey) so it survives a restart,
 * using Bun's built-in client - no dependency this repo didn't already ship
 * with.
 *
 * Deliberately narrow: this is not a general cache or a queue, it is one
 * hash per currently-locked-out address, expiring on its own via `PEXPIRE`
 * set to the lockout's own remaining time. A Redis outage degrades to
 * exactly what running with `REDIS_URL` unset already means - in-memory-only
 * lockouts - rather than blocking a strike or refusing to boot, since a
 * lockout's whole job is to survive without help from anything else already.
 */
export class RedisLockoutStore implements LockoutStore {
    private readonly client: RedisLike;

    constructor(url: string, client: RedisLike = new RedisClient(url)) {
        this.client = client;
    }

    async connect(): Promise<void> {
        await this.client.connect();
    }

    async save(record: LockoutRecord): Promise<void> {
        const key = KEY_PREFIX + record.ip;
        const remaining = record.until - Date.now();
        if (remaining <= 0) return;

        await this.client.hset(key, {
            until: String(record.until),
            tier: String(record.tier),
        });
        // Redis reclaims the key on its own once the lockout would have
        // expired anyway - nothing here has to sweep a stale entry.
        await this.client.pexpire(key, remaining);
    }

    async loadAll(): Promise<LockoutRecord[]> {
        const keys = await this.client.keys(KEY_PREFIX + "*");
        const now = Date.now();
        const records: LockoutRecord[] = [];

        for (const key of keys) {
            const fields = await this.client.hgetall(key);
            const until = Number(fields.until);
            const tier = Number(fields.tier);

            // A hash Redis hasn't expired yet but that decodes to nonsense,
            // or that would already be expired the moment it is applied -
            // both read as nothing worth restoring rather than a crash.
            if (!Number.isFinite(until) || until <= now) continue;
            if (!Number.isFinite(tier)) continue;

            records.push({ ip: key.slice(KEY_PREFIX.length), until, tier });
        }

        return records;
    }

    close(): void {
        this.client.close();
    }
}

export interface RestorableLockout {
    restoreLockout(key: string, until: number, tier: number): void;
}

/**
 * Connects `store` and restores whatever lockouts were still active into
 * `lockout` before the caller starts accepting connections.
 *
 * Never throws: a connection failure (or any other error on the way) is
 * logged and treated the same as the feature being off, because persistence
 * is a bonus on top of an anti-abuse mechanism that already works without
 * it - refusing to boot (or to keep serving) over it would make the cure
 * worse than the restart it is meant to soften. Split out from
 * `connectLockoutStore` so this half - the part with a decision to test -
 * can be exercised against an injected client instead of a live connection.
 */
export async function restoreLockoutStore(
    store: RedisLockoutStore,
    lockout: RestorableLockout,
    log: FastifyBaseLogger,
): Promise<LockoutStore | null> {
    try {
        await store.connect();
        const restored = await store.loadAll();

        /* Through `clientKey` again, because a record saved before lockouts
         * were keyed by IPv6 prefix names a full address - restored as it
         * stands, it would key a lockout nothing ever looks up again, and the
         * prefix it belongs to would walk straight back in. Several such
         * records can land on one prefix, so they are merged first: the
         * latest end and the highest tier, since `restoreLockout` would
         * otherwise keep whichever happened to be restored last. A key saved
         * since then goes through unchanged. */
        const merged = new Map<string, { until: number; tier: number }>();
        for (const record of restored) {
            const key = clientKey(record.ip);
            const seen = merged.get(key);

            merged.set(key, {
                until: Math.max(seen?.until ?? 0, record.until),
                tier: Math.max(seen?.tier ?? 0, record.tier),
            });
        }

        for (const [key, { until, tier }] of merged)
            lockout.restoreLockout(key, until, tier);

        // `merged.size`, not `restored.length`: several records can land on
        // one prefix (see above), and the count here is what was actually
        // restored - how many keys `lockout` now holds - not how many rows
        // were read to produce them.
        log.info(
            { count: merged.size, read: restored.length },
            "lockout.restored",
        );
        return store;
    } catch (err) {
        log.error({ err }, "lockout.redis_unavailable");
        store.close();
        return null;
    }
}

/** Connects, if `url` is set - see `restoreLockoutStore` for the real logic. */
export async function connectLockoutStore(
    url: string,
    lockout: RestorableLockout,
    log: FastifyBaseLogger,
): Promise<LockoutStore | null> {
    return restoreLockoutStore(new RedisLockoutStore(url), lockout, log);
}
