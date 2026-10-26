import { pack, unpackX, unpackY, type PixelMeta } from "@modules/canvas";

/** The knobs a season's territories are played by. */
export interface TerritoryRules {
    /** Side of a square sector, in pixels. */
    sectorSize: number;

    /**
     * How long a pixel has to stand before it counts towards its tag.
     *
     * This is the whole difference between holding a sector and raiding one:
     * a flood that is painted over within this long never counts at all, and
     * a raid has to be defended for this long before it takes anything. It
     * also stands in for a siege timer, which is why there is none.
     */
    maturityMs: number;

    /** Share of a sector's area (inside the canvas) a tag needs to hold it. */
    holdShare: number;

    /**
     * How often `sample` is meant to run. Only used to weigh a sample's
     * score, so a season's total means the same thing whatever the period.
     */
    sampleMs: number;
}

/** The part of the plane the canvas covers, as `CanvasService` keeps it. */
export interface TerritoryWindow {
    minX: number;
    minY: number;
    width: number;
    height: number;
}

/** A tag's running total for the season. */
export interface TerritoryScore {
    /** Sum over samples of `√(sectors held)`, weighed per minute. */
    score: number;
    /** Most sectors held in any one sample. */
    peakSectors: number;
    /** Sectors held as of the last sample. */
    sectors: number;
}

/** One sector as of the last sample, for whoever renders the map. */
export interface SectorView {
    x: number;
    y: number;
    holder: bigint | null;
    /** The holder's mature pixels, as a share of the sector's area. */
    share: number;
    /** The strongest tag that is not the holder, if any. */
    challenger: bigint | null;
    challengerShare: number;
}

/** A pixel waiting to mature. Killed in place rather than dug out of the heap. */
interface Pending {
    key: number;
    tag: bigint;
    matureAt: number;
    dead: boolean;
}

/**
 * The tag a pixel counts for, or null when it counts for nobody.
 *
 * **Must be a pure function of the stored metadata.** The ledger keeps no
 * record of what it counted for each pixel - when a counted pixel is painted
 * over, it asks this again of the old metadata to know what to take back. A
 * rule that could answer differently the second time (a role, a tag's
 * standing) would take back something it never added. Anything of that kind
 * belongs in `sample`'s `active` instead.
 */
export type TerritoryEligibility = (meta: PixelMeta) => bigint | null;

/**
 * The tag a player last placed a pixel under, and when - what the tags'
 * transfer window judges a player by. `at` is -Infinity for a pixel with no
 * known time, so any timed placement is later than it.
 */
export interface PlayedFor {
    tag: bigint;
    at: number;
}

/**
 * Records that `author` played for `tag` at `at`, unless something later is
 * already known. A pixel with no time loses to any pixel with one. The one
 * spelling of "the later placement wins", for the live side and the replay.
 */
export function notePlayedAt(
    played: Map<bigint, PlayedFor>,
    author: bigint,
    tag: bigint,
    at: number | null,
) {
    const time = at ?? -Infinity;
    const known = played.get(author);

    if (known && known.at > time) return;

    played.set(author, { tag, at: time });
}

/** Whether a tag may hold sectors at a given instant. */
export type TerritoryStanding = (tag: bigint, at: number) => boolean;

/**
 * The standing rule for disbanded tags: a tag holds nothing from the moment
 * it is dissolved. One spelling for the live sampler and every replay.
 *
 * @param disbanded when each tag was disbanded, in epoch ms
 */
export function standingFrom(
    disbanded: ReadonlyMap<bigint, number>,
): TerritoryStanding {
    return (tag, at) => {
        const until = disbanded.get(tag);
        return until === undefined || at < until;
    };
}

const MINUTE = 60_000;

/** A sector whose holder a sample changed. */
export interface SectorChange {
    x: number;
    y: number;
    /** The new holder, or null when the sector is nobody's any more. */
    holder: bigint | null;
}

function change(sector: number, holder: bigint | null): SectorChange {
    return { x: unpackX(sector), y: unpackY(sector), holder };
}

