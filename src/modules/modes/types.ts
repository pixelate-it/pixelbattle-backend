import type { ModeId, ModeTrait } from "@shared";
import type { WebSocketError } from "@core/errors";
import type { MongoUser } from "@modules/users";
import type { MongoGame } from "@modules/game/entity";
import type { CanvasService } from "@modules/canvas/service";

/**
 * The read-only face of the canvas a mode is given.
 *
 * Deliberately not `CanvasService`: everything a mode writes goes through the
 * context so it lands inside one `exclusive()` under the mode's own author,
 * and the surest way to keep that true is for `setPixel` not to compile.
 */
export type ReadonlyCanvas = Pick<
    CanvasService,
    | "width"
    | "height"
    | "getPixel"
    | "getColor"
    | "startPoint"
    | "startPointXY"
    | "toCanonical"
    | "toLocal"
>;

/**
 * What a mode is handed on every call.
 *
 * Painting, the mode's own scratch state and the online count are not here
 * yet: they belong to the tick, and nothing ticks until `ModeService` exists.
 * Adding them then is additive - no mode written against this shape has to
 * change.
 */
export interface ModeContext<C = unknown> {
    /** This season's config for this mode, already merged with its defaults. */
    readonly config: C;
    readonly game: MongoGame;
    readonly canvas: ReadonlyCanvas;
}

/** A placement a player is attempting, after bounds have been checked. */
export interface Placement {
    id: number;
    color: number;
    user: MongoUser;
}

/** One extra pixel a mode wants written alongside the player's. */
export interface ExtraPixel {
    id: number;
    color: number;
}

/** Why a mode refuses a placement. The error goes back to the client as-is. */
export interface Rejection {
    error: WebSocketError;
}

export interface GameMode<C = unknown> {
    readonly id: ModeId;
    readonly traits: readonly ModeTrait[];

    /**
     * Other modes' pixels this one may overwrite (§1.5 of the plan).
     *
     * Empty by default: a mode leaves another's work alone. Naming one is a
     * decision about how the two seasons' mechanics interact, and it belongs
     * in one place rather than spread across two `onTick`s.
     */
    readonly overrides?: readonly ModeId[];

    // -- additive slots: any number of modes, folded together --------------

    /**
     * Chained, in registry order. Neutral: return `color` unchanged.
     *
     * Note the extra pixels from `expandPlacement` are run through this too,
     * or a mode that mirrors a placement would slip half of it past a mode
     * that restricts colors.
     */
    filterColor?(ctx: ModeContext<C>, color: number, p: Placement): number;

    /**
     * First non-null wins and stops the chain. Neutral: return `null`.
     *
     * Checked before any transformation: a mode that forbids something should
     * judge what the player actually did, not what another mode turned it
     * into.
     */
    vetoPlacement?(ctx: ModeContext<C>, p: Placement): Rejection | null;

    /** Multiplied together. Neutral: `1`. */
    cooldownFactor?(ctx: ModeContext<C>, p: Placement): number;

    /** Summed, in ms. Neutral: `0`. */
    cooldownPenalty?(ctx: ModeContext<C>, p: Placement): number;

    /** Concatenated. Neutral: `[]`. */
    expandPlacement?(ctx: ModeContext<C>, p: Placement): ExtraPixel[];

    // -- replacing slot: at most one mode, applied last ---------------------

    /**
     * Replaces the cooldown outright, given whatever the additive slots
     * arrived at. Requires the `owns-cooldown` trait.
     *
     * This exists because not every mode adjusts: one that swaps the cooldown
     * for a pool of charges has nothing to multiply, and pretending otherwise
     * would have made the algebra a lie the first time it was used.
     */
    resolveCooldown?(
        ctx: ModeContext<C>,
        cooldown: number,
        p: Placement,
    ): number;
}

/** A mode paired with the context built for the season it is running in. */
export interface BoundMode<C = unknown> {
    readonly def: GameMode<C>;
    readonly ctx: ModeContext<C>;
}
