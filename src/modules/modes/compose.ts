import { partition } from "es-toolkit";
import { pack } from "@modules/canvas";
// Leaf import - see the note in @modules/canvas/operations/pixel.op.ts.
import { MAX_COOLDOWN, MIN_COOLDOWN } from "@modules/game/entity";
import type { BoundMode, ExtraPixel, ModeContext, Placement } from "./types";

export interface ComposedPlacement {
    /** The color to actually write, after every filter has had a turn. */
    color: number;
    /** Pixels to write alongside it, already filtered. */
    extra: ExtraPixel[];
    /** What to charge, clamped. */
    cooldown: number;
}

/**
 * Folds every active mode's opinion into one decision about a placement.
 *
 * The point of the shapes here is that they compose without anybody writing a
 * rule about any particular pair of modes. Each additive slot is a fold with a
 * neutral element, so "this mode doesn't implement that slot" needs no special
 * case and a single mode is just a fold of length one. The cooldown is
 * multiplicative rather than absolute for the same reason: two modes that each
 * return a number would need a tie-break, whereas two that each return a
 * factor simply multiply, and the order they were declared in cannot change
 * the answer.
 *
 * Throws the veto's error rather than returning it - a refusal reaches the
 * client the same way every other placement error does.
 */
export function composePlacement(
    modes: readonly BoundMode[],
    base: number,
    placement: Placement,
): ComposedPlacement {
    /* Clamped here too. An admin's cooldown is held to the range by the
     * route's schema, but a *defaulted* one is not: `config.game.cooldown`
     * reaches a new season's document unchecked, and `GAME_DEFAULT_COOLDOWN=
     * 1_000` parses as 1. Only the modes branch clamped, so a season with no
     * modes - the usual one - ran on a one-millisecond cooldown. */
    if (!modes.length) {
        return { color: placement.color, extra: [], cooldown: clamp(base) };
    }

    for (const mode of modes) {
        const veto = safeCall(mode, "vetoPlacement", () =>
            mode.def.vetoPlacement?.(mode.ctx as ModeContext, placement),
        );
        if (veto) throw veto.error;
    }

    const filter = (color: number) =>
        modes.reduce(
            (current, mode) =>
                safeCall(mode, "filterColor", () =>
                    mode.def.filterColor?.(
                        mode.ctx as ModeContext,
                        current,
                        placement,
                    ),
                ) ?? current,
            color,
        );

    const factor = modes.reduce(
        (product, mode) =>
            product *
            (safeCall(mode, "cooldownFactor", () =>
                mode.def.cooldownFactor?.(mode.ctx as ModeContext, placement),
            ) ?? 1),
        1,
    );

    const penalty = modes.reduce(
        (sum, mode) =>
            sum +
            (safeCall(mode, "cooldownPenalty", () =>
                mode.def.cooldownPenalty?.(mode.ctx as ModeContext, placement),
            ) ?? 0),
        0,
    );

    let cooldown = clamp(base * factor + penalty);

    /* The replacing slot goes last, on top of what the additive ones arrived
     * at. Validation guarantees at most one mode carries it, so `find` is not
     * picking a winner - there is only ever one. */
    const owner = modes.find((mode) => mode.def.resolveCooldown);
    if (owner) {
        const resolved = safeCall(owner, "resolveCooldown", () =>
            owner.def.resolveCooldown!(
                owner.ctx as ModeContext,
                cooldown,
                placement,
            ),
        );
        if (resolved !== undefined) cooldown = clamp(resolved);
    }

    /* Bounds-checked per mode, here rather than left to a caller: a mode may
     * name any coordinate, and `ctx.canvas` is the one thing every mode's
     * context is guaranteed to carry. A pixel a mode invents out of bounds is
     * that mode's bug, not the placement's, so it is dropped and logged
     * against the mode that produced it rather than failing the placement. */
    const extra = modes.flatMap((mode) => {
        const produced =
            safeCall(mode, "expandPlacement", () =>
                mode.def.expandPlacement?.(mode.ctx as ModeContext, placement),
            ) ?? [];
        // Most modes have no `expandPlacement` at all, so skip `partition`'s
        // pair of allocations for the common empty case - this runs once per
        // active mode on every placement.
        if (!produced.length) return [];

        const [valid, invalid] = partition(produced, (pixel) =>
            mode.ctx.canvas.contains(pixel.x, pixel.y),
        );
        if (invalid.length) {
            mode.ctx.log.warn(
                { mode: mode.def.id, invalid },
                "mode.extra_out_of_bounds",
            );
        }
        return valid;
    });

    /* One entry per coordinate.
     *
     * `flatMap` above concatenates what every active mode produced, and nothing
     * stopped two of them naming the same neighbour. The canvas collapses a
     * repeat on its own -
     * `setPixel` writes a coordinate and `changes` is a set - so the recording
     * only ever shows one placement for it, and so does the season-end replay
     * that reads the recording back. Everything counting the list rather than
     * the canvas did not: `pixelsPlaced` was incremented per entry, and
     * `live.record()` was called per entry, giving that account an extra
     * placement, an extra same-colour run and an extra zero-interval sample in
     * the behaviour accumulators. Those are exactly the numbers the SPRT judges,
     * so the live mirror could flag an account the replay of the same recording
     * scores as ordinary - the live-versus-replay disagreement `colorEntropy`
     * was bitten by before.
     *
     * Last writer wins for a duplicated coordinate, which is what the canvas
     * would have shown anyway after both writes - so the final canvas is
     * unchanged and only the counting moves.
     *
     * An extra naming the placement's *own* coordinate is deliberately kept: it
     * is a mode overriding what the player aimed at, and dropping it here would
     * hand the placement's colour the win instead. `pixel.op.ts` is where that
     * one is excluded from the counts, since the placement itself is already
     * counted. */
    const deduped = new Map<number, ExtraPixel>();

    for (const pixel of extra) {
        deduped.set(pack(pixel.x, pixel.y), {
            ...pixel,
            // See GameMode.filterColor: an unfiltered extra is a way around
            // every mode that restricts what may be placed.
            color: filter(pixel.color),
        });
    }

    return {
        color: filter(placement.color),
        extra: [...deduped.values()],
        cooldown,
    };
}

/**
 * Runs one mode's hook and isolates a bug in it from the placement itself -
 * a mode that throws here loses its say for this call rather than costing
 * every player their placement for as long as it stays active, the same rule
 * ModeService.forEach already follows for a sweep tick.
 */
function safeCall<T>(
    mode: BoundMode,
    hook: string,
    run: () => T,
): T | undefined {
    try {
        return run();
    } catch (err) {
        mode.ctx.log.error(
            { err, mode: mode.def.id, hook },
            "mode.compose_failed",
        );
        return undefined;
    }
}

/**
 * Holds a mode-adjusted cooldown to the same range an admin is held to.
 *
 * The line is "a season could have been configured this way by hand". Without
 * it, three modes at half each turn a 15s season into 1.9s - not a discount
 * but a different game, and one the timing heuristics were not written
 * against.
 */
function clamp(cooldown: number) {
    /* Closed, not open: `Math.max(NaN, ...)` is NaN, and a NaN deadline is
     * never later than now, so it would have meant no cooldown at all. */
    if (!Number.isFinite(cooldown)) return MAX_COOLDOWN;

    return Math.min(Math.max(Math.round(cooldown), MIN_COOLDOWN), MAX_COOLDOWN);
}
