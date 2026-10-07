import { Kysely, PostgresDialect } from "kysely";
import { Pool, types } from "pg";
import type { Database } from "./schema";

/**
 * `pg` leaves `bigint`/`int8` (OID 20) as a string by default, the same
 * precision-safety reason it does for `numeric` - but every id in this
 * schema is `bigint`, and the rest of the app reads one back expecting an
 * actual `bigint`, not its decimal string. Confirmed the hard way: nothing
 * broke on this until an operation that needs a *real* bigint (`Long.
 * fromBigInt`'s `>>`) hit one straight out of a query result and threw,
 * since a real Postgres connection couldn't be tested end-to-end until
 * partway through this migration. `Number` isn't the fix here - ids exceed
 * its 53 safe bits. `BigInt(string)` is exact for any size.
 *
 * Global and process-wide (`pg`'s `types` module, not a per-`Pool` option)
 * because there is only ever the one pool this creates - see below.
 */
types.setTypeParser(types.builtins.INT8, (value) => BigInt(value));

/**
 * One pool per process, shared by every repository.
 *
 * Every caller (`core/app/repository.ts`, `migrate.ts`) passes
 * `config.databasePool` explicitly - the individual fields below default on
 * their own so a caller need not spell out every one, but the object itself
 * is required.
 */
export function createDatabase(
    connectionString: string,
    pool: {
        max?: number;
        idleTimeoutMs?: number;
        connectionTimeoutMs?: number;
        statementTimeoutMs?: number;
    },
    onIdleError: (err: Error) => void = (err) =>
        console.error("db.idle_client_error", err),
): Kysely<Database> {
    const statementTimeout = pool.statementTimeoutMs ?? 0;

    const pg = new Pool({
        connectionString,
        max: pool.max ?? 10,
        idleTimeoutMillis: pool.idleTimeoutMs ?? 10_000,
        connectionTimeoutMillis: pool.connectionTimeoutMs ?? 10_000,
        /* A half-open socket (a NAT that forgot us, a host that vanished)
         * otherwise looks alive until the statement timeout fires on it. */
        keepAlive: true,
        ...(statementTimeout > 0
            ? { options: `-c statement_timeout=${statementTimeout}` }
            : {}),
    });

    /* pg-pool re-emits an error on an *idle* client - Postgres restarting,
     * an `idle_session_timeout`, a dropped TCP connection - as `error` on the
     * pool, and an EventEmitter with no `error` listener throws. Nobody
     * catches that throw: it comes out of a socket callback, so it was an
     * uncaught exception and Bun exited on it. Every restart of the database
     * took the game server down with it, losing whatever had been placed
     * since the last flush. The broken client is already discarded by the
     * pool; logging is all that is left to do. */
    pg.on("error", onIdleError);

    return new Kysely<Database>({
        dialect: new PostgresDialect({ pool: pg }),
    });
}
