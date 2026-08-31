/**
 * One-off Mongo -> Postgres data migration (Phase 3 of the migration plan).
 * Run by hand, not part of the app:
 *
 *   MONGO_SOURCE_URL=... POSTGRES_TARGET_URL=... bun run scripts/migrate-to-postgres.ts [--apply]
 *
 * Without `--apply` this only reads, normalizes and validates - nothing is
 * written, and the row counts it would write are printed. `sessions` is
 * deliberately not read at all (decided with the user - the one collection
 * holding nothing worth a migration edge case).
 *
 * Deliberately not read from `config.database`/`config.postgres` - those are
 * this deployment's real connection strings, and a script that defaults to
 * them is one accidental invocation away from writing into the wrong
 * database. The caller has to name both explicitly every time.
 *
 * Circular FK note: `users.tag -> tags(id)` and `users.banned -> bans(id)`
 * are back-references onto tables this same pass creates, and `tags.owner`/
 * `tags.creator` and `bans.player`/`bans.moderator` need `users` to exist
 * first - so `users` is written twice: once with both back-references null,
 * then patched once `tags` and `bans` exist.
 *
 * Legacy `games` shape: a document with no `status` field predates the
 * whole scheduling/tags/stats system (`ended: boolean` instead) - the same
 * condition `GameRepository.findUnmigrated()` used to catch at boot, before
 * that boot-time normalization was deleted as dead code once every
 * Postgres-side table could no longer contain such a row. It can still
 * appear in *Mongo*, which this script reads from, so the normalization is
 * reproduced here instead - see `migrateLegacyGame` below, ported from the
 * deleted `GameService.migrate()` (git history, pre-Postgres-migration) with
 * one deliberate change: `startsAt`/`startedAt` use `createdAt(id)` rather
 * than the boot-time `new Date()` the live code had to fall back to - a
 * one-off script run today can do better than "now" for a season that
 * started years ago.
 */
import { MongoClient, type Document } from "mongodb";
import { chunk } from "es-toolkit";
import { createDatabase } from "@core/database/connection";
import {
    GameStatus,
    type GameModeConfig,
    type MongoGame,
} from "@modules/game/entity";
import type { MongoUser, UserAuth, UserAuthKey } from "@modules/users/entity";
import type { MongoBan } from "@modules/bans/entity";
import type { MongoTag, MongoTagRequest } from "@modules/tags/entity";
import { normalizeAchievements } from "@modules/stats";
import type {
    MongoUserSeasonStats,
    MongoUserStats,
} from "@modules/stats/entity";
import { createdAt } from "@utils";

const MONGO_URL = process.env.MONGO_SOURCE_URL;
const POSTGRES_URL = process.env.POSTGRES_TARGET_URL;
const APPLY = process.argv.includes("--apply");
const BATCH = 500;

if (!MONGO_URL || !POSTGRES_URL) {
    console.error(
        "Set MONGO_SOURCE_URL and POSTGRES_TARGET_URL - see this file's header for why they aren't read from config.",
    );
    process.exit(1);
}

const mongo = new MongoClient(MONGO_URL, { useBigInt64: true });
await mongo.connect();
const source = mongo.db();
const pg = createDatabase(POSTGRES_URL);

const PROVIDERS: UserAuthKey[] = ["discord", "google", "twitch", "github"];

/** Missing collections read as empty rather than erroring - not every
 * database this runs against has reached every feature yet (this one, for
 * instance, predates tags and stats entirely). */
async function readAll<T extends Document>(name: string): Promise<T[]> {
    const exists = await source.listCollections({ name }).toArray();
    if (!exists.length) return [];
    return source.collection<T>(name).find({}).toArray() as unknown as Promise<
        T[]
    >;
}

/**
 * Every raw Mongo document still carries `_id` - the `_id` -> `id` (or, for
 * `user_stats`, `_id` -> `user`) rename earlier in the migration plan only
 * ever renamed the *application-side* entity field once a repository moved
 * onto Postgres; it never touched what's actually on the wire in Mongo,
 * which nothing has read since. Reusing `MongoUser`/`MongoGame`/etc.
 * (post-rename) as the *read* type here was the bug this comment replaces:
 * `.id` on a document that only has `._id` is `undefined`, silently, since
 * TypeScript trusts a generic type parameter over what's actually returned.
 */
const rawUsers = (
    await readAll<
        Omit<MongoUser, "id"> & { _id: bigint; connections?: UserAuth }
    >("users")
).map(({ _id, ...rest }) => ({ id: _id, ...rest }));
const rawBans = (
    await readAll<Omit<MongoBan, "id"> & { _id: bigint }>("bans")
).map(({ _id, ...rest }) => ({ id: _id, ...rest }));
/* `status` made optional here (rather than reusing `MongoGame` as-is) so
 * `!("status" in g)` below actually narrows - TS treats the negative branch
 * of an `in` check as unreachable when the property is declared required. */