/**
 * Who holds which sector, and the score that has bought each tag.
 *
 * One implementation for both callers - the live season, fed from the canvas'
 * writes, and the season-end aggregation, fed from a replay of the recording -
 * so that they cannot drift apart the way two spellings of one rule do.
 *
 * Feed it every change to a pixel through `write`, move time forward with
 * `advance`, and take a reading with `sample`. Holders only change in
 * `sample`, so two callers that sample at the same instants agree on them.
 *
 * Memory: mature pixels cost nothing per pixel - only a count per sector and
 * tag. Whether a pixel was counted is not stored, it follows from the rules:
 * it was if it counts for a tag and is not still waiting to mature. Only the
 * pixels painted within the last `maturityMs` are held individually.
 */
export class TerritoryLedger {
    /** Mature pixels per sector, per tag. Keyed by `pack(sx, sy)`. */
    private counts = new Map<number, Map<bigint, number>>();

    /** Pixels still maturing, by pixel key. The heap holds the same objects. */
    private pending = new Map<number, Pending>();
    private heap: Pending[] = [];

    /** Everything that matured by this moment has been counted. */
    private lastAdvance = -Infinity;

    /** The instant of the last sample, or null before the first. */
    public sampledAt: number | null = null;

    private holders = new Map<number, bigint>();
    private scores = new Map<bigint, TerritoryScore>();

    constructor(
        public readonly rules: TerritoryRules,
        private readonly eligible: TerritoryEligibility,
    ) {}

    /**
     * One pixel changed from `prev` to `next`. Either may be absent - a pixel
     * nobody had painted, or one a contraction cut away.
     *
     * `prev` has to be what this ledger last saw written at `key`; the caller
     * reads it off the canvas before overwriting it.
     */
    public write(key: number, prev?: PixelMeta, next?: PixelMeta) {
        const waiting = this.pending.get(key);

        if (waiting) {
            /* `prev` never matured, so it was never counted - nothing to take
             * back, only an entry to retire. */
            waiting.dead = true;
            this.pending.delete(key);
        } else if (prev) {
            const tag = this.eligible(prev);
            if (tag !== null) this.add(key, tag, -1);
        }

        if (!next) return;

        const tag = this.eligible(next);
        if (tag === null) return;

        const matureAt = this.matureAt(next);

        // Already old enough: a replayed pixel, or one with no time at all.
        if (matureAt <= this.lastAdvance) return this.add(key, tag, 1);

        const entry = { key, tag, matureAt, dead: false };
        this.pending.set(key, entry);
        this.push(entry);
    }

    /** Counts every pixel that has matured by `at`. Time only moves forward. */
    public advance(at: number) {
        if (at <= this.lastAdvance) return;

        while (this.heap.length && this.heap[0]!.matureAt <= at) {
            const entry = this.pop();
            if (entry.dead) continue;

            this.pending.delete(entry.key);
            this.add(entry.key, entry.tag, 1);
        }

        this.lastAdvance = at;
    }

    /**
     * Settles every sector's holder and pays each tag for what it holds.
     *
     * @param window the canvas as it is now; a sector only counts the part of
     * itself the canvas covers, so an edge sector is not impossible to hold.
     * @param active whether a tag may hold anything at all - a disbanded tag
     * keeps its pixels on the canvas but stops holding sectors with them.
     * @param pay false to settle the holders only, paying nothing - for a
     * map shown again after the season it was played in.
     * @returns every sector whose holder changed, with its new holder (null:
     * nobody's any more) - what the live season broadcasts.
     */
    public sample(
        window: TerritoryWindow,
        active: (tag: bigint) => boolean = () => true,
        pay = true,
    ): SectorChange[] {
        const held = new Map<bigint, number>();
        const before = new Map(this.holders);

        // Samples always follow the `advance` to their own instant.
        if (Number.isFinite(this.lastAdvance))
            this.sampledAt = this.lastAdvance;

        for (const [sector, tags] of this.counts) {
            const holder = this.decide(sector, tags, window, active);

            if (holder === null) {
                this.holders.delete(sector);
                continue;
            }

            this.holders.set(sector, holder);
            held.set(holder, (held.get(holder) ?? 0) + 1);
        }

        // A sector whose last pixel went away has no counts left to decide on.
        for (const sector of this.holders.keys())
            if (!this.counts.has(sector)) this.holders.delete(sector);

        const changes: SectorChange[] = [];

        for (const [sector, holder] of this.holders)
            if (before.get(sector) !== holder)
                changes.push(change(sector, holder));

        for (const sector of before.keys())
            if (!this.holders.has(sector)) changes.push(change(sector, null));

        if (pay) this.pay(held);

        return changes;
    }

