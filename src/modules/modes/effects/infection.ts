import type { GameMode, ModeContext } from "../types";
import { pack, unpackX, unpackY } from "@modules/canvas";

export interface InfectionConfig {
    color: number;
    baseRate: number;
    referenceArea: number;
    decay: number;
    maxPerTick: number;
    maxAreaFraction: number;
    referenceOnline: number;
    respawnDelayMs: number;
    seedCount: number;
    tickMs: number;
}

type Ctx = ModeContext<InfectionConfig>;

/**
 * How many samples a tick may waste on pixels that turned out to be cured
 * before it gives up and compacts. Generous: a tick that wants n pixels and
 * finds mostly stale entries is exactly the situation compaction fixes.
 */
const SAMPLE_ATTEMPTS_PER_PIXEL = 8;

/** Ticks between full sweeps of the blot for cured pixels. */
const COMPACT_EVERY = 60;

/** Candidate sites considered when seeding a new outbreak. */
const SEED_CANDIDATES = 12;

/** Half-width of the window a candidate site is judged by. */
const SEED_PROBE_RADIUS = 6;

/**
 * State kept between ticks.
 *
 * `infected` is the whole of what has to survive a restart, and it does not
 * survive one - it is rebuilt from the canvas, because a pixel this mode
 * painted is a pixel whose author is this mode. That is the entire persistence
 * story: nothing is written anywhere except the canvas, and the recording
 * already carries authorship.
 *
 * It may hold ids that are no longer infected. Nothing cleans it eagerly - see
 * `sample`.
 */
interface State {
    infected: number[];
    /** Position of each id in `infected`, for O(1) removal. */
    index: Map<number, number>;
    /** When the blot last died out, for the respawn delay. */
    extinctSince: number | null;
    /** Fractional pixels carried between ticks - see `budget`. */
    carry: number;
    ticks: number;
}

function state(ctx: Ctx): State {
    let current = ctx.scratch.get("state") as State | undefined;

    if (!current) {
        current = {
            infected: [],
            index: new Map(),
            extinctSince: null,
            carry: 0,
            ticks: 0,
        };
        ctx.scratch.set("state", current);
    }

    return current;
}

const add = (s: State, id: number) => {
    if (s.index.has(id)) return;

    s.index.set(id, s.infected.length);
    s.infected.push(id);
};

/** Swap-remove, so the array stays dense and sampling stays uniform. */
function drop(s: State, id: number) {
    const at = s.index.get(id);
    if (at === undefined) return;

    const last = s.infected.pop()!;
    s.index.delete(id);

    if (last !== id) {
        s.infected[at] = last;
        s.index.set(last, at);
    }
}

const isInfected = (ctx: Ctx, id: number) =>
    ctx.canvas.getPixel(unpackX(id), unpackY(id))?.author === ctx.author;

/**
 * Rebuilds the blot from the canvas.
 *
 * The only reader of durable state this mode has. Used on boot, and again
 * after an expansion - `resize` carries authorship across, so re-deriving is
 * both simpler and more obviously correct than remapping ids by hand.
 */
function derive(ctx: Ctx) {
    const s = state(ctx);

    s.infected = [];
    s.index = new Map();

    /* Walks what is painted rather than every addressable pixel: `pixels` is
     * sparse, an infected pixel is by definition one somebody painted, and its
     * key is already the key this mode holds its blot by. */
    for (const [key, meta] of ctx.canvas.pixels)
        if (meta.author === ctx.author) add(s, key);

    /* Deliberately not reset: a blot that came back from the recording is not
     * extinct, and one that was extinct before the restart restarts its wait
     * rather than skipping it. Both are the harmless direction. */
    s.extinctSince = s.infected.length ? null : s.extinctSince;
}

/**
 * Drops cured pixels from the blot in one pass.
 *
 * Cheap next to a canvas scan - it walks what the mode is holding, not the
 * canvas - and it is what keeps `infected.length` an honest measure of the
 * blot's size, which the growth rate depends on.
 */
function compact(ctx: Ctx) {
    const s = state(ctx);
    const alive = s.infected.filter((id) => isInfected(ctx, id));

    s.infected = alive;
    s.index = new Map(alive.map((id, at) => [id, at]));
}

/**
 * A random pixel that really is still infected, dropping any that are not.
 *
 * This is what makes curing free: a player closes over an infected pixel and
 * `setPixel` rewrites its author, and the mode finds out here rather than
 * being told. Nothing has to notify it, which matters because a notification
 * only arrives if every write site remembers to send one - and a rollback, a
 * moderator fill or another mode are all write sites.
 */
