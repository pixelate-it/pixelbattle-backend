import { orderBy } from "es-toolkit";
import type { CanvasService, PixelMeta } from "@modules/canvas";
import {
    pack,
    pixelPlacedAt,
    readRecordingEvents,
    recordingPath,
} from "@modules/canvas";
import { unpackX, unpackY } from "@modules/canvas";
import { isSystemAuthor } from "@modules/modes";
import {
    configuredRules,
    notePlayedAt,
    TerritoryLedger,
    TerritoryReplay,
    territoryTag,
    type PlayedFor,
    type SectorChange,
    type TerritoryRules,
    type TerritoryStanding,
    type TerritoryWindow,
} from "@modules/territories";
import {
    colorEntropy,
    emptyBehavior,
    recordColor,
    recordInterval,
    recordReclaim,
    recordTrajectory,
    sprtBehavior,
    stdDev,
    trajectoryCorrelation,
    type BehaviorAccumulator,
    type LiveSprtFlags,
} from "./behavior";
import { Heatmap, type HeatmapSnapshot } from "./heatmap";

/** Who holds one contested pixel - see `LiveStats.ownership`. */
interface PixelOwnership {
    owner: bigint;
    previousOwner: bigint;
    takenAt: number;
}

/**
 * Drops every entry outside a window. A cut destroys those pixels, and
 * `aggregate.ts` forgets them on the same `Resize`; kept here, a player
 * repainting the regrown cell read as reclaiming it from whoever held it
 * before the cut.
 */
function pruneOwnership(
    ownership: Map<number, PixelOwnership>,
    window: { minX: number; minY: number; width: number; height: number },
) {
    for (const id of ownership.keys()) {
        const x = unpackX(id);
        const y = unpackY(id);

        if (
            x < window.minX ||
            y < window.minY ||
            x >= window.minX + window.width ||
            y >= window.minY + window.height
        )
            ownership.delete(id);
    }
}

/** What `LiveStats.capture` hands back. Opaque to everyone but `restore`. */
export interface LiveSnapshot {
    placed: Map<bigint, number>;
    firstAt: Map<bigint, number>;
    behavior: Map<bigint, BehaviorAccumulator>;
    ownership: Map<number, PixelOwnership>;
    game: bigint | null;
    heat: HeatmapSnapshot;
    seeding: Promise<void> | null;
    territory: TerritoryLedger;
    nextSample: number;
    playedFor: Map<bigint, PlayedFor>;
}

/** What one `seed()` replay rebuilt, before it is folded into the live maps. */
interface SeedResult {
    game: bigint;
    counts: Map<bigint, number>;
    firstAt: Map<bigint, number>;
    behavior: Map<bigint, BehaviorAccumulator>;
    ownership: Map<number, PixelOwnership>;
    heat: Heatmap;
    /* Null when the territory replay failed - see `territoryFailed`. */
    territory: TerritoryLedger | null;
    playedFor: ReadonlyMap<bigint, PlayedFor>;
}

/* How far behind its instants the territory sampler may fall before it stops
 * catching up one by one - a stalled process pays nobody for the stall, and a
 * burst of back-to-back samples would pay the stall's holders for all of it. */
const MAX_SAMPLE_CATCH_UP = 10;

/* The first sample instant at or after `at`. `period` is the season's own
 * `sampleMs`: the configured one put the live samples on other instants than
 * the replays take, once the config had changed since the season began. */
function sampleInstant(at: number, period: number) {
    return Math.ceil(at / period) * period;
}

export interface LiveStanding {
    user: bigint;
    placed: number;
    survived: number;
    tag: bigint | null;
}

/** The read-only, finalised shape of a live behaviour snapshot - the same
 * numbers `MongoUserSeasonStats.behavior` holds at season end, computed on
 * demand from the running accumulator instead of read back from Mongo. */
export interface LiveBehavior {
    colorEntropy: number;
    distinctColors: number;
    sameColorRuns: number;
    runOpportunities: number;
    intervalStdDevMs: number | null;
    reclaimCount: number;
    fastReclaimCount: number;
    reclaimLatencyMeanMs: number | null;
    trajectoryCorrelation: number | null;
    /** The live side's SPRT read on this account - see `sprtBehavior`. */
    sprt: LiveSprtFlags;
}

/* Sentinel for "no owner" in `LiveStats`' own ownership map - a real author
 * is a snowflake, which is never 0. Same convention as aggregate.ts. */
const NONE = 0n;

