import { config } from "@core/config";

/**
 * Streaming accumulators behind the bot-detection signals in
 * plans/unsteady-hand-plan.md.
 *
 * Shared between the season-end replay (`aggregate.ts`) and the running
 * season's live mirror (`live.ts`), so the two paths can never silently
 * compute the same numbers two different ways - a discrepancy between them
 * would be indistinguishable from an actual bug in one of them.
 *
 * Every field here is O(1) to update per placement and carries no raw
 * history, by design - it should be possible to hold one of these per active
 * player for a whole season without the memory scaling with how much they
 * placed, only with how many players there are.
 */
export interface BehaviorAccumulator {
    /** Colour histogram - entropy is derived from this at read time. */
    colorCounts: Map<number, number>;
    /** The colour of the immediately preceding placement, for run-rate. */
    lastColor: number | null;
    /** Placements whose colour matched their immediately preceding one. */
    sameColorRuns: number;

    /* Welford accumulators (mean/M2, not sum/sum²) for the interval between
     * this account's own placements and for reclaim latency - see
     * `recordInterval`/`recordReclaim`. Not sum-of-squares: epoch-ms-sized
     * values lose precision squared. */
    intervalCount: number;
    intervalMean: number;
    intervalM2: number;
    /** The previous placement's time, to compute the interval to this one. */
    prevAt: number | null;

    reclaimCount: number;
    /** Of those, how many landed under `config.stats.reclaimFastThresholdMs`. */
    fastReclaimCount: number;
    reclaimLatencyCount: number;
    reclaimLatencyMean: number;
    reclaimLatencyM2: number;

    /* Online covariance accumulators correlating placement order against
     * (x, y) - see `trajectoryCorrelation`. `placementCount` is this
     * accumulator's own order index, not borrowed from a caller's counter,
     * so it stays correct regardless of who is calling `recordTrajectory`. */
    placementCount: number;
    trajectoryN: number;
    meanI: number;
    meanX: number;
    meanY: number;
    m2I: number;
    m2X: number;
    m2Y: number;
    cIX: number;
    cIY: number;
}

/** A freshly-seen account's accumulator, every field at its neutral start. */
export function emptyBehavior(): BehaviorAccumulator {
    return {
        colorCounts: new Map(),
        lastColor: null,
        sameColorRuns: 0,
        intervalCount: 0,
        intervalMean: 0,
        intervalM2: 0,
        prevAt: null,
        reclaimCount: 0,
        fastReclaimCount: 0,
        reclaimLatencyCount: 0,
        reclaimLatencyMean: 0,
        reclaimLatencyM2: 0,
        placementCount: 0,
        trajectoryN: 0,
        meanI: 0,
        meanX: 0,
        meanY: 0,
        m2I: 0,
        m2X: 0,
        m2Y: 0,
        cIX: 0,
        cIY: 0,
    };
}

/** Folds one new sample into a Welford mean/variance accumulator. */
function updateWelford(
    count: number,
    mean: number,
    m2: number,
    value: number,
): { count: number; mean: number; m2: number } {
    const nextCount = count + 1;
    const delta = value - mean;
    const nextMean = mean + delta / nextCount;
    const nextM2 = m2 + delta * (value - nextMean);

    return { count: nextCount, mean: nextMean, m2: nextM2 };
}

/**
 * Colour-entropy and run-rate inputs.
 *
 * `color` is guarded rather than asserted: `PixelData.color` is a
 * non-optional proto3 scalar and never actually absent on the wire, but the
 * generated `$Properties` type carries it as optional anyway (see the same
 * note in `record.ts`), and the live path's caller passes a plain `number`
 * that this stays compatible with either way.
 */
export function recordColor(
    acc: BehaviorAccumulator,
    color: number | null | undefined,
) {
    if (color == null) return;

    acc.colorCounts.set(color, (acc.colorCounts.get(color) ?? 0) + 1);
    if (acc.lastColor === color) acc.sameColorRuns++;
    acc.lastColor = color;
}

/** Interval-between-own-placements variance input. `at === null` is a
 * delta with no recorded timestamp - skipped rather than treated as zero. */
export function recordInterval(acc: BehaviorAccumulator, at: number | null) {
    if (at !== null && acc.prevAt !== null) {
        const welford = updateWelford(
            acc.intervalCount,
            acc.intervalMean,
            acc.intervalM2,
            at - acc.prevAt,
        );
        acc.intervalCount = welford.count;
        acc.intervalMean = welford.mean;
        acc.intervalM2 = welford.m2;
    }
    if (at !== null) acc.prevAt = at;
}

