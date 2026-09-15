import { describe, it, expect, setSystemTime, afterEach } from "bun:test";
import {
    RedisLockoutStore,
    restoreLockoutStore,
    type RedisLike,
} from "./ip-lockout-store";

const BASE = 1_700_000_000_000;

afterEach(() => setSystemTime());

const log = {
    info: () => {},
    warn: () => {},
    error: () => {},
} as never;

/**
 * A `RedisLike` backed by a plain Map, standing in for a live connection the
 * same way `lifecycle.test.ts`'s `socket()` stands in for a real WebSocket -
 * exercises this file's own logic (key shape, TTL math, malformed-entry
 * filtering) without a network dependency.
 */
function fakeRedis(): RedisLike & {
    hashes: Map<string, Record<string, string>>;
    ttls: Map<string, number>;
    connectCalls: number;
} {
    const hashes = new Map<string, Record<string, string>>();
    const ttls = new Map<string, number>();

    return {
        hashes,
        ttls,
        connectCalls: 0,
        async connect() {
            this.connectCalls++;
        },
        async hset(key, fields) {
            hashes.set(key, { ...(hashes.get(key) ?? {}), ...fields });
            return Object.keys(fields).length;
        },
        async pexpire(key, ms) {
            ttls.set(key, ms);
            return 1;
        },
        async keys(pattern) {
            const prefix = pattern.replace(/\*$/, "");
            return [...hashes.keys()].filter((k) => k.startsWith(prefix));
        },
        async hgetall(key) {
            return hashes.get(key) ?? {};
        },
        close() {},
    };
}

describe("RedisLockoutStore", () => {
    it("save() writes the until/tier hash and sets a TTL matching the remaining time", async () => {
        setSystemTime(new Date(BASE));
        const redis = fakeRedis();
        const store = new RedisLockoutStore("unused", redis);

        await store.save({ ip: "203.0.113.1", until: BASE + 5000, tier: 2 });

        expect(redis.hashes.get("ws:lockout:203.0.113.1")).toEqual({
            until: String(BASE + 5000),
            tier: "2",
        });
        expect(redis.ttls.get("ws:lockout:203.0.113.1")).toBe(5000);
    });

    it("save() is a no-op for an expiry that has already passed", async () => {
        setSystemTime(new Date(BASE));
        const redis = fakeRedis();
        const store = new RedisLockoutStore("unused", redis);

        await store.save({ ip: "203.0.113.1", until: BASE - 1, tier: 1 });

        expect(redis.hashes.size).toBe(0);
    });

    it("loadAll() strips the key prefix and returns every still-active lockout", async () => {
        setSystemTime(new Date(BASE));
        const redis = fakeRedis();
        const store = new RedisLockoutStore("unused", redis);

        await store.save({ ip: "203.0.113.1", until: BASE + 10_000, tier: 1 });
        await store.save({ ip: "203.0.113.2", until: BASE + 20_000, tier: 3 });

        const records = await store.loadAll();

        expect(records).toEqual(
            expect.arrayContaining([
                { ip: "203.0.113.1", until: BASE + 10_000, tier: 1 },
                { ip: "203.0.113.2", until: BASE + 20_000, tier: 3 },
            ]),
        );
        expect(records).toHaveLength(2);
    });

    it("loadAll() skips a hash that decodes to a non-finite until or tier", async () => {
        const redis = fakeRedis();
        const store = new RedisLockoutStore("unused", redis);

        redis.hashes.set("ws:lockout:203.0.113.9", {
            until: "not-a-number",
            tier: "1",
        });

        expect(await store.loadAll()).toEqual([]);
    });

    it("loadAll() skips an entry whose until has already passed", async () => {
        setSystemTime(new Date(BASE));
        const redis = fakeRedis();
        const store = new RedisLockoutStore("unused", redis);

        redis.hashes.set("ws:lockout:203.0.113.9", {
            until: String(BASE - 1),
            tier: "1",
        });

        expect(await store.loadAll()).toEqual([]);
    });

    it("loadAll() only reads keys under its own prefix", async () => {
        const redis = fakeRedis();
        const store = new RedisLockoutStore("unused", redis);

        redis.hashes.set("some:other:key", { until: "1", tier: "1" });

        expect(await store.loadAll()).toEqual([]);
    });
});

describe("restoreLockoutStore", () => {
    it("connects, restores every persisted lockout, and returns the store", async () => {
        setSystemTime(new Date(BASE));
        const redis = fakeRedis();
        redis.hashes.set("ws:lockout:203.0.113.5", {
            until: String(BASE + 5000),
            tier: "2",
        });

        const restored: [string, number, number][] = [];
        const lockout = {
            restoreLockout: (key: string, until: number, tier: number) => {
                restored.push([key, until, tier]);
            },
        };

        const store = new RedisLockoutStore("unused", redis);
        const result = await restoreLockoutStore(store, lockout, log);

        expect(redis.connectCalls).toBe(1);
        expect(restored).toEqual([["203.0.113.5", BASE + 5000, 2]]);
        expect(result).toBe(store);
    });

    it("returns null, closes the store, and never throws when connect() rejects", async () => {
        const redis = fakeRedis();
        let closed = false;
        redis.connect = () => Promise.reject(new Error("ECONNREFUSED"));
        redis.close = () => {
            closed = true;
        };

        const lockout = {
            restoreLockout: () => {
                throw new Error("must not be called - nothing was loaded");
            },
        };

        const store = new RedisLockoutStore("unused", redis);
        const result = await restoreLockoutStore(store, lockout, log);

        expect(result).toBeNull();
        expect(closed).toBe(true);
    });
});