/**
 * Moves one pixel to `author` in `ownership` and says whether that was a
 * reclaim. The one spelling of the rule for the live path and `seed()`'s
 * replay, which used to keep a copy each - and drifted: the replay stopped
 * moving ownership for a mode's pixels, so after a restart a player painting
 * back over a mode's blot read as reclaiming it from whoever held it before
 * the mode.
 *
 * Runs for every write whoever made it, as aggregate.ts's `own()` does: a
 * later placement's reclaim check only means something if this map agrees
 * with the canvas. `NONE` for a write attributed to nobody.
 */
function transferOwnership(
    ownership: Map<number, PixelOwnership>,
    author: bigint,
    id: number,
    takenAt: number,
): { reclaimed: boolean; oldTakenAt: number } {
    const previous = ownership.get(id);
    const oldOwner = previous?.owner ?? NONE;
    const oldPreviousOwner = previous?.previousOwner ?? NONE;
    const oldTakenAt = previous?.takenAt ?? 0;

    /* Same rule as aggregate.ts's reclaim detection: a different real author
     * has to have held the pixel in between, or this is not a reclaim - just
     * an ordinary placement, or a mod fill everyone repainting over would
     * otherwise be flagged for. */
    const reclaimed =
        author !== oldOwner &&
        author === oldPreviousOwner &&
        oldOwner !== NONE &&
        !isSystemAuthor(oldOwner);

    if (author !== oldOwner) {
        ownership.set(id, { owner: author, previousOwner: oldOwner, takenAt });
    }

    return { reclaimed, oldTakenAt };
}

/**
 * Reads every number here off `acc` alone, deliberately - not off the
 * caller's own `placed` counter. `LiveStats.seed()`'s merge boundary is
 * additive for `placed` but "replay wins" for `acc` (see the comment there),
 * so the two can disagree right at a restart; a run-rate or an entropy that
 * mixed one count from each would be answering a question about two
 * different, disagreeing histories at once. `acc.placementCount` is this
 * accumulator's own tally, always in step with everything else in it.
 */
function finalizeBehavior(acc: BehaviorAccumulator): LiveBehavior {
    return {
        colorEntropy: colorEntropy(acc.colorCounts),
        distinctColors: acc.colorCounts.size,
        sameColorRuns: acc.sameColorRuns,
        runOpportunities: Math.max(0, acc.placementCount - 1),
        intervalStdDevMs: stdDev(acc.intervalCount, acc.intervalM2),
        reclaimCount: acc.reclaimCount,
        fastReclaimCount: acc.fastReclaimCount,
        reclaimLatencyMeanMs:
            acc.reclaimLatencyCount > 0 ? acc.reclaimLatencyMean : null,
        trajectoryCorrelation: trajectoryCorrelation(acc),
        /* Same self-containment rule as the rest of this function -
         * acc.placementCount, not the caller's placed counter, is what
         * reclaimRate's denominator reads. */
        sprt: sprtBehavior(
            acc.reclaimCount,
            acc.placementCount,
            acc.sameColorRuns,
            Math.max(0, acc.placementCount - 1),
        ),
    };
}

/**
 * Running-season totals, maintained in memory.
 *
 * Two halves with very different costs:
 *
 * - `survived` and the per-tag split are read straight off `canvas.pixels`,
 *   which is already the authoritative live state. Nothing to maintain.
 * - `placed` has no live source - an overwritten pixel leaves no trace on the
 *   canvas - so it is counted here as placements happen, and rebuilt from the
 *   season's recording on boot.
 *
 * All of it is discarded when a season ends; the durable numbers come from the
 * aggregation job, which replays the recording and owes nothing to this.
 */
export class LiveStats {
    private placed = new Map<bigint, number>();

    /** Each author's first placement this season - the standings' tie-break,
     * as it is the aggregated rows'. */
    private firstAt = new Map<bigint, number>();

    /**
     * Bot-detection accumulators, one per author who has placed this season -
     * see plans/unsteady-hand-plan.md. Same math as the season-end replay
     * (`./behavior`), updated incrementally here instead of computed from a
     * full replay, so a moderator can see a live signal instead of only a
     * post-mortem one.
     */
    private behavior = new Map<bigint, BehaviorAccumulator>();

    /**
     * Who owns each contested pixel, and who owned it before that - the
     * per-pixel state a reclaim is judged against. Keyed by `pack(x, y)`
     * rather than a rectangle: unlike `aggregate.ts`'s flat arrays (sized for
     * one full-season replay's performance), this only ever holds entries for
     * pixels that have actually changed hands, and a packed key needs no
     * special handling across a resize - the coordinate it names does not
     * move, only where the canvas' own rectangle sits does.
     */
    private ownership = new Map<number, PixelOwnership>();

