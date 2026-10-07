import type { GameMode, ModeContext } from "../types";
import { isSystemAuthor } from "../authors";

export interface DecayConfig {
    ageMs: number;
    stepFraction: number;
    maxPerTick: number;
    scanTicks: number;
    tickMs: number;
}

type Ctx = ModeContext<DecayConfig>;

const WHITE = 0xffffff;

/**
 * How close to white counts as arrived.
 *
 * Fading by a fraction of what is left never actually gets there, and a pixel
 * one shade off white would go on being rewritten for the rest of the season.
 */
const DONE_THRESHOLD = 4;

/** Where the sweeping scan has got to. Ephemeral: a restart starts the pass over. */
const CURSOR = "cursor";

const channels = (color: number) => [
    (color >> 16) & 0xff,
    (color >> 8) & 0xff,
    color & 0xff,
];

const nearlyWhite = (color: number) =>
    channels(color).every((channel) => 0xff - channel <= DONE_THRESHOLD);

/** One step of the given colour towards white, snapping home at the end. */
function step(color: number, fraction: number): number {
    const [r, g, b] = channels(color).map((channel) =>
        Math.round(channel + (0xff - channel) * fraction),
    );

    const next = (r! << 16) | (g! << 8) | b!;

    /* A step that rounds to no change at all would rewrite this pixel into
     * every delta from here to the end of the season. */
    return next === color || nearlyWhite(next) ? WHITE : next;
}

/**
 * Ages abandoned art towards white.
 *
 * Holds nothing between ticks that matters: what fades and what does not is
 * decided by `PixelMeta.placedAt`, which the canvas already keeps and the
 * recording already restores. The only state is a scan cursor, and losing it
 * costs one restarted pass.
 *
 * The canvas is walked in slices rather than scanned whole. A full pass at the
 * size cap is 1.5M reads, and doing that every second to find a few hundred
 * pixels would be the most expensive thing on the server; one pass is spread
 * over `scanTicks` so the cost per tick is flat.
 *
 * Note what sets the actual pace: painting a pixel restamps it, so a faded
 * pixel is young again and cannot fade a second time until `ageMs` has passed
 * again. The colour therefore steps once per `ageMs`, not once per pass - and
 * a player touching it puts it back to the beginning, which is the whole
 * mechanic. `scanTicks` only decides how evenly the work is spread.
 */
export const decay: GameMode<DecayConfig> = {
    id: "decay",
    traits: ["paints"],
    tickMs: 1000,

    onTick(ctx: Ctx) {
        const { canvas, config } = ctx;
        const total = canvas.width * canvas.height;
        if (!total) return;

        const slice = Math.max(1, Math.ceil(total / config.scanTicks));
        const start = ((ctx.scratch.get(CURSOR) as number) ?? 0) % total;
        const cutoff = Date.now() - config.ageMs;

        const changes: { x: number; y: number; color: number }[] = [];

        for (let offset = 0; offset < slice; offset++) {
            if (changes.length >= config.maxPerTick) break;

            /* The cursor walks the canvas as a rectangle, so it counts rows
             * and columns rather than coordinates - the corner is what turns
             * one into the other, and it is not the origin once a season has
             * grown leftwards or upwards. */
            const cell = (start + offset) % total;
            const x = canvas.minX + (cell % canvas.width);
            const y = canvas.minY + Math.floor(cell / canvas.width);

            const meta = canvas.getPixel(x, y);
            if (!meta) continue;

            /* Another mode's pixel - an Infection blot - is one the painter
             * will refuse (see `Painter.mayWrite`), and queuing it anyway
             * spent this tick's `maxPerTick` on writes that never happen: a
             * slice dominated by a blot faded no player pixel at all. */
            if (isSystemAuthor(meta.author) && meta.author !== ctx.author)
                continue;

            const color = canvas.getColor(x, y);
            if (nearlyWhite(color)) continue;

            /* No time at all means the pixel came back from a rollback,
             * whose original paint time is long gone - not enough to start
             * ageing something out from under a player. Left alone; one touch
             * gives it a real time. */
            if (meta.placedAt === null || meta.placedAt > cutoff) continue;

            changes.push({
                x: meta.x,
                y: meta.y,
                color: step(color, config.stepFraction),
            });
        }

        ctx.scratch.set(CURSOR, (start + slice) % total);

        if (changes.length) ctx.paint(changes);
    },
};
