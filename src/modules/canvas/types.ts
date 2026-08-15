import { clamp } from "es-toolkit";

export interface Point {
    x: number;
    y: number;
}

export interface Size {
    width: number;
    height: number;
}

/**
 * Largest canvas, in pixels, that a recording can still express.
 *
 * A resize keyframe carries the whole painted canvas in a *single* chunk, and
 * anything past 64 MiB is rejected as corrupt by both `readChunks` and
 * molten's own reader - which would truncate the recording from that offset
 * on. Worst case a PixelData costs ~34 bytes (id, color, and two 64-bit
 * snowflakes), so 64 MiB runs out at ~1.97M pixels; this leaves headroom for
 * a fully-painted canvas and a future field. The per-axis 4096 bound still
 * applies on top, so a wide canvas trades height for width.
 */
export const MAX_CANVAS_AREA = 1_500_000;

/* Where the existing artwork sits inside the grown canvas. The admin picks
 * this when expanding, so a season can grow towards whichever side still has
 * room for new art. */
export const CANVAS_ANCHORS = [
    "top-left",
    "top-right",
    "bottom-left",
    "bottom-right",
    "center",
] as const;

export type CanvasAnchor = (typeof CANVAS_ANCHORS)[number];

/* Fraction of the spare space that ends up *before* the old content on each
 * axis - 0 pins it to the start, 1 to the end, 0.5 splits it. */
const ANCHOR_FACTORS: Record<CanvasAnchor, Point> = {
    "top-left": { x: 0, y: 0 },
    "top-right": { x: 1, y: 0 },
    "bottom-left": { x: 0, y: 1 },
    "bottom-right": { x: 1, y: 1 },
    center: { x: 0.5, y: 0.5 },
};

/**
 * Where the old canvas' top-left corner lands inside the new one. Pure and
 * total: a non-growing axis simply yields offset 0 rather than a negative
 * shift, so a degenerate call can never produce out-of-bounds coordinates.
 */
export function anchorOffset(
    anchor: CanvasAnchor,
    from: Size,
    to: Size,
): Point {
    const factor = ANCHOR_FACTORS[anchor];

    const spareX = Math.max(to.width - from.width, 0);
    const spareY = Math.max(to.height - from.height, 0);

    return {
        x: clamp(Math.floor(spareX * factor.x), 0, spareX),
        y: clamp(Math.floor(spareY * factor.y), 0, spareY),
    };
}

export interface Pixel {
    /* Where the pixel is, in the season's own coordinates - signed, fixed to
     * the canvas as the season started, and moved by no resize. How that
     * becomes a place in memory is the canvas' private business; see
     * `coordinates.ts`. */
    x: number;
    y: number;
    author: bigint | null;
    tag: bigint | null;
    color: number;
}

export type PixelMeta = Omit<Pixel, "color"> & {
    /**
     * When the pixel was painted, in epoch ms - or null when nothing is known.
     *
     * It used to be signed, a negative value meaning an *upper bound*: the
     * pixel was painted at some unknown point before `-placedAt`. Two things
     * produced one, and neither exists any more. A keyframe restated the
     * canvas and could only prove its pixels were there by the time it was
     * written; keyframes are gone (see molten's README). A rollback restored
     * artwork whose original time was long gone; it writes null now, which is
     * the honest answer and always was.
     *
     * So a time is a time. Every consumer that had to ask whether it could
     * trust one - the API's `placedAtExact`, decay's eligibility check - now
     * only asks whether there is one, and null is a state they already had to
     * handle for a pixel that was never painted.
     *
     * Still one number per pixel rather than a time plus a flag: at 1.5M
     * pixels a second field costs another ~12 MB, and `pixels` is already the
     * canvas' dominant allocation (see BENCHMARKS.md section 2).
     */
    placedAt: number | null;
};

/**
 * How many pixels ride in one `Batch` frame.
 *
 * A revert or a mode sweep can touch tens of thousands at once, and one
 * envelope per pixel would be tens of thousands of frames; one envelope for
 * all of them would be a message no client wants to decode in a single tick.
 */
export const BROADCAST_CHUNK = 4096;
