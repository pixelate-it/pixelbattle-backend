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

/** `PixelMeta.placedAt` unpacked into something an API response can carry. */
export interface PlacementTime {
    /** Epoch ms. */
    at: number;
    /** False when `at` is only an upper bound - see `PixelMeta.placedAt`. */
    exact: boolean;
}

/** Decodes the signed `placedAt` encoding. Null in, null out. */
export function placementTime(placedAt: number | null): PlacementTime | null {
    if (placedAt === null) return null;

    return placedAt < 0
        ? { at: -placedAt, exact: false }
        : { at: placedAt, exact: true };
}

export type PixelMeta = Omit<Pixel, "color"> & {
    /**
     * When the pixel was painted, in epoch ms. **The sign is meaningful:**
     *
     * - positive - an exact time.
     * - negative - an *upper bound*: the pixel was painted at some unknown
     *   point before `-placedAt`.
     * - null - nothing is known.
     *
     * Epoch ms are always positive, so the sign is free discriminator space and
     * this stays one number per pixel. At 1.5M pixels a second field would cost
     * another ~12 MB, and `pixels` is already the canvas' dominant allocation
     * (see BENCHMARKS.md section 2).
     *
     * Nothing on disk carries a per-pixel time: `PixelData` has no such field,
     * and a chunk's timestamp covers every pixel in it. Deltas are stamped once
     * per `syncTime` flush - close enough to place a pixel on a clock - so a
     * replayed delta hands its timestamp to everything it touches as an exact
     * time. A keyframe only proves its pixels existed by the time it was
     * written, so it hands down a bound instead.
     *
     * Bounds only ever appear after a restart replays a recording containing an
     * expansion: an in-process resize carries the exact values across
     * untouched, and any pixel repainted afterwards gets an exact time back.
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
