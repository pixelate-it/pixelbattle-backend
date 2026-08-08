import { Cooldown } from "@utils/cooldown";

/**
 * How long a player must wait between placements, keyed by user id.
 *
 * Lives here rather than inside `pixel.op.ts` because the placement handler is
 * no longer the only thing that needs it: a socket announces the deadline it
 * owes on connect (`UserState.cooldown_until`), so that a client which has just
 * reloaded does not have to discover the wait by being refused.
 *
 * The constructor argument is only the sweep interval for expired entries - the
 * duration of any given cooldown comes from `game.cooldown` at `set()` time,
 * plus whatever penalty the timing heuristic added.
 */
export const placementCooldown = new Cooldown<bigint>(15000);

/**
 * The deadline this user is still waiting on, or `undefined` if none.
 *
 * Asked of `has()` first: `Cooldown.get` hands back the stored timestamp
 * without checking whether it has passed, and a deadline in the past is not a
 * cooldown - it is one that has already run out and simply has not been swept
 * yet.
 */
export function cooldownUntil(userId: bigint): number | undefined {
    return placementCooldown.has(userId)
        ? placementCooldown.get(userId)
        : undefined;
}
