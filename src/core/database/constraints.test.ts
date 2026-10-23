import { afterAll, describe, expect, test } from "bun:test";
import { sql, type Kysely } from "kysely";
import { config } from "@core/config";
import { createDatabase } from "./connection";
import type { Database } from "./schema";

/**
 * Every foreign key a migration's `up()` declares - `table.column -> refTable`
 * - held here the same way `architecture.test.ts` holds the import rules,
 * because nothing else checks that one stays true. TypeScript can't: a
 * `WhereFilter<DB, TB>` lets `users.tag` be set to any `bigint`, migrated or
 * not, whether or not a `REFERENCES` backs it.
 *
 * This exists because one already went missing silently: `001_users.ts`
 * deferred `users.tag`'s constraint to "whichever migration creates `tags`",
 * in a comment, and `005_tags.ts` added the FK on `tag_requests.tag` but not
 * the one on `users.tag` it had promised. Nothing failed - every insert
 * already passes a real tag id, so there was nothing for the missing
 * constraint to ever catch in application code. It only showed up on a
 * migration-by-migration read.
 *
 * Runs against `config.database` - the same connection `bun run migrate`
 * targets - rather than an in-memory stand-in, unlike `base.repository.
 * test.ts`: a foreign key is exactly the kind of thing that only exists once
 * a real Postgres has been asked to enforce it, and there is nothing sqlite
 * could tell this test. Skips outright rather than failing when nothing
 * answers - CI doesn't provision Postgres (see `.github/workflows/test.
 * yml`), so this only ever actually runs against a migrated dev database,
 * which is where it is useful: after `bun run migrate`, before trusting the
 * schema it produced.
 */
const EXPECTED_FOREIGN_KEYS = [
    { table: "bans", column: "moderator", refTable: "users", refColumn: "id" },
    { table: "bans", column: "player", refTable: "users", refColumn: "id" },
    { table: "bans", column: "revokedBy", refTable: "users", refColumn: "id" },
    { table: "sessions", column: "userId", refTable: "users", refColumn: "id" },
    {
        table: "tag_requests",
        column: "resolvedBy",
        refTable: "users",
        refColumn: "id",
    },
    { table: "tag_requests", column: "tag", refTable: "tags", refColumn: "id" },
    {
        table: "tag_requests",
        column: "user",
        refTable: "users",
        refColumn: "id",
    },
    { table: "tags", column: "creator", refTable: "users", refColumn: "id" },
    {
        table: "territory_seasons",
        column: "game",
        refTable: "games",
        refColumn: "id",
    },
    {
        table: "territory_seasons",
        column: "tag",
        refTable: "tags",
        refColumn: "id",
    },
    {
        table: "territory_sectors",
        column: "game",
        refTable: "games",
        refColumn: "id",
    },
    {
        table: "territory_sectors",
        column: "tag",
        refTable: "tags",
        refColumn: "id",
    },
    { table: "tags", column: "owner", refTable: "users", refColumn: "id" },
    {
        table: "user_connections",
        column: "user_id",
        refTable: "users",
        refColumn: "id",
    },
    {
        table: "user_season_stats",
        column: "game",
        refTable: "games",
        refColumn: "id",
    },
    {
        table: "user_season_stats",
        column: "tag",
        refTable: "tags",
        refColumn: "id",
    },
    {
        table: "user_season_stats",
        column: "user",
        refTable: "users",
        refColumn: "id",
    },
    { table: "user_stats", column: "user", refTable: "users", refColumn: "id" },
    { table: "users", column: "banned", refTable: "bans", refColumn: "id" },
    { table: "users", column: "tag", refTable: "tags", refColumn: "id" },
].sort(order);

function order(
    a: { table: string; column: string },
    b: { table: string; column: string },
) {
    return a.table === b.table
        ? a.column.localeCompare(b.column)
        : a.table.localeCompare(b.table);
}

let db: Kysely<Database> | null = null;

try {
    db = createDatabase(config.database, config.databasePool);
    await sql`select 1`.execute(db);
} catch {
    await db?.destroy();
    db = null;
}

afterAll(async () => {
    await db?.destroy();
});

describe.skipIf(db === null)("foreign keys declared in the migrations", () => {
    test("match exactly what every migration's up() declares", async () => {
        // `constraint_column_usage` is what resolves a FOREIGN KEY constraint
        // to the table/column it actually points at - `key_column_usage` alone
        // only has the *local* side.
        const { rows } = await sql<{
            table: string;
            column: string;
            refTable: string;
            refColumn: string;
        }>`
            select
                tc.table_name as table,
                kcu.column_name as column,
                ccu.table_name as "refTable",
                ccu.column_name as "refColumn"
            from information_schema.table_constraints tc
            join information_schema.key_column_usage kcu
                on tc.constraint_name = kcu.constraint_name
                and tc.table_schema = kcu.table_schema
            join information_schema.constraint_column_usage ccu
                on tc.constraint_name = ccu.constraint_name
                and tc.table_schema = ccu.table_schema
            where tc.constraint_type = 'FOREIGN KEY'
                and tc.table_schema = 'public'
        `.execute(db!);

        expect(rows.sort(order)).toEqual(EXPECTED_FOREIGN_KEYS);
    });
});