function sample(ctx: Ctx, attempts: number): number | null {
    const s = state(ctx);

    for (let attempt = 0; attempt < attempts; attempt++) {
        if (!s.infected.length) return null;

        const id = s.infected[Math.floor(Math.random() * s.infected.length)]!;
        if (isInfected(ctx, id)) return id;

        drop(s, id);
    }

    return null;
}

/**
 * A neighbouring pixel that is on the canvas, not already infected, and not
 * already claimed earlier in this tick.
 *
 * `queued` is not an optimisation. A tick chooses every pixel it wants before
 * any of them are painted, so without it the same free neighbour can be
 * claimed several times over - which costs the sweep's budget once per copy
 * and writes the same id repeatedly into the delta, while the blot grows by
 * one.
 */
function target(
    ctx: Ctx,
    from: number,
    queued: ReadonlySet<number>,
): number | null {
    const x = unpackX(from);
    const y = unpackY(from);

    /* Asked of the canvas rather than compared against width/height: the
     * canvas no longer starts at (0, 0) once a season has been expanded left
     * or up, so an edge is wherever `contains` says it is. */
    const options: number[] = [];

    if (ctx.canvas.contains(x - 1, y)) options.push(pack(x - 1, y));
    if (ctx.canvas.contains(x + 1, y)) options.push(pack(x + 1, y));
    if (ctx.canvas.contains(x, y - 1)) options.push(pack(x, y - 1));
    if (ctx.canvas.contains(x, y + 1)) options.push(pack(x, y + 1));

    /* Shuffled rather than scanned in order: always trying left first gives
     * the blot a direction, and a blot that drifts is a blot that walks off
     * the interesting part of the canvas. */
    for (let i = options.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [options[i], options[j]] = [options[j]!, options[i]!];
    }

    for (const id of options)
        if (!isInfected(ctx, id) && !queued.has(id)) return id;

    return null;
}

/**
 * How many pixels the blot may take this tick.
 *
 * Two slowdowns, both deliberate. Growth falls off with the blot's own size,
 * so an outbreak is alarming and an epidemic is survivable - without it the
 * canvas is gone in one unattended night. And it scales with how many people
 * are online, down to a standstill at nobody: a blot that grows while the game
 * is empty is a blot players wake up to and cannot have fought.
 *
 * `carry` keeps the fractional remainder. Without it any rate below one pixel
 * per tick floors to zero and a large blot stops growing altogether rather
 * than growing slowly.
 */
function budget(ctx: Ctx): number {
    const s = state(ctx);
    const { config } = ctx;

    if (ctx.online <= 0) return 0;

    const area = Math.max(s.infected.length, 1);
    const canvasArea = ctx.canvas.width * ctx.canvas.height;

    if (s.infected.length >= canvasArea * config.maxAreaFraction) return 0;

    const rate =
        config.baseRate *
        (config.referenceArea / area) ** config.decay *
        Math.min(1, ctx.online / config.referenceOnline);

    const wanted = rate * (config.tickMs / 1000) + s.carry;
    const whole = Math.floor(wanted);

    s.carry = wanted - whole;

    return Math.min(whole, config.maxPerTick);
}

/**
 * Picks somewhere to start over, preferring empty stretches of canvas.
 *
 * Not uniformly random: sooner or later uniform lands in the middle of
 * somebody's finished piece, and a mechanic that is supposed to feel like
 * weather starts feeling like it picked a target.
 */
function seedSite(ctx: Ctx): number | null {
    const { width, height, minX, minY } = ctx.canvas;
    let best: number | null = null;
    let bestArt = Infinity;

    for (let candidate = 0; candidate < SEED_CANDIDATES; candidate++) {
        const x = minX + Math.floor(Math.random() * width);
        const y = minY + Math.floor(Math.random() * height);

        let art = 0;
        for (let dy = -SEED_PROBE_RADIUS; dy <= SEED_PROBE_RADIUS; dy++) {
            for (let dx = -SEED_PROBE_RADIUS; dx <= SEED_PROBE_RADIUS; dx++) {
                const nx = x + dx;
                const ny = y + dy;
                if (!ctx.canvas.contains(nx, ny)) continue;

                /* `!= null` catches the absent entry too: a blank pixel is
                 * not art, and reading `undefined !== null` as art made every
                 * empty stretch of canvas look exactly as busy as a finished
                 * drawing - which is the whole judgement this is making. */
                if (ctx.canvas.getPixel(nx, ny)?.author != null) art++;
            }
        }

        if (art < bestArt) {
            bestArt = art;
            best = pack(x, y);
        }
    }

    return best;
}