const rawGames = (
    await readAll<
        Omit<MongoGame, "id" | "status"> & {
            _id: bigint;
            status?: GameStatus;
            ended?: boolean;
        }
    >("games")
).map(({ _id, ...rest }) => ({ id: _id, ...rest }));
const rawTags = (
    await readAll<Omit<MongoTag, "id"> & { _id: bigint }>("tags")
).map(({ _id, ...rest }) => ({ id: _id, ...rest }));
const rawTagRequests = (
    await readAll<Omit<MongoTagRequest, "id"> & { _id: bigint }>("tag_requests")
).map(({ _id, ...rest }) => ({ id: _id, ...rest }));
const rawSeasonStats = (
    await readAll<
        Omit<MongoUserSeasonStats, "id"> & {
            _id: bigint;
            achievements?: string | number | null;
        }
    >("user_season_stats")
).map(({ _id, ...rest }) => ({ id: _id, ...rest }));
// `_id` here is the user themselves, not a generated id - see
// UserStatsTable's own note in core/database/schema.ts.
const rawUserStats = (
    await readAll<
        Omit<MongoUserStats, "user"> & {
            _id: bigint;
            achievements?: string | number | null;
        }
    >("user_stats")
).map(({ _id, ...rest }) => ({ user: _id, ...rest }));

console.log("source counts:", {
    users: rawUsers.length,
    bans: rawBans.length,
    games: rawGames.length,
    tags: rawTags.length,
    tagRequests: rawTagRequests.length,
    seasonStats: rawSeasonStats.length,
    userStats: rawUserStats.length,
});

function migrateLegacyGame(
    game: Omit<MongoGame, "status"> & { ended?: boolean },
    isRunning: boolean,
): MongoGame {
    const startsAt = createdAt(game.id);

    return {
        id: game.id,
        name: game.name,
        cooldown: game.cooldown,
        width: game.width,
        height: game.height,
        status: isRunning ? GameStatus.Running : GameStatus.Ended,
        minX: 0,
        minY: 0,
        startsAt,
        endsAt: null,
        startedAt: startsAt,
        // Deliberately null, not "now": nobody knows when these actually
        // ended, and stamping today would out-rank a real season in
        // findLastEnded's endedAt-descending sort.
        endedAt: null,
        // Tags per season did not exist yet; these all ran with attribution on.
        tagsEnabled: true,
        modes: [] as GameModeConfig[],
        // Their recordings are long gone - marked done rather than retried
        // forever by the stats job.
        statsComputedAt: new Date(),
        statsStartedAt: null,
        statsError: "no_recording",
        recording: null,
        discordEventId: null,
    };
}

const legacyGames = rawGames.filter((g) => !("status" in g));

// At most one may become Running; ties (no real signal to break them on
// beyond insertion order) go to whichever sorts last by id.
const runningLegacyId = legacyGames
    .filter((g) => !g.ended)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .at(-1)?.id;

const games: MongoGame[] = rawGames.map((g) =>
    "status" in g
        ? (g as MongoGame)
        : migrateLegacyGame(g, g.id === runningLegacyId),
);

if (legacyGames.length) {
    console.log(
        `${legacyGames.length} legacy (pre-scheduling) game document(s) normalized:`,
        legacyGames.map((g) => ({
            id: g.id.toString(),
            name: g.name,
            ended: g.ended,
        })),
    );
}

// --- validate: every reference the Postgres schema declares as an FK,
// checked up front. Mongo enforced none of them, so this is the only place
// a dangling one gets caught before it becomes a constraint violation
// mid-write - reported, not silently dropped or nulled. ---

const userIds = new Set(rawUsers.map((u) => u.id));
const tagIds = new Set(rawTags.map((t) => t.id));
const banIds = new Set(rawBans.map((b) => b.id));
const gameIds = new Set(games.map((g) => g.id));

const problems: string[] = [];

