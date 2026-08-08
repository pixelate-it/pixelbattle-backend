import type { ModeId } from "@shared";

/**
 * The author id a mode writes its pixels under.
 *
 * Per mode rather than one for "the server", and that is what makes several
 * painting modes able to share a canvas: each one can pick its own pixels back
 * out of `canvas.pixels` (which is how a mode's state survives a restart at
 * all - see the plan's §1.1) and can tell its own work from another's.
 *
 * A real author is a snowflake, and a snowflake is never a small number: its
 * high bits are a timestamp. The same property already carries the NONE = 0n
 * sentinel in `stats/aggregate.ts`. The whole 1..255 range is reserved here so
 * that adding a mode never means revisiting the filters that exclude these.
 */
export const SYSTEM_AUTHORS = {
    infection: 1n,
    decay: 2n,
    gravity: 3n,
    tide: 4n,
} as const satisfies Partial<Record<ModeId | string, bigint>>;

const SYSTEM_AUTHOR_MAX = 256n;

/**
 * Whether a pixel was painted by a mode rather than by a player.
 *
 * Anything reading authorship for a *player-facing* purpose has to ask this:
 * a season's leaderboard, its achievements, a rollback's targets. A mode that
 * out-places every human is not a contender, it is the weather.
 */
export const isSystemAuthor = (author: bigint | null | undefined): boolean =>
    author != null && author > 0n && author < SYSTEM_AUTHOR_MAX;

/** The reserved author for a mode, or null for one that never paints. */
export function systemAuthorFor(id: string): bigint | null {
    return (SYSTEM_AUTHORS as Record<string, bigint | undefined>)[id] ?? null;
}
