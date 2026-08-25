import { Kysely, PostgresDialect } from "kysely";
import { Pool } from "pg";
import type { Database } from "./schema";

/**
 * One pool per process, shared by every ported repository - there is only
 * ever one Postgres database, unlike the per-collection `MongoClient` calls
 * this is replacing one repository at a time.
 */
export function createDatabase(connectionString: string): Kysely<Database> {
    return new Kysely<Database>({
        dialect: new PostgresDialect({
            pool: new Pool({ connectionString }),
        }),
    });
}