    private pay(held: Map<bigint, number>) {
        const weight = this.rules.sampleMs / MINUTE;

        for (const score of this.scores.values()) score.sectors = 0;

        for (const [tag, sectors] of held) {
            const score = this.scores.get(tag) ?? {
                score: 0,
                peakSectors: 0,
                sectors: 0,
            };

            score.score += Math.sqrt(sectors) * weight;
            score.peakSectors = Math.max(score.peakSectors, sectors);
            score.sectors = sectors;

            this.scores.set(tag, score);
        }
    }

    /**
     * Starts the counts over from a whole canvas, keeping holders and scores.
     *
     * For the changes that are not one pixel at a time - a season start, a
     * snapshot restore, a contraction, a rollback - where feeding `write` the
     * difference would mean knowing it.
     */
    public rebuild(pixels: Iterable<[number, PixelMeta]>, at: number) {
        this.counts.clear();
        this.pending.clear();
        this.heap = [];
        this.lastAdvance = at;

        for (const [key, meta] of pixels) this.write(key, undefined, meta);
    }

    /** Forgets everything, scores included. For a new season. */
    public clear() {
        this.rebuild([], -Infinity);
        this.holders.clear();
        this.scores.clear();
        this.sampledAt = null;
    }

    /**
     * Adds another ledger's scores to this one's - a boot's replay, which
     * paid every sample before the boot while this one paid those after.
     * The two cover different instants, so they add up; the sectors held
     * now are this ledger's own business and are left alone.
     */
    public absorb(scores: ReadonlyMap<bigint, TerritoryScore>) {
        for (const [tag, other] of scores) {
            const mine = this.scores.get(tag);

            if (!mine) {
                this.scores.set(tag, { ...other, sectors: 0 });
                continue;
            }

            mine.score += other.score;
            mine.peakSectors = Math.max(mine.peakSectors, other.peakSectors);
        }
    }

    public scoreboard(): ReadonlyMap<bigint, TerritoryScore> {
        return this.scores;
    }

    /** Every held sector and its holder, as of the last sample. */
    public *holdings(): Generator<{ x: number; y: number; tag: bigint }> {
        for (const [sector, tag] of this.holders)
            yield { x: unpackX(sector), y: unpackY(sector), tag };
    }

    public holderOf(sx: number, sy: number): bigint | null {
        return this.holders.get(pack(sx, sy)) ?? null;
    }

    /**
     * Every sector anybody has a mature pixel in, plus every sector held as
     * of the last sample. The second matters once a holder's pixels have all
     * been painted over since: it still holds the sector until the next
     * sample says otherwise, and the socket has told every client so.
     */
    public *sectors(window: TerritoryWindow): Generator<SectorView> {
        for (const [sector, holder] of this.holders) {
            if (this.counts.has(sector)) continue;
            if (this.area(sector, window) === 0) continue;

            yield {
                x: unpackX(sector),
                y: unpackY(sector),
                holder,
                share: 0,
                challenger: null,
                challengerShare: 0,
            };
        }

        for (const [sector, tags] of this.counts) {
            const area = this.area(sector, window);
            if (area === 0) continue;

            const holder = this.holders.get(sector) ?? null;
            let challenger: bigint | null = null;
            let challengerCount = 0;

            for (const [tag, count] of tags) {
                if (tag === holder) continue;
                if (
                    count > challengerCount ||
                    (count === challengerCount &&
                        challenger !== null &&
                        tag < challenger)
                ) {
                    challenger = tag;
                    challengerCount = count;
                }
            }

            yield {
                x: unpackX(sector),
                y: unpackY(sector),
                holder,
                share: holder === null ? 0 : (tags.get(holder) ?? 0) / area,
                challenger,
                challengerShare: challengerCount / area,
            };
        }
    }

