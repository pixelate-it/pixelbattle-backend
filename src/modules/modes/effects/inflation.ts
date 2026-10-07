import { unpackX, unpackY } from "@modules/canvas";
import { isSystemAuthor } from "../authors";
import type { GameMode, ModeContext } from "../types";

export interface InflationConfig {
    startSide: number;
    maxSide: number;
    step: number;
    growAt: number;
    shrinkBelow: number;
    shrinkMaxMs: number;
    shrinkMinMs: number;
    tickMs: number;
}

type Ctx = ModeContext<InflationConfig>;

/**
 * State between ticks.
 *
 * `held` is a tally of painted pixels by author, kept up to date from
 * `onPlaced` so a crossing is noticed the moment it happens, and rebuilt from
 * the canvas every tick so it cannot drift. Neither half is enough alone: the
 * incremental one only sees the write sites that remember to announce
 * themselves, and the rebuild only sees the canvas once a second.
 *
 * `shrinkAt` is a deadline, not a countdown - it exists only while the share
 * is short, and is dropped the moment somebody crosses back over.
 */
interface State {
    held: Map<bigint, number>;
    /**
     * Who `held` currently credits each painted pixel to.
     *
     * Kept so `onPlaced` can tell a pixel changing hands from a pixel simply
     * being repainted by the author who already had it - without it, an
     * overwrite only ever adds to the new owner's count and never takes the
     * pixel back off whoever it belonged to, so the tally only grows and
     * `share()` reads too high until the next tick's full `census()` fixes it.
     */
    owner: Map<number, bigint>;
    shrinkAt: number | null;
}

function state(ctx: Ctx): State {
    let current = ctx.scratch.get("state") as State | undefined;

    if (!current) {
        current = { held: new Map(), owner: new Map(), shrinkAt: null };
        ctx.scratch.set("state", current);
    }

    return current;
}

/**
 * Rebuilds the tally, and who it credits each pixel to, from the canvas.
 *
 * O(painted) rather than O(area) - `pixels` holds an entry only for a pixel
 * somebody painted - so at this mode's sizes it is a few thousand entries at
 * worst and can be afforded every tick.
 *
 * A mode's own pixels are skipped: a system author is not a player and cannot
 * hold the canvas up, but its pixels still count towards the area everyone is
 * measured against. Infection running alongside this one therefore works
 * against every player at once, which is the honest reading.
 */
function census(ctx: Ctx): Pick<State, "held" | "owner"> {
    const held = new Map<bigint, number>();
    const owner = new Map<number, bigint>();

    for (const [id, meta] of ctx.canvas.pixels) {
        const author = meta.author;
        if (author === null || isSystemAuthor(author)) continue;

        held.set(author, (held.get(author) ?? 0) + 1);
        owner.set(id, author);
    }

    return { held, owner };
}

/** The largest share one player holds, as a fraction of the whole canvas. */
function share(ctx: Ctx): number {
    const s = state(ctx);
    const area = ctx.canvas.width * ctx.canvas.height;
    if (!area) return 0;

    let best = 0;
    for (const count of s.held.values()) if (count > best) best = count;

    return best / area;
}

/**
 * How long the canvas waits before cutting, at its current size.
 *
 * Interpolated between the two configured bounds across the whole range the
 * canvas can occupy: the bigger it is, the less patience it has. That is what
 * keeps the size from wandering - the further it climbs above what the leader
 * can hold, the faster it comes back.
 */
function delay(ctx: Ctx): number {
    const { startSide, maxSide, shrinkMinMs, shrinkMaxMs } = ctx.config;

    const span = maxSide - startSide;
    const at = span > 0 ? (ctx.canvas.width - startSide) / span : 0;

    return Math.round(
        shrinkMaxMs +
            (shrinkMinMs - shrinkMaxMs) * Math.min(Math.max(at, 0), 1),
    );
}

/**
 * Whether `width`/`height` is a size this mode's own steps could have
 * produced: square, within its floor and ceiling, and a whole number of
 * steps off `startSide`. See `onRecover` for what this is for.
 */
export function onLadder(
    config: InflationConfig,
    width: number,
    height: number,
): boolean {
    if (width !== height) return false;

    const { startSide, maxSide, step: size } = config;
    if (width < startSide || width > maxSide) return false;

    return (width - startSide) % (size * 2) === 0;
}

/**
 * Asks for the canvas to change by one step, if there is anywhere to go.
 *
 * Always centred: the canvas and the frame it lives in share a centre, and any
 * other anchor would make "safe in the middle" false on one side.
 */
function step(ctx: Ctx, direction: 1 | -1): boolean {
    const { startSide, maxSide, step: size } = ctx.config;

    const side = ctx.canvas.width + direction * size * 2;
    if (side > maxSide || side < startSide) return false;

    ctx.requestResize(side, side, "center");

    return true;
}

