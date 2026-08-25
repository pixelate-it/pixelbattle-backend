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
 * `pool` is optional, not required, so `scripts/migrate-to-postgres.ts` -
 * which deliberately never reads `config` (see its own header) - still gets
 * a bounded `connectionTimeoutMs` rather than `pg`'s own default of `0` (no
 * timeout, see the note below). Every real caller (`core/app/repository.ts`,
 * `migrate.ts`) passes `config.databasePool` explicitly.
 */
export function createDatabase(
    connectionString: string,
    pool: {
        max?: number;
        idleTimeoutMs?: number;
        connectionTimeoutMs?: number;
    } = {},
): Kysely<Database> {
    return new Kysely<Database>({
        dialect: new PostgresDialect({
            pool: new Pool({
                connectionString,
                max: pool.max ?? 10,
                idleTimeoutMillis: pool.idleTimeoutMs ?? 10_000,
                connectionTimeoutMillis: pool.connectionTimeoutMs ?? 10_000,
            }),
        }),
    });
}
