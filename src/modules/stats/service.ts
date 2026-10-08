import { access } from "fs/promises";
import type { FastifyInstance } from "fastify";
import { config } from "@core/config";
import { isTransientDatabaseError } from "@core/database";
import { readRecordingEvents, recordingPath } from "@modules/canvas";
import type { CanvasService } from "@modules/canvas";
import { GameStatus, type MongoGame } from "@modules/game";
import { lifetimeAchievements, seasonAchievements } from "./achievements";
import {
    aggregateSeason,
    colorEntropy,
    stdDev,
    trajectoryCorrelation,
} from "./aggregate";
import { LiveStats } from "./live";

/**
 * Turns finished seasons into per-player rows and lifetime totals.
 *
 * Runs on its own timer rather than inside `GameService.tick()`: a replay is
 * seconds of CPU, and the tick's re-entrancy flag is held for its whole body -
 * hanging this off it would delay season starts and the Discord reconcile by
 * however long the aggregation took.
 */
export class StatsService {
    private interval?: Timer;
    private running = false;
    private stopped = false;

    public readonly live = new LiveStats();

    private constructor(private readonly app: FastifyInstance) {}

    static create(app: FastifyInstance) {
        const service = new StatsService(app);

        service.interval = setInterval(
            () => void service.guard(),
            config.stats.pollMs,
        );

        // Don't make boot wait on it.
        void service.guard();
        void service.seedLive();

        return service;
    }

    public destroy() {
        this.stopped = true;
        clearInterval(this.interval);
    }

    /**
     * Swallows and logs, because Bun treats an unhandled rejection as fatal
     * and this is called from an interval with nobody to catch it.
     */
    private async guard() {
        if (this.running || this.stopped) return;
        this.running = true;

        try {
            await this.runPending();
        } catch (err) {
            this.app.log.error({ err }, "stats.job_failed");
        } finally {
            this.running = false;
        }
    }

    /** Restores the running season's placement counts after a restart. */
    private async seedLive() {
        const game = this.app.game;

        if (game.status !== GameStatus.Running) return;

        /* The recording service knows which file is actually being appended
         * to; the game document only holds what was stamped when the season
         * started, and a migrated season has null there while its recording
         * sits happily on disk. Prefer the live handle, fall back to the
         * document. */
        const recording = this.app.canvas.recording;
        const filename = recording?.filename ?? game.recording;

        if (!filename) return;

        /* Read in the same turn `seed()` resets the live counters - see its
         * `end`. Only meaningful for the file actually being appended to. */
        const end =
            recording?.filename === filename ? recording.length : undefined;

        try {
            await this.live.seed(game.id, filename, this.app.canvas, end);

            this.app.log.info(
                { game: game.id.toString() },
                "stats.live_seeded",
            );
        } catch (err) {
            // Counts start from zero for this session - degraded, not broken.
            this.app.log.error({ err }, "stats.live_seed_failed");
        }
    }

    /** Called by the game service when a new season starts. */
    public onSeasonStart(game: MongoGame) {
        /* The corner as well as the size. `reset`'s `minX`/`minY` are positional
         * and default to 0, so passing three of five arguments silently anchored
         * the heat map at the origin while `GameService.start()` had just reset
         * the canvas to `game.minX`/`minY` - which `POST /game` accepts anywhere
         * in [-4096, 4096], and which a previous season's expansion leaves
         * non-zero. `Heatmap.record` then subtracts the wrong corner: every
         * negative x fails its bounds check and is dropped, and every other one
         * lands |minX| columns off. It stayed wrong until the season's first
         * expansion happened to call `onCanvasResize`, which does pass all four. */
        this.live.reset(
            game.id,
            game.width,
            game.height,
            game.minX ?? 0,
            game.minY ?? 0,
        );
    }

    /** Called after a resize, so the heat keeps its pre-growth history. */
    public onCanvasResize(canvas: CanvasService) {
        this.live.heat.resize(
            canvas.width,
            canvas.height,
            canvas.minX,
            canvas.minY,
        );
    }

    /**
     * Aggregates one pending season, if there is one.
     *
     * Deliberately one per tick: a replay is expensive, and there is never a
     * backlog in normal operation.
     */
    public async runPending() {
        const staleBefore = new Date(Date.now() - config.stats.staleClaimMs);

        const [game] =
            await this.app.repository.games.findPendingStats(staleBefore);
        if (!game) return;

        /* Claim conditionally before doing any work - two processes polling
         * the same database must not both replay the same season. */
        const claimed = await this.app.repository.games.claimStats(
            game.id,
            staleBefore,
        );

        if (!claimed) {
            this.app.log.debug(
                { game: game.id.toString() },
                "stats.claim_lost",
            );
            return;
        }

        try {
            await this.aggregate(claimed);
            this.failures.delete(claimed.id);
            this.transientFailures.delete(claimed.id);
        } catch (err) {
            /* Only a missing recording used to be given up on. Any other
             * failure left the claim to go stale and the same season - always
             * the oldest pending one - was retried every `staleClaimMs`
             * forever, holding back every season that ended after it. A
             * failure that repeats this often is not transient.
             *
             * Unless it says it is: a database that is down or timing out
             * fails every attempt the same way, and counting those abandoned
             * the season - its stats and achievements lost for good - over an
             * outage. The claim goes stale and it is retried once the database
             * is back; the seasons behind it wait, which they would anyway.
             *
             * Not forever, though. A statement timeout (57014) is on the
             * transient list, and with every pooled connection carrying one
             * a statement that always outlasts it fails every attempt as an
             * "outage" - back to the season that is retried forever. So
             * transient failures get a cap of their own, sized for an outage
             * rather than a bug: `maxTransientAttempts` stale claims apart.
             * An outage that takes the database down entirely rarely gets
             * this far anyway - the claim above fails first and counts
             * nothing. */
            const transient = isTransientDatabaseError(err);
            const counts = transient ? this.transientFailures : this.failures;
            const limit = transient
                ? StatsService.maxTransientAttempts
                : StatsService.maxAttempts;

            const failures = (counts.get(claimed.id) ?? 0) + 1;
            counts.set(claimed.id, failures);

            if (failures >= limit) {
                this.failures.delete(claimed.id);
                this.transientFailures.delete(claimed.id);
                await this.abandon(claimed, "aggregation_failed");
            }

            throw err;
        }
    }

