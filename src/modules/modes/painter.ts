import { pack } from "@modules/canvas/coordinates";
import type { CanvasService } from "@modules/canvas/service";
import { isSystemAuthor } from "./authors";
import type { ExtraPixel } from "./types";

/**
 * The writing end of a sweep: enforces ownership and the shared pixel budget,
 * and remembers what actually landed so it can be broadcast as one frame.
 *
 * Writes go straight to the canvas rather than being buffered, because the
 * whole sweep already runs inside one `canvas.exclusive()` - and going through
 * the canvas immediately is what lets a later mode in the same sweep see the
 * earlier one's pixels as taken.
 */
export class Painter {
    private readonly written = new Set<number>();
    private remaining: number;

    /** Set for the duration of one mode's `onTick`. */
    private author: bigint | null = null;
    private overrides: ReadonlySet<bigint> = new Set();

    constructor(
        private readonly canvas: CanvasService,
        budget: number,
    ) {
        this.remaining = budget;
    }

    /**
     * Hands the brush to one mode. Everything painted until the next call is
     * attributed to `author`.
     */
    bind(author: bigint, overrides: ReadonlySet<bigint>) {
        this.author = author;
        this.overrides = overrides;
    }

    /** Takes the brush away, so a stray `paint` outside a tick cannot land. */
    release() {
        this.author = null;
        this.overrides = new Set();
    }

    /**
     * Whether this mode may write over what is already at a pixel.
     *
     * A mode may paint over blank canvas, over a player's work (that is the
     * entire point of a mode like Infection) and over its own. What it may not
     * touch is *another mode's* pixels, unless it named that mode in
     * `overrides` - otherwise two modes on one canvas quietly fight, and which
     * one wins depends on the order the registry happens to list them in.
     */
    private mayWrite(author: bigint | null): boolean {
        if (author === null) return true;
        if (author === this.author) return true;

        return isSystemAuthor(author) ? this.overrides.has(author) : true;
    }

    paint(pixels: Iterable<ExtraPixel>): number {
        if (this.author === null)
            throw new Error("ctx.paint() is only available inside onTick");

        let painted = 0;

        for (const pixel of pixels) {
            if (this.remaining <= 0) break;

            // Out of bounds, or a stale id from before an expansion.
            if (!this.canvas.contains(pixel.x, pixel.y)) continue;

            /* A blank pixel has no entry and belongs to nobody, which is
             * exactly what a mode is usually painting onto - reading absence
             * as "not on the canvas" would have stopped Infection spreading
             * anywhere it had not already been. */
            const current = this.canvas.getPixel(pack(pixel.x, pixel.y));
            if (!this.mayWrite(current?.author ?? null)) continue;

            this.canvas.setPixel({
                x: pixel.x,
                y: pixel.y,
                color: pixel.color,
                author: this.author,
                /* Never a tag. A mode is not a team, and letting one carry a
                 * tag would put a season's tag war in the hands of whatever
                 * paints fastest. */
                tag: null,
            });

            this.written.add(pack(pixel.x, pixel.y));
            this.remaining--;
            painted++;
        }

        return painted;
    }

    /** Everything this sweep wrote, for one broadcast and one notification. */
    commit(): ReadonlySet<number> {
        this.release();

        return this.written;
    }
}
