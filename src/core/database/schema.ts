import type { ColumnType } from "kysely";
// Leaf imports of pure data shapes, same carve-out `architecture.test.ts`
// grants every module's `entity.ts` - see CLAUDE.md's Imports section.
import type { GameModeConfig } from "@modules/game/entity";
import type { MongoUserSeasonStats } from "@modules/stats/entity";

/**
 * The Postgres side of the schema. Every repository is `BaseRepository<
 * Database, TB, K>`-backed now (`stats` was the last one still on Mongo) -
 * `core/app/repository.ts` keeps a `MongoClient` connected regardless, since
 * removing it is Phase 3 of the migration plan, gated on the one-off
 * data-migration script.
 */
export interface Database {
    users: UsersTable;
    user_connections: UserConnectionsTable;
    bans: BansTable;
    sessions: SessionsTable;
    games: GamesTable;
    tags: TagsTable;
    tag_requests: TagRequestsTable;
    user_season_stats: UserSeasonStatsTable;
    user_stats: UserStatsTable;
}

/**
 * `tag`/`banned` deliberately keep their Mongo-era column names rather than
 * an `_id`-suffixed one (`tag_id`, `active_ban_id`) - unlike the primary key,
 * nothing translates a column name for the wire, so renaming either would
 * silently rename the JSON field the frontend reads. `id` is the one
 * exception: `core/app/hooks.ts`'s `normalize()` already rewrites `_id` ->
 * `id` for every response, so this table can use `id` as both its column
 * name and `MongoUser`'s field name for free.
 */
export interface UsersTable {
    id: bigint;
    username: string;
    tag: bigint | null;
    role: number;
    badges: number;
    avatar: string | null;
    banned: bigint | null;
}

/**
 * One row per linked OAuth identity, replacing `MongoUser.connections`'
 * nested `{ [provider]: {...} }` object. `provider` isn't a generated column
 * type here (`ColumnType` isn't needed) because every insert always sets it -
 * see `UserConnectionsTable`'s counterpart in the migration for the actual
 * `CHECK` that bounds it to `UserAuthKey`.
 */
export interface UserConnectionsTable {
    user_id: bigint;
    provider: string;
    external_id: string;
    username: string;
    visible: ColumnType<boolean, boolean | undefined, boolean>;
}

/**
 * Same reasoning as `UsersTable.tag`/`.banned`: no `_id` suffix on
 * `moderator`/`player`, since nothing rewrites a column name for the wire.
 * `revokedAt`/`revokedBy` keep `MongoBan`'s exact camelCase too, for the
 * same reason, even though that means the columns need quoting - Kysely
 * quotes every identifier it emits, so this only matters if someone writes
 * raw SQL against this table by hand later. Both were also promoted from
 * optional (`revokedAt?:`) to always-present-but-nullable: the
 * optional/`$exists`-vs-null distinction Mongo drew was never meaningful
 * here, "not revoked" is just `revokedAt IS NULL` now.
 */
export interface BansTable {
    id: bigint;
    moderator: bigint;
    player: bigint;
    reason: string | null;
    until: Date | null;
    revokedAt: Date | null;
    revokedBy: bigint | null;
}

/**
 * No data carries over from Mongo's `sessions` (decided with the user - it's
 * the one collection holding nothing worth a migration edge case, a 30-day
 * refresh token). `userId` keeps its camelCase for the same no-mapper
 * reasoning as everywhere else, though nothing here actually reaches the
 * wire - a session is never serialized to a response.
 */
export interface SessionsTable {
    id: bigint;
    token: string;
    userId: bigint;
    ua: string | null;
    ip: string | null;
    lastUsed: Date;
}

/**
 * `modes` is `JSONB` - `pg` stringifies a plain array/object automatically
 * when it's bound as a query parameter and parses it back on the way out, so
 * no `ColumnType`/insert-vs-select split is needed, the same as any other
 * column here. One real wrinkle: `GameModeConfig`'s own `Date` fields
 * (`disabledAt`/`enabledAt`/`trialUntil`) come back from a `JSON.parse` as
 * ISO strings, not `Date` instances, same as they already could out of an
 * old Mongo document written by hand - `game/service.ts`'s `timestamp()`
 * helper exists for exactly this and is the only place any of the three is
 * ever read as a `Date`; everywhere else only checks truthiness. No mapper
 * needed.
 *
 * `discordEventId` is a plain `UNIQUE` index, not the `partialFilterExpression`
 * Mongo needed - Postgres already treats `NULL <> NULL`, which is the actual
 * bug that filter was working around (every game carries an explicit `null`
 * until its event exists, so a `sparse` index still collided on the second
 * one).
 */
export interface GamesTable {
    id: bigint;
    name: string;
    status: number;
    cooldown: number;
    width: number;
    height: number;
    minX: number;
    minY: number;
    startsAt: Date;
    endsAt: Date | null;
    startedAt: Date | null;
    endedAt: Date | null;
    tagsEnabled: boolean;
    modes: GameModeConfig[];
    statsComputedAt: Date | null;
    statsStartedAt: Date | null;
    statsError: string | null;
    recording: string | null;
    discordEventId: string | null;
}

/**
 * `creator`/`owner` keep their un-suffixed names, same reasoning as every
 * other FK column so far. Case-insensitive uniqueness among *live* tags only
 * is a partial index (`WHERE "disbandedAt" IS NULL`) - a disbanded tag keeps
 * its name (pixels painted under it still resolve to it), so the same name
 * can be held by one disbanded and one live tag at once, just never two live
 * ones.
 */
export interface TagsTable {
    id: bigint;
    name: string;
    creator: bigint;
    owner: bigint;
    joinMode: number;
    color: string | null;
    memberCount: number;
    disbandedAt: Date | null;
}

/**
 * `user` is a reserved word in standard SQL (though not specifically in
 * Postgres) - Kysely quotes every identifier it emits regardless, so this
 * costs nothing here either.
 */
export interface TagRequestsTable {
    id: bigint;
    tag: bigint;
    user: bigint;
    status: number;
    resolvedAt: Date | null;
    resolvedBy: bigint | null;
}

/**
 * `achievements` is `NUMERIC`, not `bit varying` - `pg` already leaves
 * `numeric` unparsed as a decimal string by default (to dodge precision
 * loss past Number's 53 safe bits), which is exactly the shape
 * `MongoUserSeasonStats.achievements` already is, so no mapper is needed -
 * same reason `SUM(placed)`/`COUNT(*)` in `rollup()` come back as strings
 * and have to be `Number()`-converted explicitly rather than trusted as-is.
 * `behavior` is `JSONB`, nullable rather than optional now that it round-trips
 * through a real column - absent only described rows aggregated before this
 * shipped; `pg` hands a `JSONB` column back already parsed, same as
 * `GamesTable.modes`. `user`/`game`/`tag` all keep their un-suffixed names,
 * same reasoning as every other FK column in this file.
 */
export interface UserSeasonStatsTable {
    id: bigint;
    user: bigint;
    game: bigint;
    placed: number;
    survived: number;
    firstAt: Date;
    lastAt: Date;
    tag: bigint | null;
    rank: number;
    achievements: string;
    behavior: MongoUserSeasonStats["behavior"];
}

/**
 * `user` is this table's own primary key, not a locally-minted snowflake -
 * the one table so far where the un-suffixed-FK-naming rule reaches the
 * primary key itself, since there is nothing else for this row to be keyed
 * on. See `MongoUserStats`'s own doc comment.
 */
export interface UserStatsTable {
    user: bigint;
    placed: number;
    survived: number;
    seasons: number;
    achievements: string;
}
