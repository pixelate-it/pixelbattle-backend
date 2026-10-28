import { BaseRepository } from "@core/database";
import type { Database } from "@core/database/schema";
import type { Kysely } from "kysely";
import { GameStatus } from "./entity";

export class GameRepository extends BaseRepository<Database, "games", "id"> {
    protected constructor(db: Kysely<Database>) {
        // Only "id" is cached: season names repeat across games, so "name"
        // can't safely back a single-entry secondary-key cache lookup.
        super(db, "games", ["id"]);
    }

    static init(db: Kysely<Database>) {
        return new GameRepository(db);
    }

    /** The live game, if any. */
    async findRunning() {
        return this.findOne({ status: GameStatus.Running });
    }

    /**
     * The game whose canvas should be on screen when nothing is running.
     *
     * Ordered by when seasons actually *finished*, not when they were
     * scheduled to begin - a long season that started first can easily end
     * last. `startsAt` only breaks ties, which is what migrated documents
     * (no `endedAt`) fall back to - behind every season that has one, hence
     * `nulls last`: Postgres sorts a null `desc` first, so a migrated season
     * used to win over the one that actually finished last.
     */
    async findLastEnded() {
        const game = await this.db
            .selectFrom("games")
            .selectAll()
            .where("status", "=", GameStatus.Ended)
            .orderBy("endedAt", (ob) => ob.desc().nullsLast())
            .orderBy("startsAt", "desc")
            .limit(1)
            .executeTakeFirst();

        return game ?? null;
    }

    /** Announced games that have not started yet, soonest first. */
    async findUpcoming(limit = 25) {
        return this.findMany(
            { status: GameStatus.Scheduled },
            { orderBy: ["startsAt", "asc"], limit },
        );
    }

    /** Scheduled games whose start time has arrived, soonest first. */
    async findDue(now: Date) {
        return this.findMany(
            (eb) =>
                eb.and([
                    eb("status", "=", GameStatus.Scheduled),
                    eb("startsAt", "<=", now),
                ]),
            { orderBy: ["startsAt", "asc"] },
        );
    }

    /** Games whose Discord event still needs to be pushed. */
    async findMissingDiscordEvent() {
        return this.findMany((eb) =>
            eb.and([
                eb("status", "in", [GameStatus.Scheduled, GameStatus.Running]),
                eb("discordEventId", "is", null),
            ]),
        );
    }

    /** Cancelled games whose Discord event was never deleted. */
    async findCancelledWithDiscordEvent() {
        return this.findMany((eb) =>
            eb.and([
                eb("status", "=", GameStatus.Cancelled),
                eb("discordEventId", "is not", null),
            ]),
        );
    }

    /**
     * The next finished season whose stats still need aggregating.
     *
     * `staleBefore` reclaims a run that died partway: the claim is stamped
     * before the work starts, so without this a crash would strand the season.
     */
    async findPendingStats(staleBefore: Date) {
        return this.findMany(
            (eb) =>
                eb.and([
                    eb("status", "=", GameStatus.Ended),
                    eb("statsComputedAt", "is", null),
                    eb.or([
                        eb("statsStartedAt", "is", null),
                        eb("statsStartedAt", "<", staleBefore),
                    ]),
                ]),
            { orderBy: ["endedAt", "asc"], limit: 1 },
        );
    }

    /**
     * Claims a game for aggregation, conditionally.
     *
     * Same idiom as `GameService.start()`: the filter re-asserts everything
     * `findPendingStats` matched on, so two processes cannot both take it.
     * Null means someone else won.
     */
    async claimStats(id: bigint, staleBefore: Date) {
        return this.updateOne(
            (eb) =>
                eb.and([
                    eb("id", "=", id),
                    eb("statsComputedAt", "is", null),
                    eb.or([
                        eb("statsStartedAt", "is", null),
                        eb("statsStartedAt", "<", staleBefore),
                    ]),
                ]),
            { statsStartedAt: new Date() },
        );
    }
}