    /** Per-pixel placement counts for the running season. */
    public readonly heat = new Heatmap();

    /**
     * Who holds which sector this season - plans/territories-plan.md.
     *
     * Fed every canvas write through `CanvasService.onWrite`, so unlike the
     * rest of this class it does not depend on anyone remembering to call it
     * from the right places. Replaced, not cleared, by `reset`, so a
     * `capture` keeps the old season's for `restore`.
     */
    public territory = new TerritoryLedger(configuredRules(), territoryTag);

    /** The next sample instant the live season has not taken yet. */
    private nextSample = sampleInstant(
        Date.now(),
        this.territory.rules.sampleMs,
    );

    /**
     * The tag each player last placed a pixel under this season - what the
     * tags' transfer window is judged against (`assertTransferOpen`).
     *
     * Heard through `noteWrite` like the ledger, so it covers every placement
     * however it arrived; rebuilt from the canvas at boot and corrected by
     * `seed()`'s replay, which sees the overwritten pixels too. Each entry
     * keeps when it was painted, because the two boot sources only agree on
     * who played last when compared by time: the canvas knows only the
     * surviving pixels, so it can name a tag the player has since left.
     */
    private playedFor = new Map<bigint, PlayedFor>();

    /**
     * Whether a tag may hold sectors at an instant - in practice, whether it
     * had been disbanded by then. Kept current by `StatsService`, which can
     * reach the database; read by the live sampler and by `seed()`'s replay
     * alike, so a restart cannot hand a dead tag back what it held.
     */
    public tagActive: TerritoryStanding = () => true;

    /**
     * Told when `seed()`'s territory replay throws. The replay then goes on
     * without it, as the aggregation does: a territory bug costs the scores
     * paid before the boot, not the placement counts, the SPRT signals and
     * the heat map the same replay rebuilds. Set by `StatsService` to log.
     */
    public territoryFailed: (err: unknown) => void = () => {};

    /** Which game the counts belong to, so a season change cannot go unnoticed. */
    private game: bigint | null = null;

    private seeding: Promise<void> | null = null;

    /**
     * A replay that finished after its season was reset away, kept for
     * `restore` in case the reset was a season start that is about to fail.
     * Dropped by the next `reset`, so a start that succeeds holds it only
     * until the season after.
     */
    private orphan: SeedResult | null = null;

    /**
     * The season the last `capture()` was taken of, while a start that may
     * still `restore()` it is in flight - see `settle()`. A replay of any
     * other season that is no longer live has nowhere to go back to.
     */
    private restorable: bigint | null = null;

    /**
     * The ownership bookkeeping shared by every canvas write, authored or
     * not - mirrors aggregate.ts's own `own()`, which runs "for every
     * change regardless of authorship" for exactly the same reason: the
     * ownership map has to agree with reality (including a moderator fill
     * or a rollback restore) for a *later* real placement's reclaim check to
     * mean anything. `record()` below layers placement/behaviour counting on
     * top of this for a real, live placement; `recordSystemWrite()` calls
     * only this, for a write nobody placed.
     */
    private updateOwnership(
        author: bigint,
        x: number,
        y: number,
        at: number,
    ): { reclaimed: boolean; oldTakenAt: number } {
        return transferOwnership(this.ownership, author, pack(x, y), at);
    }

    /**
     * Counts one placement against its author, live - both the plain total
     * and the behaviour accumulators. Called from the pixel op.
     *
     * `at` defaults to now rather than being required: unlike the replay
     * paths (`aggregate.ts`, `seed()` below), which read a possibly-absent
     * recorded timestamp off a delta, a placement reaching this method is
     * happening as it is called.
     */
    public record(
        author: bigint,
        x: number,
        y: number,
        color: number,
        at: number = Date.now(),
    ) {
        this.placed.set(author, (this.placed.get(author) ?? 0) + 1);
        if (!this.firstAt.has(author)) this.firstAt.set(author, at);

        let acc = this.behavior.get(author);
        if (!acc) {
            acc = emptyBehavior();
            this.behavior.set(author, acc);
        }

        recordColor(acc, color);
        recordInterval(acc, at);
        recordTrajectory(acc, x, y);

        const { reclaimed, oldTakenAt } = this.updateOwnership(
            author,
            x,
            y,
            at,
        );

        if (reclaimed) {
            // oldTakenAt can carry seed()'s NaN sentinel forward (a legacy
            // acquisition with no known time) - still a reclaim, just one
            // whose latency nothing here can compute.
            recordReclaim(
                acc,
                Number.isNaN(oldTakenAt) ? null : at - oldTakenAt,
            );
        }
    }