function respawn(ctx: Ctx) {
    const s = state(ctx);
    const now = Date.now();

    if (s.extinctSince === null) {
        s.extinctSince = now;
        return;
    }

    if (now - s.extinctSince < ctx.config.respawnDelayMs) return;

    const origin = seedSite(ctx);
    if (origin === null) return;

    const x = unpackX(origin);
    const y = unpackY(origin);
    const seed: { x: number; y: number; color: number }[] = [];

    /* A small clump rather than one pixel: a single pixel is invisible on a
     * canvas this size, and players would only notice the outbreak once it had
     * a head start nobody saw it get. */
    for (let i = 0; i < ctx.config.seedCount; i++) {
        const nx = x + (i % 2);
        const ny = y + Math.floor(i / 2);
        if (!ctx.canvas.contains(nx, ny)) continue;

        seed.push({ x: nx, y: ny, color: ctx.config.color });
    }

    /* Only the prefix `paint` actually landed - the sweep's shared budget can
     * run out mid-seed, same as it can mid-spread (see the growth path
     * below), and marking a pixel infected that was never written would leave
     * `infected.length` overstating the blot until the next compaction. */
    const painted = ctx.paint(seed);
    if (!painted) return;

    for (const pixel of seed.slice(0, painted)) add(s, pack(pixel.x, pixel.y));
    s.extinctSince = null;

    ctx.log.info({ x, y, seeded: painted }, "infection.outbreak");
}

export const infection: GameMode<InfectionConfig> = {
    id: "infection",
    traits: ["paints"],
    /* A blot spreads across faded pixels. Without this Entropy would work as a
     * firebreak - paint something, abandon it, and the rot it turns into stops
     * the infection dead - which is not a rule anybody wrote down and not one
     * a player could ever guess. The reverse is not true: Entropy leaves
     * infected pixels alone, and they are never old anyway, since spreading
     * restamps them. */
    overrides: ["decay"],
    tickMs: 1000,

    onStart(ctx) {
        /* A blank canvas has nothing to derive from, so the first outbreak is
         * just the respawn path with its wait already served. */
        state(ctx).extinctSince = Date.now() - ctx.config.respawnDelayMs;
    },

    onRecover: derive,
    onExpand: derive,

    onTick(ctx) {
        const s = state(ctx);
        s.ticks++;

        if (s.ticks % COMPACT_EVERY === 0) compact(ctx);

        if (!s.infected.length) {
            /* The array can be entirely stale - every pixel cured since the
             * last compaction - so confirm before declaring an outbreak over. */
            compact(ctx);
            if (!s.infected.length) return respawn(ctx);
        }

        s.extinctSince = null;

        const wanted = budget(ctx);
        if (!wanted) return;

        const attempts = wanted * SAMPLE_ATTEMPTS_PER_PIXEL;
        const spread: { x: number; y: number; color: number }[] = [];
        const queued = new Set<number>();
        let used = 0;

        while (spread.length < wanted && used < attempts) {
            used++;

            const from = sample(ctx, 1);
            if (from === null) break;

            const to = target(ctx, from, queued);
            /* Enclosed, or every way out already claimed this tick. Either way
             * there is nothing to gain from this pixel right now. */
            if (to === null) continue;

            queued.add(to);
            spread.push({
                x: unpackX(to),
                y: unpackY(to),
                color: ctx.config.color,
            });
        }

        if (!spread.length) {
            // Nothing found in a whole tick's worth of tries: the blot is
            // mostly stale, and a compaction now is cheaper than next tick's.
            if (used >= attempts) compact(ctx);
            return;
        }

        /* Painted as one call so the budget is spent atomically, then tracked
         * from what actually landed - `paint` refuses anything another mode
         * owns or anything past the sweep's allowance. */
        const painted = ctx.paint(spread);
        for (const pixel of spread.slice(0, painted))
            add(s, pack(pixel.x, pixel.y));
    },

    publicState(ctx) {
        const s = state(ctx);

        /* Where the blot is is deliberately not published. The size of it is
         * what a player decides against - whether it is worth fighting, and
         * whether the canvas is still worth painting on - and the deadline is
         * what stops a full clean-up looking like a win. A map of the front
         * would only be worth having to a client automating placements
         * against it. */
        return {
            infection: {
                infected: s.infected.length,
                /* Only while it is actually gone. `extinctSince` is left
                 * standing from an earlier outbreak once a new one is
                 * running, so the count is what decides, not the timestamp. */
                respawnAt:
                    !s.infected.length && s.extinctSince !== null
                        ? s.extinctSince + ctx.config.respawnDelayMs
                        : undefined,
            },
        };
    },
};