/**
 * Records one reclaim - the caller has already decided this placement
 * qualifies as one (see `aggregate.ts`'s and `live.ts`'s own reclaim
 * detection, which needs per-pixel ownership state neither replay shares,
 * so it stays local to each).
 */
export function recordReclaim(acc: BehaviorAccumulator, latencyMs: number) {
    acc.reclaimCount++;
    if (latencyMs < config.stats.reclaimFastThresholdMs) acc.fastReclaimCount++;

    const welford = updateWelford(
        acc.reclaimLatencyCount,
        acc.reclaimLatencyMean,
        acc.reclaimLatencyM2,
        latencyMs,
    );
    acc.reclaimLatencyCount = welford.count;
    acc.reclaimLatencyMean = welford.mean;
    acc.reclaimLatencyM2 = welford.m2;
}

/** Placement-order-vs-position covariance input. */
export function recordTrajectory(
    acc: BehaviorAccumulator,
    x: number,
    y: number,
) {
    acc.placementCount++;
    const i = acc.placementCount;

    acc.trajectoryN++;
    const n = acc.trajectoryN;

    const dI = i - acc.meanI;
    acc.meanI += dI / n;
    const dX = x - acc.meanX;
    acc.meanX += dX / n;
    const dY = y - acc.meanY;
    acc.meanY += dY / n;

    acc.m2I += dI * (i - acc.meanI);
    acc.m2X += dX * (x - acc.meanX);
    acc.m2Y += dY * (y - acc.meanY);

    acc.cIX += dI * (x - acc.meanX);
    acc.cIY += dI * (y - acc.meanY);
}

/**
 * Shannon entropy, in bits, of a colour histogram.
 *
 * High and the palette is being drawn from close to uniformly at random -
 * suspicious past a placement-count floor, unremarkable below it (two
 * placements of two different colours score the maximum possible entropy).
 * Reading that judgement into a threshold is deliberately not this
 * function's job - see plans/unsteady-hand-plan.md Phase 5 and 6.
 *
 * The total is summed from `counts` itself rather than taken as a second
 * parameter on purpose: a caller's own placement counter and this histogram
 * are two declarations of the same number that would eventually drift apart
 * - and did, right at `LiveStats.seed()`'s merge boundary, where `placed` is
 * merged additively but the colour histogram is not (see the comment there).
 * A count this function derives itself cannot disagree with itself.
 */
export function colorEntropy(counts: Map<number, number>): number {
    let total = 0;
    for (const count of counts.values()) total += count;
    if (total === 0) return 0;

    let entropy = 0;
    for (const count of counts.values()) {
        const p = count / total;
        entropy -= p * Math.log2(p);
    }

    return entropy;
}

/** `null` below the sample floor Welford needs to mean anything. */
export function stdDev(count: number, m2: number): number | null {
    if (count < 2) return null;
    return Math.sqrt(m2 / count);
}

/**
 * max(|corr(order, x)|, |corr(order, y)|) - how strongly placement order
 * predicts position. Close to 1 is a raster-like scan; see the same caveat
 * as `colorEntropy` about where judgement belongs.
 */
export function trajectoryCorrelation(
    acc: BehaviorAccumulator,
): number | null {
    if (acc.trajectoryN < 2) return null;
    if (acc.m2I === 0) return null;

    const corrX =
        acc.m2X === 0 ? 0 : acc.cIX / Math.sqrt(acc.m2I * acc.m2X);
    const corrY =
        acc.m2Y === 0 ? 0 : acc.cIY / Math.sqrt(acc.m2I * acc.m2Y);

    return Math.max(Math.abs(corrX), Math.abs(corrY));
}

/**
 * 95% Wilson score interval for a proportion `k` of `n` - see
 * plans/unsteady-hand-plan.md Phase 6.
 *
 * Not `k/n ± margin`: that normal-approximation interval is unusable exactly
 * where it matters most, small `n`, because it can extend past [0, 1] and its
 * width does not actually shrink to reflect "we have no idea" the way this
 * one's does. At `n=1` this covers almost the whole [0, 1] range on its own -
 * "not enough data" falls out of the formula, it is not a floor anyone has to
 * remember to check first.
 *
 * `null` only at `n=0`, where no proportion exists to have an opinion about.
 */
