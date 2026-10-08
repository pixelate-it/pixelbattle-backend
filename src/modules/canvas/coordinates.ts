import { MAX_CANVAS_AREA, type Point } from "./types";

/**
 * The canvas' coordinate primitives.
 *
 * A pixel is named by a signed `(x, y)` fixed to the canvas' top-left corner
 * as the season started - see the contract in AGENTS.md. Two representations
 * exist below it, both private to this process:
 *
 * - a **buffer offset**, because `colors` is a flat array and an array has to
 *   be indexed by a non-negative integer;
 * - a **packed key**, for the structures that must survive a resize - the
 *   `pixels` map, the heat map, the publisher's queue, a rollback's tracked
 *   set. A resize moves every buffer offset; it moves no coordinate, so it
 *   moves no packed key.
 *
 * Neither leaves the process. Neither is in the protocol, the recording or the
 * database. That is the whole difference from the origin scheme this replaces.
 */

/**
 * Half the packed space, so a coordinate of -1 stays a positive key.
 *
 * 32768 against a per-axis canvas cap of 4096 is eight times the room the game
 * can ever ask for, in each direction.
 */
const BIAS = 1 << 15;

/** Row length of the packed space. */
const STRIDE = 1 << 16;

/**
 * The furthest a coordinate may sit from the season's origin in any direction.
 *
 * Not a limit the game can reach: a canvas is capped at 4096 per axis, so the
 * only way past this would be a season expanded away from its start dozens of
 * times over. Checked anyway, because the failure it prevents is silent - a
 * key that wraps lands on another pixel rather than erroring.
 */
export const COORDINATE_LIMIT = BIAS;

/**
 * Whether a size and a corner describe a window the canvas could ever have:
 * an allocation under `MAX_CANVAS_AREA`, and every pixel in it inside what
 * `pack` can round-trip.
 *
 * One test for every place a window arrives from disk unchecked - a replayed
 * `Resize`, a snapshot's own window, the live canvas' `reframe` - so a
 * corrupted one is refused the same way wherever it turns up.
 */
export function isValidWindow(
    width: number,
    height: number,
    minX: number,
    minY: number,
): boolean {
    return (
        Number.isInteger(width) &&
        Number.isInteger(height) &&
        Number.isInteger(minX) &&
        Number.isInteger(minY) &&
        width > 0 &&
        height > 0 &&
        width * height <= MAX_CANVAS_AREA &&
        minX >= -COORDINATE_LIMIT &&
        minY >= -COORDINATE_LIMIT &&
        minX + width <= COORDINATE_LIMIT &&
        minY + height <= COORDINATE_LIMIT
    );
}

/**
 * One number naming a coordinate, stable across every resize.
 *
 * The result is exactly a `uint32`: `STRIDE` and `BIAS` are chosen so the
 * whole biased space fits, which keeps it a small integer for a `Map` key and
 * lets it be stored in a typed array if that is ever wanted.
 */
export function pack(x: number, y: number): number {
    if (
        x < -BIAS ||
        x >= BIAS ||
        y < -BIAS ||
        y >= BIAS ||
        !Number.isInteger(x) ||
        !Number.isInteger(y)
    )
        throw new RangeError(`coordinate out of packable range: ${x},${y}`);

    return (y + BIAS) * STRIDE + (x + BIAS);
}

/** The x a packed key names. */
export function unpackX(key: number): number {
    return (key % STRIDE) - BIAS;
}

/** The y a packed key names. */
export function unpackY(key: number): number {
    return Math.floor(key / STRIDE) - BIAS;
}

/** Both halves, for the callers that want the pair rather than one axis. */
export function unpack(key: number): Point {
    return { x: unpackX(key), y: unpackY(key) };
}