    /**
     * Updates ownership for a canvas write that is not a placement - a
     * moderator fill or a rollback restore - without counting it toward
     * anyone's placed total or behaviour accumulators.
     *
     * Without this, `ownership` only ever hears about writes that went
     * through the pixel op, so a fill or a rollback leaves it naming
     * whoever held the pixel beforehand as its owner. The next player to
     * place there then reads as reclaiming it from that stale prior owner,
     * inflating their `reclaimRate` for a pixel they never actually took
     * from anybody - see `pixel.op.ts`'s `stats.live.record()` call, the
     * only other place ownership moves.
     *
     * `author` is whatever the write actually attributes the pixel to - null
     * for a fill (always unattributed) or a rollback restoring a blank, but
     * a real user id for a rollback handing a pixel back to whoever
     * legitimately held it before the offender took it.
     */
    public recordSystemWrite(
        author: bigint | null,
        x: number,
        y: number,
        at: number = Date.now(),
    ) {
        this.updateOwnership(author ?? NONE, x, y, at);
    }

    /**
     * The live behaviour signal for one account, if they have placed this
     * season. `null` for anyone `record()` has never seen - not "clean", just
     * "nothing to show yet".
     */
    public behaviorFor(user: bigint): LiveBehavior | null {
        const acc = this.behavior.get(user);
        if (!acc) return null;

        return finalizeBehavior(acc);
    }

    /**
     * Every account the running season's SPRT read calls `"suspicious"` on
     * at least one of the two signals, with the full evidence behind that
     * call - not just the verdict. This is the *only* place this module's
     * signals surface at all: a persisted, Wilson-interval equivalent for a
     * season already over used to exist too, but a moderator can only ever
     * act on the season still running, so a verdict nobody could act on had
     * nowhere left to be read and was retired along with the profile view
     * that rendered it (plans/unsteady-hand-plan.md).
     */
    public flaggedLive(): ({ user: bigint } & LiveBehavior)[] {
        const flagged: ({ user: bigint } & LiveBehavior)[] = [];

        for (const [user, acc] of this.behavior) {
            // Not a player - see `standings()`.
            if (isSystemAuthor(user)) continue;

            const behavior = finalizeBehavior(acc);
            if (
                behavior.sprt.reclaimRate === "suspicious" ||
                behavior.sprt.runRate === "suspicious"
            ) {
                flagged.push({ user, ...behavior });
            }
        }

        return flagged;
    }

    /**
     * Counts a flush against the heat map.
     *
     * Deliberately per *flush*, not per placement. A delta carries one entry
     * per changed pixel however many times it was painted in that window - the
     * change set is a Set of ids - so counting placements here would produce a
     * number no replay of the recording could ever reproduce, and the map
     * would visibly cool after a restart. Counting windows means live and
     * recovered figures are the same number by construction.
     *
     * So "hot" reads as *how many flush windows this pixel was fought over*,
     * which is also the more useful signal: it measures sustained contest
     * rather than one person spamming a single pixel.
     */
    public recordWindow(ids: Iterable<number>) {
        for (const id of ids) this.heat.record(unpackX(id), unpackY(id));
    }

    /**
     * Takes `count` placements back off `author`'s total, after a rollback
     * rewrote the recording without them. The heat map was the only thing
     * cooled, so the live board went on ranking a reverted bot by work that
     * no longer existed anywhere but here, until a restart reseeded it.
     *
     * An author left with none is dropped from the total rather than kept at
     * zero, as the aggregated rows have no row for a player with no
     * placements - the live board would otherwise list them with 0 and 0.
     *
     * The behaviour accumulators are not rewound - an online mean cannot
     * have a sample taken out of it - so the SPRT keeps judging the removed
     * placements until the next seed. Accepted: they are the very evidence
     * the rollback acted on.
     */
    public forget(author: bigint, count: number) {
        const placed = this.placed.get(author);
        if (placed === undefined) return;

        if (placed <= count) this.placed.delete(author);
        else this.placed.set(author, placed - count);
    }

    /** The canvas changed window; see `pruneOwnership`. */
    public onResize(window: {
        minX: number;
        minY: number;
        width: number;
        height: number;
    }) {
        this.heat.resize(window.width, window.height, window.minX, window.minY);
        pruneOwnership(this.ownership, window);
    }