export const inflation: GameMode<InflationConfig> = {
    id: "inflation",
    /* The canvas size is this mode's to decide, and the trait is exclusive -
     * two modes moving the same pixels to different places is undefined
     * rather than merely surprising. It is also what stops an admin resizing
     * by hand underneath it. */
    traits: ["relocates"],
    tickMs: 1000,

    onStart(ctx) {
        /* The season may have been scheduled at any size; this mode owns the
         * number, so it takes it to the floor it was configured with. */
        const { startSide } = ctx.config;

        if (ctx.canvas.width !== startSide || ctx.canvas.height !== startSide)
            ctx.requestResize(startSide, startSide, "center");
    },

    /**
     * Nothing to rebuild that a tick will not rebuild anyway: the tally comes
     * off the canvas and the deadline is a wait this season is welcome to
     * start over.
     *
     * The size is a different question, and scratch cannot answer it - it
     * starts empty whether this is a process restart mid-season (the canvas
     * is exactly where this mode's own ticks left it) or the mode joining a
     * season for the first time (the canvas is whatever size it happens to
     * be, chosen by nobody who was thinking about this mode). `onLadder`
     * tells the two apart instead: while this mode is running, nothing else
     * may touch the canvas size (the trait is exclusive, and
     * `GameService.expand` refuses while a mode is relocating), so only the
     * second case can land off the sizes this mode's own steps can reach.
     */
    onRecover(ctx) {
        Object.assign(state(ctx), census(ctx));

        if (!onLadder(ctx.config, ctx.canvas.width, ctx.canvas.height)) {
            const { startSide } = ctx.config;
            ctx.requestResize(startSide, startSide, "center");
        }
    },

    onExpand(ctx) {
        Object.assign(state(ctx), census(ctx));
    },

    /**
     * Notices a crossing the instant it happens.
     *
     * Growth has to answer the placement, not the next poll - a player puts
     * down the pixel that takes them past a quarter and the canvas is expected
     * to react to *that*. The tally is patched here rather than recounted,
     * because this runs on every write on the canvas.
     *
     * The resize itself still waits for the sweep to release the canvas (see
     * `ModeContext.requestResize`), so "instant" is within a sweep at worst.
     */
    onPlaced(ctx, ids) {
        const s = state(ctx);

        for (const id of ids) {
            const author =
                ctx.canvas.getPixel(unpackX(id), unpackY(id))?.author ?? null;
            const previous = s.owner.get(id);

            /* Give up the pixel before taking it, so a repaint by the same
             * author is a no-op rather than a second credit for one pixel. */
            if (previous !== undefined && previous !== author) {
                const count = s.held.get(previous) ?? 0;
                if (count <= 1) s.held.delete(previous);
                else s.held.set(previous, count - 1);
                s.owner.delete(id);
            }

            if (author === null || isSystemAuthor(author)) continue;
            if (previous === author) continue;

            s.held.set(author, (s.held.get(author) ?? 0) + 1);
            s.owner.set(id, author);
        }

        /* Only upwards, and only past the growth line. A placement can just as
         * easily take somebody *below* it by painting over the leader, but
         * that starts a countdown rather than an instant change, and the tick
         * is where countdowns live. */
        if (share(ctx) >= ctx.config.growAt) {
            s.shrinkAt = null;
            step(ctx, 1);
        }
    },

    onTick(ctx) {
        const s = state(ctx);

        // Rebuilt every tick so the incremental tally cannot drift.
        Object.assign(s, census(ctx));

        const current = share(ctx);

        if (current >= ctx.config.growAt) {
            s.shrinkAt = null;
            step(ctx, 1);
            return;
        }

        if (current >= ctx.config.shrinkBelow) {
            /* Between the two thresholds, if a season configured them apart.
             * The canvas neither grows nor starts counting - this is the only
             * place it can stand still. */
            s.shrinkAt = null;
            return;
        }

        // Nowhere left to fall: the floor is the size the season opened at.
        if (ctx.canvas.width <= ctx.config.startSide) {
            s.shrinkAt = null;
            return;
        }

        const now = Date.now();

        if (s.shrinkAt === null) {
            s.shrinkAt = now + delay(ctx);
            return;
        }

        if (now < s.shrinkAt) return;

        /* Re-armed straight away rather than cleared, at the delay the *new*
         * size earns. A canvas that is still short of the share is still
         * falling, and a moment of "no countdown" between two cuts is a moment
         * the panel tells players the opposite. Cleared only when there is
         * nowhere left to fall. */
        s.shrinkAt = step(ctx, -1) ? Date.now() + delay(ctx) : null;
    },

    publicState(ctx) {
        const s = state(ctx);

        /* Deliberately no word on *who* the leader is. The share and the
         * countdown are what a player decides against; naming the holder would
         * mostly serve whoever wanted to paint over exactly their block. */
        return {
            inflation: {
                side: ctx.canvas.width,
                maxSide: ctx.config.maxSide,
                // Tenths of a percent: enough to watch it move, no floats.
                share: Math.round(share(ctx) * 1000),
                shrinkAt: s.shrinkAt ?? undefined,
            },
        };
    },
};
