import type { ColumnType } from "kysely";
// Leaf imports of pure data shapes, same carve-out `architecture.test.ts`
// grants every module's `entity.ts` - see CLAUDE.md's Imports section.
import type { MongoUser } from "@modules/users/entity";
import type { MongoBan } from "@modules/bans/entity";
import type { MongoSession } from "@modules/auth/entity";
import type {
    GameModeConfig,
    MongoGame,
    TerritoryRules,
} from "@modules/game/entity";
import type { MongoTag, MongoTagRequest } from "@modules/tags/entity";
import type {
    MongoUserSeasonStats,
    MongoUserStats,
} from "@modules/stats/entity";
import type {
    MongoTerritorySeason,
    MongoTerritorySector,
} from "@modules/territories/entity";

/**
 * The Postgres side of the schema, filled in one table per module during the
 * Mongo -> Postgres migration. Every repository is `BaseRepository<Database,
 * TB, K>`-backed now.
 *
 * Every table below is a plain alias onto its module's own `entity.ts` type
 * rather than a second, hand-duplicated interface - the two used to be kept
 * separate and drifted apart in exactly nothing, since a Postgres row and
 * the entity a repository hands back are the same shape by construction.
 * The one place this needs a second look is an enum column
 * (`UsersTable.role`, `GamesTable.status`, `TagsTable.joinMode`,
 * `TagRequestsTable.status`): the entity type has it as the real enum
 * (`UserRole`, `GameStatus`, ...), not the raw `smallint` it is in Postgres,
 * but that costs nothing - every insert already passes a real enum member
 * (grepped, confirmed), so requiring one is strictly more type-safe, not
 * less, and a plain `number`-typed value (which is genuinely what `pg`
 * hands back from a `SELECT`) is still structurally assignable wherever an
 * enum is expected, since none of these are string enums.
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
    territory_seasons: TerritorySeasonsTable;
    territory_sectors: TerritorySectorsTable;
}

/**
 * `tag`/`banned` deliberately keep their Mongo-era column names rather than
 * an `_id`-suffixed one (`tag_id`, `active_ban_id`) - nothing translates a
 * column name for the wire, so renaming either would silently rename the
 * JSON field the frontend reads. The primary key is simply `id`, matching
 * both the column and `MongoUser`'s own field - there is nothing left that
 * needs a wire-shape rewrite for it.
 */
export type UsersTable = MongoUser;

/**
 * One row per linked OAuth identity, replacing `MongoUser.connections`'
 * nested `{ [provider]: {...} }` object. No entity counterpart - this shape
 * only exists on the Postgres side. `provider` isn't a generated column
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
 * raw SQL against this table by hand later.
 */
export type BansTable = MongoBan;

/**
 * No data carries over from Mongo's `sessions` (decided with the user - it's
 * the one collection holding nothing worth a migration edge case, a 30-day
 * refresh token). `userId` keeps its camelCase for the same no-mapper
 * reasoning as everywhere else, though nothing here actually reaches the
 * wire - a session is never serialized to a response.
 */
export type SessionsTable = MongoSession;

/**
 * `modes` is `JSONB`, but **not** a plain alias onto `MongoGame.modes` -
 * `pg` does not stringify a JS array/object bound as a query parameter; it
 * serializes it as a Postgres *array* literal instead (`[]` becomes `{}`),
 * which a jsonb column then happily accepts as valid JSON - just the wrong
 * JSON, an empty *object* rather than an empty array. Confirmed the hard
 * way: this shipped as a plain alias, went unnoticed through every
 * verification this migration could do without a live Postgres connection
 * (compiled-DDL extraction, hand-written SQL), and only surfaced once a real
 * `pg` connection actually worked end-to-end - `(game.modes ?? []).filter`
 * threw because the row that came back held `{}`, not `[]`.
 * `ColumnType<GameModeConfig[], string, string>` makes the fix a type error
 * at every insert/update site instead of a silent one: `Insertable`/
 * `Updateable` require a `JSON.stringify`d string, `Selectable` still gets
 * the real array back once `pg`'s jsonb parser runs on the way out.
 *
 * One real wrinkle on the read side, unrelated to the above: `GameModeConfig`'s
 * own `Date` fields (`disabledAt`/`enabledAt`/`trialUntil`) come back from a
 * `JSON.parse` as ISO strings, not `Date` instances, same as they already
 * could out of an old Mongo document written by hand - `game/service.ts`'s
 * `timestamp()` helper exists for exactly this and is the only place any of
 * the three is ever read as a `Date`; everywhere else only checks
 * truthiness. No mapper needed for that part.
 *
 * `discordEventId` is a plain `UNIQUE` index, not the `partialFilterExpression`
 * Mongo needed - Postgres already treats `NULL <> NULL`, which is the actual
 * bug that filter was working around (every game carries an explicit `null`
 * until its event exists, so a `sparse` index still collided on the second
 * one).
 */
export type GamesTable = Omit<MongoGame, "modes" | "territoryRules"> & {
    modes: ColumnType<GameModeConfig[], string, string>;
    /* Written once, at insert: `never` on update makes re-pinning a running
     * season's rules a type error rather than a review finding. */
    territoryRules: ColumnType<TerritoryRules, string, never>;
};

/**
 * `creator`/`owner` keep their un-suffixed names, same reasoning as every
 * other FK column so far. Case-insensitive uniqueness among *live* tags only
 * is a partial index (`WHERE "disbandedAt" IS NULL`) - a disbanded tag keeps
 * its name (pixels painted under it still resolve to it), so the same name
 * can be held by one disbanded and one live tag at once, just never two live
 * ones.
 */
export type TagsTable = MongoTag;

/**
 * `user` is a reserved word in standard SQL (though not specifically in
 * Postgres) - Kysely quotes every identifier it emits regardless, so this
 * costs nothing here either.
 */
export type TagRequestsTable = MongoTagRequest;

/**
 * `achievements` is `NUMERIC`, not `bit varying` - `pg` already leaves
 * `numeric` unparsed as a decimal string by default (to dodge precision
 * loss past Number's 53 safe bits), which is exactly the shape
 * `MongoUserSeasonStats.achievements` already is, so no mapper is needed -
 * same reason `SUM(placed)`/`COUNT(*)` in `rollup()` come back as strings
 * and have to be `Number()`-converted explicitly rather than trusted as-is.
 * `behavior` is `JSONB` and, like `GamesTable.modes`, needs the
 * `ColumnType` split rather than a plain alias - `pg` does not stringify a
 * bound object parameter for a jsonb column, see `GamesTable`'s own note
 * for the mechanism and how this was actually found. `user`/`game`/`tag`
 * all keep their un-suffixed names, same reasoning as every other FK column
 * in this file.
 */
export type UserSeasonStatsTable = Omit<MongoUserSeasonStats, "behavior"> & {
    behavior: ColumnType<
        MongoUserSeasonStats["behavior"],
        string | null,
        string | null
    >;
};

/**
 * `user` is this table's own primary key, not a locally-minted snowflake -
 * the one table so far where the un-suffixed-FK-naming rule reaches the
 * primary key itself, since there is nothing else for this row to be keyed
 * on. See `MongoUserStats`'s own doc comment.
 */
export type UserStatsTable = MongoUserStats;

/**
 * `score` is `double precision`, which `pg` hands back as a JS number - unlike
 * `numeric`, it is not a decimal string, and nothing here needs more than a
 * double's precision for a sum of square roots.
 */
export type TerritorySeasonsTable = MongoTerritorySeason;

export type TerritorySectorsTable = MongoTerritorySector;