    /**
     * Takes back the flush windows a rewritten recording no longer holds.
     *
     * Takes packed coordinates, like `recordWindow`, because that is what the
     * canvas side of a revert already holds - `Heatmap` itself stays free of
     * the packing, since a rectangle is indexed by row and column and nothing
     * else (see the coordinates note in AGENTS.md).
     */
    public subtractWindows(counts: Iterable<readonly [number, number]>) {
        this.heat.subtract(
            (function* () {
                for (const [id, count] of counts)
                    yield [unpackX(id), unpackY(id), count] as const;
            })(),
        );
    }

    /**
     * Everything `reset` is about to drop, for `restore` to put back when a
     * season start fails.
     *
     * References, not copies: `reset` swaps in fresh maps and a fresh heat
     * array rather than clearing these, so nothing writes to them afterwards.
     */
    public capture(): LiveSnapshot {
        this.restorable = this.game;

        return {
            placed: this.placed,
            firstAt: this.firstAt,
            behavior: this.behavior,
            ownership: this.ownership,
            game: this.game,
            heat: this.heat.capture(),
            seeding: this.seeding,
            territory: this.territory,
            nextSample: this.nextSample,
            playedFor: this.playedFor,
        };
    }

    public restore(snapshot: LiveSnapshot) {
        this.placed = snapshot.placed;
        this.firstAt = snapshot.firstAt;
        this.behavior = snapshot.behavior;
        this.ownership = snapshot.ownership;
        this.game = snapshot.game;
        /* The snapshot's own promise. A replay the reset interrupted never
         * quits - it runs to its end and then looks at which season is live -
         * so one still running finds its season back and merges into these
         * maps, and one that already finished parked its result below. Either
         * way it is settled for this season, and a later `seed()` handed the
         * promise is right to skip. */
        this.seeding = snapshot.seeding;
        this.heat.restore(snapshot.heat);
        /* Matches the canvas `restoreSnapshot` has just put back, since no
         * write reaches a ledger once `reset` has swapped it out. */
        this.territory = snapshot.territory;
        this.nextSample = snapshot.nextSample;
        this.playedFor = snapshot.playedFor;

        if (this.orphan && this.orphan.game === snapshot.game) {
            this.merge(this.orphan);
        }
        this.orphan = null;
        this.restorable = null;
    }

    /**
     * The season start that took a `capture()` has gone through, so the
     * snapshot will never be restored.
     *
     * Drops a replay result parked for it, and tells a replay of that season
     * still running to stop. Both used to outlive the start for a whole
     * season: the parked result is the old season's behaviour and ownership
     * maps plus its heat array, and the replay itself ran on to the end of
     * the old recording - seconds of CPU in the new season's busiest moments,
     * for a result nothing would ever read.
     */
    public settle() {
        this.restorable = null;
        this.orphan = null;
    }

    /** Drops everything, for a season that has just started. */
    public reset(
        game: bigint | null,
        width = 0,
        height = 0,
        minX = 0,
        minY = 0,
        /* The season's own territory rules - `rulesFor(game)`. Defaulted to
         * the deployment's for the callers that have no game to hand. */
        rules: TerritoryRules = configuredRules(),
    ) {
        this.placed = new Map();
        this.firstAt = new Map();
        this.behavior = new Map();
        this.ownership = new Map();
        this.game = game;
        this.seeding = null;
        this.orphan = null;
        this.heat.reset(width, height, minX, minY);
        this.territory = new TerritoryLedger(rules, territoryTag);
        this.nextSample = sampleInstant(Date.now(), rules.sampleMs);
        this.playedFor = new Map();
    }

    /**
     * One pixel changed on the canvas - see `CanvasService.onWrite`. Feeds
     * the territory ledger and the record of who played for which tag.
     *
     * Only a placement says who played for whom: a rollback restoring a
     * victim's older pixel would otherwise put their old tag back as the one
     * they last played for, after they had moved on.
     */
    public noteWrite(
        key: number,
        prev: PixelMeta | undefined,
        next: PixelMeta | undefined,
        placed = true,
    ) {
        this.territory.write(key, prev, next);

        if (next && placed) this.notePlayed(next);
    }

    /** The tag `user` last placed a pixel under this season, if any. */
    public lastTagOf(user: bigint): bigint | null {
        return this.playedFor.get(user)?.tag ?? null;
    }