    /** The sector a pixel coordinate falls in, as `[sx, sy]`. */
    public sectorOf(x: number, y: number): [number, number] {
        const size = this.rules.sectorSize;
        return [Math.floor(x / size), Math.floor(y / size)];
    }

    private decide(
        sector: number,
        tags: Map<bigint, number>,
        window: TerritoryWindow,
        active: (tag: bigint) => boolean,
    ): bigint | null {
        const area = this.area(sector, window);
        if (area === 0) return null;

        const current = this.holders.get(sector) ?? null;
        let best: bigint | null = null;
        let bestCount = 0;

        for (const [tag, count] of tags) {
            if (!active(tag)) continue;

            /* A tie keeps the sector where it is, so a challenger has to
             * overtake rather than draw level; between two challengers the
             * lower id wins, only so the answer does not depend on Map order. */
            if (
                count > bestCount ||
                (count === bestCount &&
                    best !== null &&
                    best !== current &&
                    (tag === current || tag < best))
            ) {
                best = tag;
                bestCount = count;
            }
        }

        if (best === null || bestCount < this.rules.holdShare * area)
            return null;

        return best;
    }

    /** How much of a sector the canvas covers. */
    private area(sector: number, window: TerritoryWindow) {
        const size = this.rules.sectorSize;
        const x0 = unpackX(sector) * size;
        const y0 = unpackY(sector) * size;

        const w =
            Math.min(x0 + size, window.minX + window.width) -
            Math.max(x0, window.minX);
        const h =
            Math.min(y0 + size, window.minY + window.height) -
            Math.max(y0, window.minY);

        return w > 0 && h > 0 ? w * h : 0;
    }

    private add(key: number, tag: bigint, delta: number) {
        const [sx, sy] = this.sectorOf(unpackX(key), unpackY(key));
        const sector = pack(sx, sy);

        let tags = this.counts.get(sector);
        if (!tags) {
            tags = new Map();
            this.counts.set(sector, tags);
        }

        const count = (tags.get(tag) ?? 0) + delta;

        if (count > 0) tags.set(tag, count);
        else tags.delete(tag);

        if (tags.size === 0) this.counts.delete(sector);
    }

    /* A pixel with no time is taken to have stood since before anyone was
     * counting - the same reading the canvas gives null everywhere else. */
    private matureAt(meta: PixelMeta) {
        return meta.placedAt === null
            ? -Infinity
            : meta.placedAt + this.rules.maturityMs;
    }

    // A binary min-heap on `matureAt`. Replayed placements arrive slightly out
    // of order within a flush window, so a plain queue would count late.

    private push(entry: Pending) {
        const heap = this.heap;
        heap.push(entry);

        let i = heap.length - 1;
        while (i > 0) {
            const parent = (i - 1) >> 1;
            if (heap[parent]!.matureAt <= entry.matureAt) break;
            heap[i] = heap[parent]!;
            i = parent;
        }
        heap[i] = entry;
    }

    private pop(): Pending {
        const heap = this.heap;
        const top = heap[0]!;
        const last = heap.pop()!;

        if (heap.length) {
            let i = 0;
            for (;;) {
                const left = 2 * i + 1;
                if (left >= heap.length) break;

                const right = left + 1;
                const child =
                    right < heap.length &&
                    heap[right]!.matureAt < heap[left]!.matureAt
                        ? right
                        : left;

                if (heap[child]!.matureAt >= last.matureAt) break;
                heap[i] = heap[child]!;
                i = child;
            }
            heap[i] = last;
        }

        return top;
    }
}
