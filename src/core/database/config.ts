import { intEnv } from "@core/env";

export const databaseConfig = {
    /** Postgres connection string. Schema is applied by hand: `bun run migrate`. */
    database: import.meta.env.DATABASE,

    /**
     * `pg.Pool`'s own defaults leave `connectionTimeoutMillis` at `0` - no
     * timeout at all, so an unreachable Postgres or an exhausted pool hangs
     * a query forever instead of failing loudly. Given a real value here
     * for the same reason the WebSocket side already bounds everything that
     * can otherwise wait indefinitely (`idleTimeout`, `ackTimeout`, ...).
     */
    databasePool: {
        max: intEnv("POSTGRES_POOL_MAX", import.meta.env.POSTGRES_POOL_MAX, 10),
        idleTimeoutMs: intEnv(
            "POSTGRES_POOL_IDLE_TIMEOUT_MS",
            import.meta.env.POSTGRES_POOL_IDLE_TIMEOUT_MS,
            10_000,
        ),
        connectionTimeoutMs: intEnv(
            "POSTGRES_POOL_CONNECTION_TIMEOUT_MS",
            import.meta.env.POSTGRES_POOL_CONNECTION_TIMEOUT_MS,
            10_000,
        ),
        /* The same argument one level down: a connection timeout bounds
         * waiting *for* a client, nothing bounds what a client then waits on.
         * A query stuck behind a lock or on a half-open socket held its pooled
         * client forever, and ten of those were the whole pool - every
         * `bindUser` and every placement's `authorize()` then failed on the
         * connection timeout above. Server-side, so Postgres cancels the
         * statement rather than the client walking away from a connection
         * that is still busy. `migrate.ts` passes 0: an index build is
         * allowed to take as long as it takes. */
        statementTimeoutMs: intEnv(
            "POSTGRES_STATEMENT_TIMEOUT_MS",
            import.meta.env.POSTGRES_STATEMENT_TIMEOUT_MS,
            5_000,
        ),
    },
};