    /**
     * Counts a whole canvas into the territory ledger and the played-for
     * record, for a boot - see `StatsService.rebuildTerritory`.
     */
    public rebuildFrom(pixels: Map<number, PixelMeta>, at = Date.now()) {
        this.territory.rebuild(pixels, at);

        /* By each player's newest surviving pixel, not by Map order, which
         * is insertion order and says nothing about time. `seed()`'s replay
         * then wins wherever it knows of a later placement. */
        for (const meta of pixels.values()) {
            const tag = territoryTag(meta);
            if (tag === null || meta.author === null) continue;

            notePlayedAt(this.playedFor, meta.author, tag, meta.placedAt);
        }
    }

    /* Through `territoryTag`, so a mode's pixel names nobody and an untagged
     * one leaves the last tag standing. Ordered by time like every other
     * caller: a live placement is the newest thing there is and wins anyway,
     * but a rollback without a compaction restores a victim's older pixel
     * through `setPixel` too, and an unconditional write put the tag they
     * had since left back as the one they last played for. */
    private notePlayed(meta: PixelMeta) {
        const tag = territoryTag(meta);
        if (tag !== null && meta.author !== null)
            notePlayedAt(this.playedFor, meta.author, tag, meta.placedAt);
    }

    /** Whether a territory sample instant has come. */
    public territoryDue(now = Date.now()) {
        return this.nextSample <= now;
    }

    /**
     * Takes every territory sample whose instant has come, against the canvas
     * as it is now. Called often (see `StatsService`); a call with nothing
     * due costs a comparison.
     *
     * @returns the sectors whose holder changed in any of them, each with the
     * holder it ended on. One that changed and changed back within a single
     * catch-up is still reported, with the holder it already had - harmless
     * to a client applying it.
     */
    public sampleTerritories(
        window: TerritoryWindow,
        now = Date.now(),
    ): SectorChange[] {
        const period = this.territory.rules.sampleMs;
        const changed = new Map<number, SectorChange>();

        if (now - this.nextSample > MAX_SAMPLE_CATCH_UP * period)
            this.nextSample = Math.floor(now / period) * period;

        while (this.nextSample <= now) {
            const instant = this.nextSample;

            /* Before the sample, not after: an instant that throws is a bug
             * that throws again, and left due it was retried - and logged -
             * on every 2s poll for the rest of the season. */
            this.nextSample += period;

            this.territory.advance(instant);
            for (const change of this.territory.sample(window, (tag) =>
                this.tagActive(tag, instant),
            ))
                changed.set(pack(change.x, change.y), change);
        }

        return [...changed.values()];
    }

    /**
     * Settles who holds what from the counts as they stand, paying nothing -
     * for a finished season's map shown again after a restart. Everything on
     * the canvas has long matured by then, so it is all counted.
     *
     * Standing is judged at the season's last sample instant before
     * `endedAt`, the one the aggregation's stored map ends on - not "now": a
     * tag disbanded after the season ended held its sectors to the end, and
     * judged at the far future it lost them on this map alone.
     */
    public settleTerritories(window: TerritoryWindow, endedAt: number) {
        const period = this.territory.rules.sampleMs;
        const last = sampleInstant(endedAt, period) - period;

        this.territory.advance(Infinity);
        this.territory.sample(
            window,
            (tag) => this.tagActive(tag, last),
            false,
        );
    }

