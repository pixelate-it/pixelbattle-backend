import { MongoBaseRepository } from "@core/database";
import type { Collection, IndexDescription } from "mongodb";
import { GameStatus, type MongoGame } from "./entity";

const DISCORD_EVENT_INDEX = "discordEventId_1";

export class GameRepository extends MongoBaseRepository<MongoGame> {
    protected constructor(collection: Collection<MongoGame>) {
        // Only "_id" is cached: season names repeat across games, so "name"
        // can't safely back a single-entry secondary-key cache lookup.
        super(collection, ["_id"]);
    }

    static async init(collection: Collection<MongoGame>) {
        await collection.createIndexes([
            { key: { status: 1, startsAt: 1 } },
            { key: { startsAt: -1 } },
            // Backs findLastEnded's "most recently finished season" sort.
            { key: { status: 1, endedAt: -1, startsAt: -1 } },
        ]);

        /* Indexes only games that actually have an event.
         *
         * `sparse: true` is NOT enough here and was a real bug: sparse only
         * skips documents where the field is *absent*, but every game carries
         * an explicit `discordEventId: null` until its event is created - so
         * the second such game collided on null and could not be inserted. */
        const discordEvent: IndexDescription = {
            key: { discordEventId: 1 },
            name: DISCORD_EVENT_INDEX,
            unique: true,
            partialFilterExpression: { discordEventId: { $type: "string" } },
        };

        try {
            await collection.createIndexes([discordEvent]);
        } catch (err) {
            const code = (err as { code?: number }).code;

            // Mongo refuses to redefine an existing index, so a database that
            // already has the old sparse one needs it replaced rather than
            // amended. 85/86 are IndexOptionsConflict/IndexKeySpecsConflict.
            if (code !== 85 && code !== 86) throw err;

            await collection.dropIndex(DISCORD_EVENT_INDEX);
            await collection.createIndexes([discordEvent]);
        }

        return new GameRepository(collection);
    }

    /** The live game, if any. */
    async findRunning() {
        return this.collection.findOne({ status: GameStatus.Running });
    }

    /**
     * The game whose canvas should be on screen when nothing is running.
     *
     * Ordered by when seasons actually *finished*, not when they were
     * scheduled to begin - a long season that started first can easily end
     * last. `startsAt` only breaks ties, which is what migrated documents
     * (no `endedAt`) fall back to.
     */
    async findLastEnded() {
        return this.collection.findOne(
            { status: GameStatus.Ended },
            { sort: { endedAt: -1, startsAt: -1 } },
        );
    }

    /** Announced games that have not started yet, soonest first. */
    async findUpcoming(limit = 25) {
        return this.collection
            .find({ status: GameStatus.Scheduled })
            .sort({ startsAt: 1 })
            .limit(limit)
            .toArray();
    }

    /** Scheduled games whose start time has arrived, soonest first. */
    async findDue(now: Date) {
        return this.collection
            .find({ status: GameStatus.Scheduled, startsAt: { $lte: now } })
            .sort({ startsAt: 1 })
            .toArray();
    }

    /** Games whose Discord event still needs to be pushed. */
    async findMissingDiscordEvent() {
        return this.collection
            .find({
                status: { $in: [GameStatus.Scheduled, GameStatus.Running] },
                discordEventId: null,
            })
            .toArray();
    }

    /** Documents predating the scheduling fields, for the boot migration. */
    async findUnmigrated() {
        return this.collection
            .find({ status: { $exists: false } } as object)
            .toArray();
    }

    /**
     * The next finished season whose stats still need aggregating.
     *
     * `staleBefore` reclaims a run that died partway: the claim is stamped
     * before the work starts, so without this a crash would strand the season.
     */
    async findPendingStats(staleBefore: Date) {
        return this.collection
            .find({
                status: GameStatus.Ended,
                statsComputedAt: null,
                $or: [
                    { statsStartedAt: null },
                    { statsStartedAt: { $lt: staleBefore } },
                ],
            } as object)
            .sort({ endedAt: 1 })
            .limit(1)
            .toArray();
    }

    /**
     * Claims a game for aggregation, conditionally.
     *
     * Same idiom as `GameService.start()`: the filter re-asserts everything
     * `findPendingStats` matched on, so two processes cannot both take it.
     * Null means someone else won.
     */
    async claimStats(_id: bigint, staleBefore: Date) {
        return this.updateOne(
            {
                _id,
                statsComputedAt: null,
                $or: [
                    { statsStartedAt: null },
                    { statsStartedAt: { $lt: staleBefore } },
                ],
            } as object,
            { $set: { statsStartedAt: new Date() } } as object,
        );
    }

    /**
     * Fills in per-season settings added after a document was written.
     *
     * `findUnmigrated` only matches documents from before the lifecycle work,
     * so anything already migrated would never gain a field added later. This
     * is the catch-up for those, and is a no-op once it has run.
     */
    async backfillSettings() {
        const [tags, stats, origin, modes] = await Promise.all([
            this.collection.updateMany(
                { tagsEnabled: { $exists: false } } as object,
                // Seasons predating the toggle all ran with attribution on.
                { $set: { tagsEnabled: true } } as object,
            ),
            this.collection.updateMany(
                { statsComputedAt: { $exists: false } } as object,
                /* Left pending rather than marked done: a season whose
                 * recording is still on disk is worth aggregating, and the job
                 * marks the ones that aren't. */
                {
                    $set: {
                        statsComputedAt: null,
                        statsStartedAt: null,
                        statsError: null,
                    },
                } as object,
            ),
            this.collection.updateMany(
                { minX: { $exists: false } } as object,
                /* Zero is not a guess: a season that predates the field was
                 * played on a canvas whose corner is where it started, since
                 * nothing before this could express one that had moved. The
                 * retired `originX`/`originY` are left where they lie - they
                 * are read by nothing now, and rewriting history to a sign
                 * convention it never used would be the more confusing
                 * artefact of the two. */
                { $set: { minX: 0, minY: 0 } } as object,
            ),
            this.collection.updateMany(
                { modes: { $exists: false } } as object,
                // Every season that predates the field ran without modes.
                { $set: { modes: [] } } as object,
            ),
        ]);

        return (
            tags.modifiedCount +
            stats.modifiedCount +
            origin.modifiedCount +
            modes.modifiedCount
        );
    }
}