for (const u of rawUsers) {
    if (u.tag != null && !tagIds.has(u.tag))
        problems.push(`users(${u.id}).tag=${u.tag} not in tags`);
    if (u.banned != null && !banIds.has(u.banned))
        problems.push(`users(${u.id}).banned=${u.banned} not in bans`);
}
for (const b of rawBans) {
    if (!userIds.has(b.player))
        problems.push(`bans(${b.id}).player=${b.player} not in users`);
    if (!userIds.has(b.moderator))
        problems.push(`bans(${b.id}).moderator=${b.moderator} not in users`);
    if (b.revokedBy != null && !userIds.has(b.revokedBy))
        problems.push(`bans(${b.id}).revokedBy=${b.revokedBy} not in users`);
}
for (const t of rawTags) {
    if (!userIds.has(t.creator))
        problems.push(`tags(${t.id}).creator=${t.creator} not in users`);
    if (!userIds.has(t.owner))
        problems.push(`tags(${t.id}).owner=${t.owner} not in users`);
}
for (const r of rawTagRequests) {
    if (!tagIds.has(r.tag))
        problems.push(`tag_requests(${r.id}).tag=${r.tag} not in tags`);
    if (!userIds.has(r.user))
        problems.push(`tag_requests(${r.id}).user=${r.user} not in users`);
    if (r.resolvedBy != null && !userIds.has(r.resolvedBy))
        problems.push(
            `tag_requests(${r.id}).resolvedBy=${r.resolvedBy} not in users`,
        );
}
for (const s of rawSeasonStats) {
    if (!userIds.has(s.user))
        problems.push(`user_season_stats(${s.id}).user=${s.user} not in users`);
    if (!gameIds.has(s.game))
        problems.push(`user_season_stats(${s.id}).game=${s.game} not in games`);
    if (s.tag != null && !tagIds.has(s.tag))
        problems.push(`user_season_stats(${s.id}).tag=${s.tag} not in tags`);
}
for (const s of rawUserStats) {
    if (!userIds.has(s.user))
        problems.push(`user_stats.user=${s.user} not in users`);
}

if (problems.length) {
    console.error(
        `${problems.length} dangling reference(s) found - aborting without writing anything:`,
    );
    for (const p of problems.slice(0, 50)) console.error("  " + p);
    if (problems.length > 50)
        console.error(`  ... and ${problems.length - 50} more`);

    await mongo.close();
    await pg.destroy();
    process.exit(1);
}

console.log("no dangling references found");

if (!APPLY) {
    console.log("dry run only (pass --apply to write) - stopping here");
    await mongo.close();
    await pg.destroy();
    process.exit(0);
}

// --- write, in dependency order ---

for (const batch of chunk(rawUsers, BATCH)) {
    await pg
        .insertInto("users")
        .values(
            batch.map((u) => ({
                id: u.id,
                username: u.username,
                // Back-references, patched in once tags/bans exist below.
                tag: null,
                role: u.role,
                badges: u.badges,
                avatar: u.avatar,
                banned: null,
            })),
        )
        .execute();
}

const connections = rawUsers.flatMap((u) =>
    PROVIDERS.filter((p) => u.connections?.[p]).map((p) => {
        const info = u.connections![p]!;
        return {
            user_id: u.id,
            provider: p,
            external_id: info.id,
            username: info.username,
            visible: info.visible,
        };
    }),
);
for (const batch of chunk(connections, BATCH)) {
    await pg.insertInto("user_connections").values(batch).execute();
}

for (const batch of chunk(rawTags, BATCH)) {
    await pg.insertInto("tags").values(batch).execute();
}

for (const batch of chunk(rawBans, BATCH)) {
    await pg
        .insertInto("bans")
        .values(
            batch.map((b) => ({
                ...b,
                revokedAt: b.revokedAt ?? null,
                revokedBy: b.revokedBy ?? null,
            })),
        )
        .execute();
}

for (const batch of chunk(games, BATCH)) {
    await pg
        .insertInto("games")
        .values(batch.map((g) => ({ ...g, modes: JSON.stringify(g.modes) })))
        .execute();
}

for (const batch of chunk(rawTagRequests, BATCH)) {
    await pg.insertInto("tag_requests").values(batch).execute();
}

for (const batch of chunk(rawSeasonStats, BATCH)) {
    await pg
        .insertInto("user_season_stats")
        .values(
            batch.map((s) => ({
                ...s,
                achievements: normalizeAchievements(s.achievements),
                behavior: s.behavior ? JSON.stringify(s.behavior) : null,
            })),
        )
        .execute();
}

for (const batch of chunk(rawUserStats, BATCH)) {
    await pg
        .insertInto("user_stats")
        .values(
            batch.map((s) => ({
                ...s,
                achievements: normalizeAchievements(s.achievements),
            })),
        )
        .execute();
}

// Back-references, now that their targets exist.
const withTagOrBan = rawUsers.filter((u) => u.tag != null || u.banned != null);
for (const u of withTagOrBan) {
    await pg
        .updateTable("users")
        .set({ tag: u.tag, banned: u.banned })
        .where("id", "=", u.id)
        .execute();
}

console.log("done", {
    users: rawUsers.length,
    userConnections: connections.length,
    tags: rawTags.length,
    bans: rawBans.length,
    games: games.length,
    tagRequests: rawTagRequests.length,
    seasonStats: rawSeasonStats.length,
    userStats: rawUserStats.length,
    backfilledReferences: withTagOrBan.length,
});

await mongo.close();
await pg.destroy();