    /* Failed aggregations per season, this process. In memory: a restart
     * starting the count over costs a few more attempts, nothing else. */
    private readonly failures = new Map<bigint, number>();
    private static readonly maxAttempts = 3;

    /* Transient failures counted apart, against a cap measured in hours of
     * `staleClaimMs` retries rather than three tries. */
    private readonly transientFailures = new Map<bigint, number>();
    private static readonly maxTransientAttempts = 36;

    private async aggregate(game: MongoGame) {
        const started = Date.now();

        if (!game.recording) return this.abandon(game, "no_recording");

        const filepath = recordingPath(game.recording);

        try {
            await access(filepath);
        } catch {
            /* The file is gone. Retrying every poll for the rest of the
             * process' life is worse than recording that it cannot be done. */
            return this.abandon(game, "recording_missing");
        }

        const result = await aggregateSeason(readRecordingEvents(filepath));

        /* Ties broken deterministically, or a re-run would hand the same data
         * different ranks and the idempotency guarantee would be a lie. */
        const ranked = [...result.authors.entries()].sort(
            ([userA, a], [userB, b]) =>
                b.placed - a.placed ||
                a.firstAt - b.firstAt ||
                (userA < userB ? -1 : userA > userB ? 1 : 0),
        );

        // Substituted for players whose placements carried no timestamp.
        const fallback = game.endedAt ?? game.startedAt ?? game.startsAt;

        const startedAt = (game.startedAt ?? game.startsAt).getTime();
        const endedAt = (game.endedAt ?? fallback).getTime();

        const rows = ranked.map(([user, tally], index) => ({
            user,
            placed: tally.placed,
            survived: tally.survived,
            firstAt: tally.firstAt ? new Date(tally.firstAt) : fallback,
            lastAt: tally.lastAt ? new Date(tally.lastAt) : fallback,
            tag: tally.lastTag,
            rank: index + 1,
            achievements: seasonAchievements({
                rank: index + 1,
                placed: tally.placed,
                survived: tally.survived,
                firstAt: tally.firstAt,
                lastAt: tally.lastAt,
                tag: tally.lastTag,
                players: ranked.length,
                startedAt,
                endedAt,
                /* Zero means the recording carried no timestamps at all, so
                 * the dates above are the season's own bounds rather than
                 * anything this player did. */
                timed: tally.firstAt > 0 && tally.lastAt > 0,
            }),
            /* Signal, not verdict - see the field's own doc comment on why
             * none of this is compared to a threshold here. */
            behavior: {
                colorEntropy: colorEntropy(tally.behavior.colorCounts),
                distinctColors: tally.behavior.colorCounts.size,
                sameColorRuns: tally.behavior.sameColorRuns,
                runOpportunities: Math.max(
                    0,
                    tally.behavior.placementCount - 1,
                ),
                intervalStdDevMs: stdDev(
                    tally.behavior.intervalCount,
                    tally.behavior.intervalM2,
                ),
                reclaimCount: tally.behavior.reclaimCount,
                fastReclaimCount: tally.behavior.fastReclaimCount,
                reclaimLatencyMeanMs:
                    tally.behavior.reclaimLatencyCount > 0
                        ? tally.behavior.reclaimLatencyMean
                        : null,
                trajectoryCorrelation: trajectoryCorrelation(tally.behavior),
            },
        }));

        await this.app.repository.seasonStats.writeSeason(game.id, rows);

        /* Lifetime totals are re-derived from the season rows, never $inc'd:
         * an increment that ran halfway before a crash would double-count on
         * the retry, permanently and undetectably. Achievements ride the same
         * pass for the same reason - an OR is just as un-retryable. */
        const totals = await this.app.repository.seasonStats.rollup(
            rows.map((row) => row.user),
        );

        await this.app.repository.userStats.write(
            totals.map(({ earned, ...total }) => ({
                ...total,
                achievements: lifetimeAchievements({
                    placed: total.placed,
                    seasons: total.seasons,
                    earned,
                }),
            })),
        );

        // Stamped last, so anything that failed above is simply retried.
        await this.app.repository.games.updateOne(
            { id: game.id },
            {
                statsComputedAt: new Date(),
                statsStartedAt: null,
                statsError: null,
            },
        );

        this.app.log.info(
            {
                game: game.id.toString(),
                name: game.name,
                players: rows.length,
                placed: result.totalPlaced,
                survived: result.totalSurvived,
                ms: Date.now() - started,
            },
            "stats.aggregated",
        );
    }

    /** Marks a season as un-aggregatable so the job stops retrying it. */
    private async abandon(game: MongoGame, reason: string) {
        await this.app.repository.games.updateOne(
            { id: game.id },
            {
                statsComputedAt: new Date(),
                statsStartedAt: null,
                statsError: reason,
            },
        );

        this.app.log.warn(
            { game: game.id.toString(), reason },
            "stats.abandoned",
        );
    }
}
