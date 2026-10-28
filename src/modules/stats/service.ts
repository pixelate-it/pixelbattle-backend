import { access } from "fs/promises";
import type { FastifyInstance } from "fastify";
import { config } from "@core/config";
import { isTransientDatabaseError } from "@core/database";
import { readRecordingEvents, recordingPath } from "@modules/canvas";
import type { CanvasService } from "@modules/canvas";
import { GameStatus, type MongoGame } from "@modules/game";
import { broadcast } from "@core/websocket";
import { Envelope } from "@proto";
import { toLong } from "@utils";
import { lifetimeAchievements, seasonAchievements } from "./achievements";
import {
    aggregateSeason,
    colorEntropy,
    stdDev,
    trajectoryCorrelation,
} from "./aggregate";
import {
    rulesFor,
    standingFrom,
    TerritoryReplay,
    territoryTag,
    type SectorChange,
} from "@modules/territories";
import { LiveStats } from "./live";

/** How often the territory sampler checks for a due instant. */
const TERRITORY_POLL_MS = 2000;

/** Passes every item through unchanged, showing each to `see` on the way. */
async function* tap<T>(source: AsyncIterable<T>, see: (item: T) => void) {
    for await (const item of source) {
        see(item);
        yield item;
    }
}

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
    private territoryInterval?: Timer;
    private running = false;
    private stopped = false;

    /**
     * When each tag disbanded this season was disbanded. Refreshed in place
     * - `live.tagActive` closes over this very map.
     */
    private readonly disbanded = new Map<bigint, number>();
    private sampling = false;

    public readonly live = new LiveStats();

    private constructor(private readonly app: FastifyInstance) {}

    static async create(app: FastifyInstance) {
        const service = new StatsService(app);

        service.live.tagActive = standingFrom(service.disbanded);
        service.live.territoryFailed = (err) =>
            service.app.log.error({ err }, "stats.territory_replay_failed");

        /* Before the replay below, which asks it at every instant it samples:
         * a tag disbanded before the restart must not get back what it held.
         * Awaited here because nothing can place a pixel yet - the socket
         * listener registers after this plugin - and the replay itself is not
         * awaited, so the boot waits on one small query and no more. */
        await service.refreshDisbanded();

        service.interval = setInterval(
            () => void service.guard(),
            config.stats.pollMs,
        );

        /* Polls rather than ticking once per `sampleMs`: an interval's phase
         * is arbitrary, and a sample is meant to be taken at its own instant,
         * the one a replay will take it at. This bounds how late. */
        service.territoryInterval = setInterval(
            () => void service.sampleTerritories(),
            TERRITORY_POLL_MS,
        );

        // Don't make boot wait on it.
        void service.guard();
        void service.seedLive();

        return service;
    }

    public destroy() {
        this.stopped = true;
        clearInterval(this.interval);
        clearInterval(this.territoryInterval);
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

        if (game.status === GameStatus.Ended) return this.showLastMap(game);
        if (game.status !== GameStatus.Running) return;

        /* The recording service knows which file is actually being appended
         * to; the game document only holds what was stamped when the season
         * started, and a migrated season has null there while its recording
         * sits happily on disk. Prefer the live handle, fall back to the
         * document. */
        const recording = this.app.canvas.recording;
        const filename = recording?.filename ?? game.recording;

        /* Nothing to replay, so `seed()` - and the reset inside it - never
         * runs: reset here instead, or the ledger keeps the deployment's sector
         * size rather than the one this season is pinned to. */
        if (!filename) {
            this.resetLive(game);
            return this.rebuildTerritory();
        }

        /* Read in the same turn `seed()` resets the live counters - see its
         * `end`. Only meaningful for the file actually being appended to. */
        const end =
            recording?.filename === filename ? recording.length : undefined;

        try {
            const seeding = this.live.seed(
                game.id,
                filename,
                this.app.canvas,
                end,
                this.rulesFor(game),
            );

            /* After `seed()`'s synchronous reset, which swaps in an empty
             * ledger, and before anything can await: the canvas already holds
             * the whole replayed season, and every write from here on reaches
             * the ledger through `onWrite`. The replay only restores scores.
             *
             * Caught on its own: thrown from here it skipped the `await`
             * below, and a replay that then failed was an unhandled
             * rejection - fatal under Bun. */
            try {
                this.rebuildTerritory();
            } catch (err) {
                this.app.log.error({ err }, "stats.territory_rebuild_failed");
            }

            await seeding;

            this.app.log.info(
                { game: game.id.toString() },
                "stats.live_seeded",
            );
        } catch (err) {
            // Counts start from zero for this session - degraded, not broken.
            this.app.log.error({ err }, "stats.live_seed_failed");
        }
    }

    /**
     * Counts the canvas into the live territory ledger from scratch.
     *
     * The canvas was recovered before this plugin existed to hear its writes,
     * so at boot this is the only way the ledger learns what is on it.
     */
    private rebuildTerritory() {
        this.live.rebuildFrom(this.app.canvas.pixels);
    }

    /** `rulesFor`, logging a stored rule it had to replace. */
    private rulesFor(game: MongoGame) {
        return rulesFor(game, (fields) =>
            this.app.log.error(
                { game: game.id.toString(), fields },
                "territories.rules_invalid",
            ),
        );
    }

    /** Starts the live totals over for `game`, at the canvas' own window. */
    private resetLive(game: MongoGame) {
        const canvas = this.app.canvas;

        this.live.reset(
            game.id,
            canvas.width,
            canvas.height,
            canvas.minX,
            canvas.minY,
            this.rulesFor(game),
        );
    }

    /**
     * Puts a finished season's map back after a restart between seasons.
     *
     * The canvas still shows the season's artwork - recovery replays a sealed
     * recording - so the map can be settled from it once, paying nothing:
     * the season's scores are the aggregation job's, and `GET /territories`
     * reads them from there. Without this the live map stayed empty until the
     * next season started.
     */
    private async showLastMap(game: MongoGame) {
        if (game.tagsEnabled === false) return;

        this.resetLive(game);
        this.rebuildTerritory();
        this.live.settleTerritories(
            this.app.canvas,
            (game.endedAt ?? new Date()).getTime(),
        );
    }

    /**
     * Takes the territory samples that are due, while a season is running.
     *
     * The disbanded tags are re-read first, once per sample rather than per
     * poll. A failed read keeps the last known set: a tag disbanded in the
     * meantime holds its sectors a minute longer, which is not worth missing
     * a sample over.
     */
    private async sampleTerritories() {
        const game = this.app.game;

        if (this.sampling || this.stopped) return;
        if (game.status !== GameStatus.Running) return;
        // Nothing is tagged in a season without the tag war.
        if (game.tagsEnabled === false) return;
        if (!this.live.territoryDue()) return;

        this.sampling = true;

        try {
            await this.refreshDisbanded();

            /* Re-read: a season can have ended, or another started, while
             * the query was out. */
            if (this.stopped || this.app.game.status !== GameStatus.Running)
                return;

            const changed = this.live.sampleTerritories(this.app.canvas);
            if (changed.length) this.announceTerritory(changed);
        } catch (err) {
            this.app.log.error({ err }, "stats.territory_sample_failed");
        } finally {
            this.sampling = false;
        }
    }

    /**
     * Tells every client which sectors changed hands, so the map stays exact
     * without polling (`TerritoryUpdate` in the protocol). One frame however
     * many changed: there are at most a few thousand sectors, and a sample
     * that moves most of them is a season start, not a minute's play.
     */
    private announceTerritory(changed: SectorChange[]) {
        broadcast(
            Envelope.encode({
                id: 0,
                timestamp: Date.now(),
                server: {
                    territory: {
                        sampledAt: this.live.territory.sampledAt ?? Date.now(),
                        changed: changed.map(({ x, y, holder }) => ({
                            x,
                            y,
                            holder: toLong(holder),
                        })),
                    },
                },
            }).finish(),
        );
    }

    /** Re-reads which tags were disbanded since the running season began. */
    private async refreshDisbanded() {
        const game = this.app.game;
        const since = game.startedAt ?? game.startsAt;

        try {
            const fresh = await this.app.repository.tags.disbandedSince(since);

            this.disbanded.clear();
            for (const [tag, at] of fresh) this.disbanded.set(tag, at);
        } catch (err) {
            this.app.log.error({ err }, "stats.territory_disbanded_failed");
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
            this.rulesFor(game),
        );
    }

    /** Called after a resize, so the heat keeps its pre-growth history. */
    public onCanvasResize(canvas: CanvasService) {
        this.live.onResize(canvas);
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

        /* Played along the same read of the recording rather than a second
         * one: a replay is the expensive part of this job. Nothing to play in
         * a season without the tag war - nothing in it was attributed. */
        let territory =
            game.tagsEnabled === false
                ? null
                : new TerritoryReplay(
                      this.rulesFor(game),
                      territoryTag,
                      standingFrom(
                          await this.app.repository.tags.disbandedSince(
                              game.startedAt ?? game.startsAt,
                          ),
                      ),
                  );

        /* A territory bug costs the season its territories, not its player
         * stats: thrown out of the tap, it would fail the whole aggregation,
         * and after `maxAttempts` the season would be given up on with
         * neither. The season is stamped without `territoriesComputedAt`,
         * which the route reports as unavailable. */
        const events = readRecordingEvents(filepath);
        const result = await aggregateSeason(
            territory
                ? tap(events, (event) => {
                      if (!territory) return;

                      try {
                          territory.apply(event);
                      } catch (err) {
                          this.territoryFailed(game, err);
                          territory = null;
                      }
                  })
                : events,
        );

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

        const territoriesWritten = territory
            ? await this.writeTerritories(game, territory, endedAt)
            : false;

        /* Nothing written this time takes away what an earlier run wrote. A
         * re-run - after a crash between that write and the stamp below - left
         * the old rows in place: the season itself read `unavailable`, while
         * `/territories/campaign` went on summing them. Cleared whatever the
         * stamp said, since that crash is exactly the case it never got set. */
        if (!territoriesWritten)
            await this.app.repository.territories.writeSeason(game.id, [], []);

        // Stamped last, so anything that failed above is simply retried.
        const now = new Date();
        await this.app.repository.games.updateOne(
            { id: game.id },
            {
                statsComputedAt: now,
                statsStartedAt: null,
                statsError: null,
                territoriesComputedAt: territoriesWritten ? now : null,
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

    /**
     * Settles a season's territories and stores them.
     *
     * Sampled up to the end the same way the live season was - every instant
     * before `endedAt` - so the stored scores are what the live board showed,
     * give or take a restart's gap, and become the record once they differ.
     *
     * False when the replay failed to settle - the same bargain as a failure
     * mid-replay. A database error still throws, so the season is retried.
     */
    private async writeTerritories(
        game: MongoGame,
        territory: TerritoryReplay,
        endedAt: number,
    ): Promise<boolean> {
        try {
            territory.finish(endedAt);
        } catch (err) {
            this.territoryFailed(game, err);
            return false;
        }

        const ledger = territory.ledger;

        /* The foreign keys want a real tag. Tags are only ever disbanded, never
         * deleted, but a pixel can still carry an id with no row behind it (a
         * fixture, a hand-edited database) - and one such id would fail the
         * insert on every retry until the season was given up on. */
        const named = new Set(
            (
                await this.app.repository.tags.findByIds([
                    ...ledger.scoreboard().keys(),
                ])
            ).map((tag) => tag.id),
        );

        const seasons = [...ledger.scoreboard()]
            .filter(([tag]) => named.has(tag))
            .map(([tag, score]) => ({
                tag,
                score: score.score,
                peakSectors: score.peakSectors,
                finalSectors: score.sectors,
            }));

        const sectors = [...ledger.holdings()].filter((sector) =>
            named.has(sector.tag),
        );

        await this.app.repository.territories.writeSeason(
            game.id,
            seasons,
            sectors,
        );

        return true;
    }

    private territoryFailed(game: MongoGame, err: unknown) {
        this.app.log.error(
            { err, game: game.id.toString() },
            "stats.territory_replay_failed",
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
