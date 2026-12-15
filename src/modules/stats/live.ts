import { orderBy } from "es-toolkit";
import type { CanvasService, PixelMeta } from "@modules/canvas";
import {
    pack,
    unpackX,
    unpackY,
    pixelPlacedAt,
    readRecordingEvents,
    recordingPath,
} from "@modules/canvas";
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
import type { LiveDetector } from "@core/anticheat";
import { Heatmap, type HeatmapSnapshot } from "./heatmap";

/** What `LiveStats.capture` hands back. Opaque to everyone but `restore`. */
export interface LiveSnapshot {
    placed: Map<bigint, number>;
    firstAt: Map<bigint, number>;
    detector?: LiveDetector;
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
    detector?: LiveDetector;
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

const NONE = 0n;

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

    private detector?: LiveDetector;

    constructor(
        private readonly createDetector?: () => LiveDetector,
        private readonly reportFailure: (err: unknown) => void = () => {},
    ) {
        this.detector = createDetector?.();
    }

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
     * paid before the boot, not the placement counts, the observations and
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

    /** A placement is committed before observation. Keep its ACK on failure. */
    private observe(
        author: bigint,
        x: number,
        y: number,
        color: number | undefined,
        at: number,
        player: boolean,
    ) {
        try {
            this.detector?.record(author, x, y, color, at, player);
        } catch (err) {
            this.reportFailure(err);
        }
    }

    public record(
        author: bigint,
        x: number,
        y: number,
        color: number,
        at: number = Date.now(),
    ) {
        this.placed.set(author, (this.placed.get(author) ?? 0) + 1);
        if (!this.firstAt.has(author)) this.firstAt.set(author, at);

        if (this.detector) this.observe(author, x, y, color, at, true);
    }

    /** Fills and restores are writes without an additional player placement. */
    public recordSystemWrite(
        author: bigint | null,
        x: number,
        y: number,
        at: number = Date.now(),
    ) {
        if (this.detector)
            this.observe(author ?? NONE, x, y, undefined, at, false);
    }

    public flaggedLive() {
        return this.detector?.flaggedLive() ?? [];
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
        this.detector?.resize(window);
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
            detector: this.detector,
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
        this.detector = snapshot.detector;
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
     * season: the parked result is the old season's state and heat array, and the replay itself ran on to the end of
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
        this.detector = this.createDetector?.();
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
     * Restore season totals and the optional observer from one recording.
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
             * back - its standings and observations short of every placement
             * before the boot, with nothing left to reseed them. Kept apart,
             * the replay can simply finish and decide at the end. */
            const counts = new Map<bigint, number>();
            const firstAt = new Map<bigint, number>();
            const detector = this.createDetector?.();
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
                    detector?.resize(event);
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

                    const player = author !== NONE && !isSystemAuthor(author);

                    if (player)
                        counts.set(author, (counts.get(author) ?? 0) + 1);

                    if (pixel.x == null || pixel.y == null) continue;

                    heat.record(pixel.x, pixel.y);

                    // Mirrors record()'s own bookkeeping - see there for why
                    // each step happens where it does.
                    const at = pixelPlacedAt(event.at, pixel);

                    detector?.record(
                        author,
                        pixel.x,
                        pixel.y,
                        pixel.color,
                        at,
                        player,
                    );

                    if (!player) continue;

                    // `aggregate.ts`'s own rule: the first placement with a time.
                    if (at !== null && !firstAt.has(author))
                        firstAt.set(author, at);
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
                detector,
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
        detector,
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

        if (detector) this.detector?.merge(detector);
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