    /**
     * Rebuilds `placed` and the behaviour accumulators by replaying the
     * running season's recording.
     *
     * Without this a restart mid-season resets everyone's placement count (and
     * every bot-detection signal) to zero while their surviving pixels stay on
     * the canvas, which reads as the numbers being broken rather than merely
     * stale.
     *
     * Single-flight: several callers awaiting the same seed share one replay.
     */
    public seed(
        game: bigint,
        filename: string,
        size: { width: number; height: number; minX: number; minY: number },
        /* How far the recording reached when this was called - the caller
         * reads `RecordingService.length` in the same turn. Everything past it
         * was flushed after the `reset()` below, so `record()` and
         * `recordWindow()` have already counted it live; replayed to EOF as
         * well, a boot whose replay outlasted a flush counted those
         * placements and that heat window twice for the rest of the season. */
        end?: number,
        rules: TerritoryRules = configuredRules(),
    ): Promise<void> {
        if (this.game === game && this.seeding) return this.seeding;

        this.reset(game, size.width, size.height, size.minX, size.minY, rules);

        this.seeding = (async () => {
            /* Everything the replay rebuilds goes into structures of its own,
             * heat map included, and only reaches the live ones in `merge`.
             *
             * Nobody awaits `seed()` - `StatsService.create()` fires it with
             * `void` - so it runs for as long as the recording takes while the
             * rest of the server carries on, and a season start can `reset()`
             * underneath it. Writing straight into `this.heat` put the old
             * season's pixels on the new one's map; quitting at the next chunk
             * instead, which is what replaced that, lost the replay outright
             * when the start then failed and `restore()` put the old season
             * back - its standings and SPRT signals short of every placement
             * before the boot, with nothing left to reseed them. Kept apart,
             * the replay can simply finish and decide at the end. */
            const counts = new Map<bigint, number>();
            const firstAt = new Map<bigint, number>();
            const behavior = new Map<bigint, BehaviorAccumulator>();
            const ownership = new Map<number, PixelOwnership>();
            const heat = new Heatmap();
            heat.reset(size.width, size.height, size.minX, size.minY);

            /* Pays every sample instant before the live sampler's first, and
             * none after it - the two halves add up in `merge`. The ledger's
             * sectors are thrown away: the live one was rebuilt from the
             * canvas, which is already the end state of this replay and then
             * some. */
            let territory: TerritoryReplay | null = new TerritoryReplay(
                rules,
                territoryTag,
                (tag, at) => this.tagActive(tag, at),
            );
            const sampledFrom = this.nextSample;

            for await (const event of readRecordingEvents(
                recordingPath(filename),
                end !== undefined ? { end } : undefined,
            )) {
                /* Reset away, and no start in flight that could put this
                 * season back: nothing will ever read what this builds. */
                if (this.game !== game && this.restorable !== game) return;

                // Isolated like the aggregation's - see `territoryFailed`.
                if (territory) {
                    try {
                        territory.apply(event);
                    } catch (err) {
                        territory = null;
                        this.territoryFailed(err);
                    }
                }

                if (event.type === "resize") {
                    heat.resize(
                        event.width,
                        event.height,
                        event.minX,
                        event.minY,
                    );
                    pruneOwnership(ownership, event);
                    continue;
                }

                if (event.type !== "delta") continue;

                for (const pixel of event.changes) {
                    const author =
                        pixel.author == null
                            ? NONE
                            : typeof pixel.author === "number"
                              ? BigInt(pixel.author)
                              : pixel.author.toBigInt();

                    /* A mode's pixels are not a player's - `aggregate.ts` skips
                     * them the same way. Counted here, a restart ranked the
                     * mode first on the live board and handed its very regular
                     * behaviour to the SPRT, which put it on the moderators'
                     * flagged list. Ownership still moves for them below, as it
                     * does live through `recordSystemWrite`. */
                    const player = author !== NONE && !isSystemAuthor(author);

                    if (player)
                        counts.set(author, (counts.get(author) ?? 0) + 1);

                    if (pixel.x == null || pixel.y == null) continue;

                    heat.record(pixel.x, pixel.y);

                    // Mirrors record()'s own bookkeeping - see there for why
                    // each step happens where it does.
                    const at = pixelPlacedAt(event.at, pixel);

                    /* NaN, not 0 - `at === null` means this specific ownership
                     * change has no known time, and 0 (epoch) would otherwise
                     * read as a real, ancient timestamp the next reclaim
                     * subtracts against. */
                    const { reclaimed, oldTakenAt } = transferOwnership(
                        ownership,
                        author,
                        pack(pixel.x, pixel.y),
                        at ?? NaN,
                    );

                    if (!player) continue;

                    // `aggregate.ts`'s own rule: the first placement with a time.
                    if (at !== null && !firstAt.has(author))
                        firstAt.set(author, at);

                    let acc = behavior.get(author);
                    if (!acc) {
                        acc = emptyBehavior();
                        behavior.set(author, acc);
                    }

                    recordColor(acc, pixel.color);
                    recordInterval(acc, at);
                    recordTrajectory(acc, pixel.x, pixel.y);

                    if (reclaimed && at !== null) {
                        // oldTakenAt belongs to the previous owner's own
                        // acquisition - NaN means this replay never learned
                        // when that happened. Still a reclaim, just one whose
                        // latency nothing here can compute.
                        recordReclaim(
                            acc,
                            Number.isNaN(oldTakenAt) ? null : at - oldTakenAt,
                        );
                    }
                }
            }

            if (territory) {
                try {
                    territory.finish(sampledFrom);
                } catch (err) {
                    territory = null;
                    this.territoryFailed(err);
                }
            }

            const result: SeedResult = {
                game,
                counts,
                firstAt,
                behavior,
                ownership,
                heat,
                territory: territory?.ledger ?? null,
                playedFor: territory?.played ?? new Map(),
            };

            /* Another season is live: a start reset this one away while the
             * replay ran. Parked rather than dropped while that start can
             * still fail, for `restore` to fold in if this season comes back;
             * dropped once it has gone through (`settle`). */
            if (this.game !== game) {
                if (this.restorable === game) this.orphan = result;
                return;
            }

            this.merge(result);
        })();

        return this.seeding;
    }

