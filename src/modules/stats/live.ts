import { orderBy } from "es-toolkit";
import type { CanvasService } from "@modules/canvas";
import {
    pack,
    pixelPlacedAt,
    readRecordingEvents,
    recordingPath,
} from "@modules/canvas";
import { unpackX, unpackY } from "@modules/canvas";
import { isSystemAuthor } from "@modules/modes";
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
import { Heatmap } from "./heatmap";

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
    private ownership = new Map<
        number,
        { owner: bigint; previousOwner: bigint; takenAt: number }
    >();

    /** Per-pixel placement counts for the running season. */
    public readonly heat = new Heatmap();

    /** Which game the counts belong to, so a season change cannot go unnoticed. */
    private game: bigint | null = null;

    private seeding: Promise<void> | null = null;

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
        const id = pack(x, y);
        const previous = this.ownership.get(id);
        const oldOwner = previous?.owner ?? NONE;
        const oldPreviousOwner = previous?.previousOwner ?? NONE;
        const oldTakenAt = previous?.takenAt ?? 0;

        /* Same rule as aggregate.ts's reclaim detection: a different real
         * author has to have held the pixel in between, or this is not a
         * reclaim - just an ordinary placement, or a mod fill everyone
         * repainting over would otherwise be flagged for. */
        const reclaimed =
            author !== oldOwner &&
            author === oldPreviousOwner &&
            oldOwner !== NONE &&
            !isSystemAuthor(oldOwner);

        if (author !== oldOwner) {
            this.ownership.set(id, {
                owner: author,
                previousOwner: oldOwner,
                takenAt: at,
            });
        }

        return { reclaimed, oldTakenAt };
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

    /** Drops everything, for a season that has just started. */
    public reset(
        game: bigint | null,
        width = 0,
        height = 0,
        minX = 0,
        minY = 0,
    ) {
        this.placed = new Map();
        this.behavior = new Map();
        this.ownership = new Map();
        this.game = game;
        this.seeding = null;
        this.heat.reset(width, height, minX, minY);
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
    ): Promise<void> {
        if (this.game === game && this.seeding) return this.seeding;

        this.reset(game, size.width, size.height, size.minX, size.minY);

        this.seeding = (async () => {
            const counts = new Map<bigint, number>();
            const behavior = new Map<bigint, BehaviorAccumulator>();
            const ownership = new Map<
                number,
                { owner: bigint; previousOwner: bigint; takenAt: number }
            >();

            for await (const event of readRecordingEvents(
                recordingPath(filename),
                end !== undefined ? { end } : undefined,
            )) {
                /* Abandon the replay the moment it stops describing the season
                 * this mirror is holding.
                 *
                 * Nobody awaits `seed()` - `StatsService.create()` fires it with
                 * `void` - so it runs for as long as the recording takes while
                 * the rest of the server carries on. `reset()` is what a season
                 * start calls, and it swaps out all four structures below
                 * synchronously; it cannot cancel this loop, and until this
                 * check existed it did not need to. The replay went on writing
                 * the *old* season's pixels into `this.heat` (which
                 * `GET /heatmap.png` is serving for the new one) and then merged
                 * every old player's counts, behaviour accumulators and pixel
                 * ownership into the new season's maps - wrong standings, wrong
                 * SPRT triage, wrong heat map, for the whole of the new season's
                 * run.
                 *
                 * Once per chunk is exactly enough: `reset()` is synchronous, so
                 * the only place it can land is an await, and the only await in
                 * here is this loop's own. */
                if (this.game !== game) return;

                if (event.type === "resize") {
                    this.heat.resize(
                        event.width,
                        event.height,
                        event.minX,
                        event.minY,
                    );
                    continue;
                }

                if (event.type !== "delta") continue;

                for (const pixel of event.changes) {
                    if (pixel.x != null && pixel.y != null)
                        this.heat.record(pixel.x, pixel.y);
                    if (pixel.author == null) continue;

                    const author =
                        typeof pixel.author === "number"
                            ? BigInt(pixel.author)
                            : pixel.author.toBigInt();

                    /* A mode's pixels are not a player's - `aggregate.ts` skips
                     * them the same way. Counted here, a restart ranked the
                     * mode first on the live board and handed its very regular
                     * behaviour to the SPRT, which put it on the moderators'
                     * flagged list. */
                    if (!author || isSystemAuthor(author)) continue;

                    counts.set(author, (counts.get(author) ?? 0) + 1);

                    if (pixel.x == null || pixel.y == null) continue;

                    // Mirrors record()'s own bookkeeping - see there for why
                    // each step happens where it does.
                    const at = pixelPlacedAt(event.at, pixel);

                    let acc = behavior.get(author);
                    if (!acc) {
                        acc = emptyBehavior();
                        behavior.set(author, acc);
                    }

                    recordColor(acc, pixel.color);
                    recordInterval(acc, at);
                    recordTrajectory(acc, pixel.x, pixel.y);

                    const id = pack(pixel.x, pixel.y);
                    const previous = ownership.get(id);
                    const oldOwner = previous?.owner ?? NONE;
                    const oldPreviousOwner = previous?.previousOwner ?? NONE;
                    const oldTakenAt = previous?.takenAt ?? 0;

                    if (
                        at !== null &&
                        author !== oldOwner &&
                        author === oldPreviousOwner &&
                        oldOwner !== NONE &&
                        !isSystemAuthor(oldOwner)
                    ) {
                        // oldTakenAt belongs to oldOwner's own acquisition -
                        // NaN means this replay never learned when that
                        // happened. Still a reclaim, just one whose latency
                        // nothing here can compute.
                        recordReclaim(
                            acc,
                            Number.isNaN(oldTakenAt) ? null : at - oldTakenAt,
                        );
                    }

                    if (author !== oldOwner) {
                        ownership.set(id, {
                            owner: author,
                            previousOwner: oldOwner,
                            /* NaN, not 0 - `at === null` means this specific
                             * ownership change has no known time, and 0 (epoch)
                             * would otherwise read as a real, ancient
                             * timestamp the next reclaim subtracts against. */
                            takenAt: at ?? NaN,
                        });
                    }
                }
            }

            /* And once more before any of it is published. The loop can finish
             * on its last chunk in the same turn a season start lands, so the
             * per-chunk check above never gets to see it. */
            if (this.game !== game) return;

            /* Merge rather than replace: placements landing while the replay
             * ran are already in `this.placed` and must not be dropped. */
            for (const [author, count] of counts) {
                this.placed.set(author, (this.placed.get(author) ?? 0) + count);
            }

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
        })();

        return this.seeding;
    }

    /**
     * Current standings, ordered the same way the finished-season rows are.
     *
     * One pass over the canvas - at the size cap that is 1.5M entries, so the
     * route caches this rather than rebuilding per request.
     */
    public standings(canvas: CanvasService): LiveStanding[] {
        const survived = new Map<bigint, number>();
        const tags = new Map<bigint, bigint | null>();

        for (const meta of canvas.pixels.values()) {
            /* A mode's pixels belong to no player. `aggregate.ts` already
             * skipped them, so the live board listed a system id the final
             * one never would, and reshuffled when the season ended. */
            if (meta.author === null || isSystemAuthor(meta.author)) continue;

            survived.set(meta.author, (survived.get(meta.author) ?? 0) + 1);
            tags.set(meta.author, meta.tag);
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
                tag: tags.get(user) ?? null,
            });
        }

        /* Same deterministic ordering the aggregated rows use, so a season
         * does not appear to reshuffle the moment it ends. The id tie-break is
         * what makes it total - orderBy compares bigints with `<`/`>`, so it
         * ranks them by value rather than as text. */
        return orderBy(
            rows,
            ["placed", "survived", "user"],
            ["desc", "desc", "asc"],
        );
    }
}