export function wilsonInterval(
    k: number,
    n: number,
    z = 1.96,
): { lower: number; upper: number } | null {
    if (n === 0) return null;

    const p = k / n;
    const z2 = z * z;
    const denominator = 1 + z2 / n;
    const center = (p + z2 / (2 * n)) / denominator;
    const margin =
        (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denominator;

    return {
        lower: Math.max(0, center - margin),
        upper: Math.min(1, center + margin),
    };
}

/**
 * Whether an account's season row clears the calibrated bar on the two
 * signals real data actually separated on (see Phase 5's calibration notes -
 * `trajectoryCorrelation` is deliberately not part of this: the same
 * calibration run found no separation in it as implemented).
 *
 * Two independent flags, not one combined score: an account tripping both is
 * a stronger case than either alone, and that is a moderator's judgement to
 * make from the two booleans, not a weighted formula this function should be
 * guessing at.
 */
export interface BehaviorFlags {
    /** Wilson lower bound on reclaimCount/placed exceeds the calibrated bar. */
    highReclaimRate: boolean;
    /** Wilson upper bound on sameColorRuns/runOpportunities is under the bar. */
    lowRunRate: boolean;
}

export function flagBehavior(
    reclaimCount: number,
    placed: number,
    sameColorRuns: number,
    runOpportunities: number,
): BehaviorFlags {
    const z = config.stats.wilsonConfidenceZ;
    const reclaim = wilsonInterval(reclaimCount, placed, z);
    const run = wilsonInterval(sameColorRuns, runOpportunities, z);

    return {
        highReclaimRate:
            reclaim !== null &&
            reclaim.lower > config.stats.reclaimRateFlagThreshold,
        lowRunRate:
            run !== null && run.upper < config.stats.runRateFlagThreshold,
    };
}

/**
 * Wald's Sequential Probability Ratio Test, for the live side of the plan
 * (`LiveStats` - `flagBehavior` above is the persisted side's Wilson
 * interval, a different tool for a different question; see Phase 6 in
 * plans/unsteady-hand-plan.md for why each got the one it did).
 *
 * `"undecided"` is a real third answer, not a rounding of the other two - a
 * fresh account is *supposed* to read this way until enough placements have
 * gone by to clear one of the two log-likelihood-ratio boundaries. Forcing a
 * binary answer early is exactly the small-sample mistake `flagBehavior`'s
 * Wilson interval exists to avoid on the persisted side.
 *
 * The three-way split needs `p0`/`p1` - what "ordinary" and what
 * "suspicious" mean as event probabilities, not just a bar the ratio has to
 * clear - see `config.stats.sprt*` for where those numbers come from.
 */
export type SprtVerdict = "suspicious" | "ordinary" | "undecided";

export function sprtVerdict(
    k: number,
    n: number,
    p0: number,
    p1: number,
    alpha: number,
    beta: number,
): SprtVerdict {
    if (n === 0) return "undecided";

    /* Closed form for a Bernoulli SPRT: each of the n trials contributes
     * log(p1/p0) if it was a "success" and log((1-p1)/(1-p0)) if it wasn't,
     * and summing those independently of their order is exactly what k and
     * n already capture - no per-observation state needed beyond what
     * flagBehavior already reads. */
    const llr =
        k * Math.log(p1 / p0) + (n - k) * Math.log((1 - p1) / (1 - p0));

    const upperBound = Math.log((1 - beta) / alpha);
    const lowerBound = Math.log(beta / (1 - alpha));

    if (llr >= upperBound) return "suspicious";
    if (llr <= lowerBound) return "ordinary";
    return "undecided";
}

export interface LiveSprtFlags {
    reclaimRate: SprtVerdict;
    runRate: SprtVerdict;
}

export function sprtBehavior(
    reclaimCount: number,
    placed: number,
    sameColorRuns: number,
    runOpportunities: number,
): LiveSprtFlags {
    const { sprt } = config.stats;

    return {
        reclaimRate: sprtVerdict(
            reclaimCount,
            placed,
            sprt.reclaimRateP0,
            sprt.reclaimRateP1,
            sprt.alpha,
            sprt.beta,
        ),
        runRate: sprtVerdict(
            sameColorRuns,
            runOpportunities,
            sprt.runRateP0,
            sprt.runRateP1,
            sprt.alpha,
            sprt.beta,
        ),
    };
}