    /** Folds a finished replay into the live maps of its season. */
    private merge({
        counts,
        firstAt,
        behavior,
        ownership,
        heat,
        territory,
        playedFor,
    }: SeedResult) {
        if (territory) this.territory.absorb(territory.scoreboard());

        /* By time, not "fill the gaps": the boot's rebuild only saw surviving
         * pixels, so where the replay knows of a later placement it is the
         * truth - and anything placed live since the boot is later still. */
        for (const [author, played] of playedFor)
            notePlayedAt(this.playedFor, author, played.tag, played.at);

        /* The replay's are from before the boot, so earlier than anything
         * counted live meanwhile. */
        for (const [author, at] of firstAt) {
            const live = this.firstAt.get(author);
            if (live === undefined || at < live) this.firstAt.set(author, at);
        }

        /* Merge rather than replace: placements landing while the replay
         * ran are already in `this.placed` and must not be dropped. The heat
         * map adds up the same way - live flush windows were counted into it
         * meanwhile, and the replay's own stop at `end` is what keeps the two
         * from counting one window twice. */
        for (const [author, count] of counts) {
            this.placed.set(author, (this.placed.get(author) ?? 0) + count);
        }
        this.heat.add(heat.cells());

        /* Behaviour and ownership do not get the same additive merge -
         * an accumulator is not a counter, and correctly combining two
         * of them (Welford's parallel-variance formula, extended to the
         * trajectory covariance too) is real enough machinery that it is
         * not worth it for what this buys: the replay's version simply
         * wins for any author or pixel it touched. The gap this leaves is
         * narrow and one-sided - only a placement landing in the few
         * hundred milliseconds a boot's replay takes, for an author or
         * pixel the replay also covers, has its contribution to these
         * two maps (not to `placed`, which stays exact) quietly
         * overwritten rather than merged in. */
        for (const [author, acc] of behavior) {
            this.behavior.set(author, acc);
        }
        for (const [id, state] of ownership) {
            this.ownership.set(id, state);
        }
    }

    /**
     * Current standings, ordered the same way the finished-season rows are.
     *
     * One pass over the canvas - at the size cap that is 1.5M entries, so the
     * route caches this rather than rebuilding per request.
     */
    public standings(canvas: CanvasService): LiveStanding[] {
        const survived = new Map<bigint, number>();
        const tags = new Map<bigint, { tag: bigint | null; at: number }>();

        for (const meta of canvas.pixels.values()) {
            /* A mode's pixels belong to no player. `aggregate.ts` already
             * skipped them, so the live board listed a system id the final
             * one never would, and reshuffled when the season ended. */
            if (meta.author === null || isSystemAuthor(meta.author)) continue;

            survived.set(meta.author, (survived.get(meta.author) ?? 0) + 1);

            /* The tag of their latest pixel, as the aggregated rows take the
             * tag of the latest placement - not of whichever pixel the map
             * happened to yield last. `placedAt` is sign-encoded (negative
             * is a bound), so its magnitude is the time either way. */
            const at = Math.abs(meta.placedAt ?? 0);
            const seen = tags.get(meta.author);
            if (!seen || at >= seen.at)
                tags.set(meta.author, { tag: meta.tag, at });
        }

        const users = new Set(
            [...this.placed.keys(), ...survived.keys()].filter(
                (user) => !isSystemAuthor(user),
            ),
        );
        const rows: LiveStanding[] = [];

        for (const user of users) {
            rows.push({
                user,
                placed: this.placed.get(user) ?? 0,
                survived: survived.get(user) ?? 0,
                tag: tags.get(user)?.tag ?? null,
            });
        }

        /* Same deterministic ordering the aggregated rows use - placed, then
         * the earlier first placement, then id - so a season does not appear
         * to reshuffle the moment it ends. It used to break ties on
         * `survived`, which the final ranking never looks at, and two players
         * level on placements swapped places at the end. An author with no
         * known time sorts first, as aggregate.ts's 0 does. The id tie-break
         * is what makes it total - orderBy compares bigints with `<`/`>`, so
         * it ranks them by value rather than as text. */
        return orderBy(
            rows,
            ["placed", (row) => this.firstAt.get(row.user) ?? 0, "user"],
            ["desc", "asc", "asc"],
        );
    }
}
