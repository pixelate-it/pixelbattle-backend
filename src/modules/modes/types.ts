import type { ModeId, ModeTrait } from "@shared";
import type { ModeState } from "@proto";
import type { WebSocketError } from "@core/errors";
import type { MongoUser } from "@modules/users";
import type { MongoGame } from "@modules/game/entity";
import type { CanvasService } from "@modules/canvas/service";
import type { CanvasAnchor, Point } from "@modules/canvas/types";
import type { FastifyBaseLogger } from "fastify";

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
    /* Sparse - an entry only for a pixel somebody painted - which is what makes
     * walking it affordable for a mode that needs to survey the whole canvas
     * rather than ask about one pixel. Read-only by convention: writing to a
     * meta here bypasses the painter and the recording alike. */
    | "pixels"
    | "getPixel"
    | "getColor"
    | "startPoint"
    | "startPointXY"
    | "toCanonical"
    | "toLocal"
    /* How far the canvas has already moved from the space the season started
     * in. A mode that cuts the canvas needs it: the origin cannot go negative
     * (both `Canvas.origin_x` and molten's are uint32), so this is the room
     * left to cut. */
    | "originX"
    | "originY"
>;

/** What a mode is handed on every call. */
export interface ModeContext<C = unknown> {
    /** This season's config for this mode, already merged with its defaults. */
    readonly config: C;
    /** The live season. A getter: `GameService` replaces the document often. */
    readonly game: MongoGame;
    readonly canvas: ReadonlyCanvas;
    readonly log: FastifyBaseLogger;

    /**
     * Players connected right now.
     *
     * A mode that changes the canvas on a timer has to answer for what it does
     * while nobody is there to react - which is a design question, not a
     * technical one, so it is handed the number rather than a policy.
     */
    readonly online: number;

    /** The reserved author this mode's pixels are written under. */
    readonly author: bigint;

    /**
     * The only way a mode writes to the canvas. Throws outside `onTick`.
     *
     * Returns how many pixels actually landed: a write can be refused because
     * the sweep's budget ran out or because the pixel belongs to another mode,
     * and neither is an error - a mode that cannot grow this tick simply does
     * not grow this tick.
     */
    paint(pixels: Iterable<ExtraPixel>): number;

    /**
     * Asks for the season's canvas to be a different size.
     *
     * A request rather than a call, and that is not squeamishness: a tick runs
     * inside the sweep's `exclusive()` hold on the canvas, and resizing takes
     * that same hold to flush and keyframe - doing it from here would deadlock
     * the canvas against itself. `ModeService` carries the request out once the
     * sweep has let go, so the size changes a moment after the tick that asked
     * rather than during it.
     *
     * Only a mode whose manifest carries the `relocates` trait may ask; the
     * trait is exclusive, so at most one mode a season owns the size. Growing
     * keeps every pixel; shrinking **destroys** everything outside the new
     * bounds, and there is no undo.
     *
     * The last request in a tick wins. Asking for the size it already is does
     * nothing.
     */
    requestResize(width: number, height: number, anchor: CanvasAnchor): void;

    /**
     * The mode's own memory, and all of it it gets.
     *
     * Starts empty on every boot, so a mode holding anything that matters has
     * to rebuild it in `onRecover` from the canvas - which the recording has
     * just replayed, and which is therefore the only durable record a mode
     * has. Anything that cannot be rebuilt that way (a respawn timer, a
     * fractional remainder, a scan cursor) has to be survivable as a loss.
     */
    readonly scratch: Map<string, unknown>;
}

/**
 * What a mode publishes about itself, minus the `id` the service fills in.
 *
 * The proto message's oneof, so a mode names its own branch and cannot
 * accidentally answer in another mode's shape.
 */
export type PublicState = Omit<ModeState, "id">;

/**
 * What stopping a mode mid-season does with the pixels it painted.
 *
 * - `freeze` - leaves them exactly where they are, still the mode's own.
 * - `release` - hands them back to nobody: the colours stay, the ownership
 *   goes, and players can act on the result.
 * - `revert` - puts back what the mode painted *over*, as far as the recording
 *   reaches, and releases whatever it could not reach.
 */
export type ModeStopBehaviour = "freeze" | "release" | "revert";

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

    /** How often `onTick` is due. Rounded up to a multiple of the sweep. */
    readonly tickMs?: number;

    /**
     * Other modes' pixels this one may overwrite (§1.5 of the plan).
     *
     * Empty by default: a mode leaves another's work alone. Naming one is a
     * decision about how the two seasons' mechanics interact, and it belongs
     * in one place rather than spread across two `onTick`s.
     */
    readonly overrides?: readonly ModeId[];

    // -- lifecycle ---------------------------------------------------------

    /** The season just started: blank canvas, nothing to recover. */
    onStart?(ctx: ModeContext<C>): void;

    /**
     * The process just came back and the recording has been replayed.
     *
     * Rebuild everything from `ctx.canvas`; `scratch` starts empty and has to
     * be survivable as such. Must not paint - the canvas at this point is
     * exactly what the recording said, and writing here would append to a
     * season's history on every restart.
     */
    onRecover?(ctx: ModeContext<C>): void;

    /**
     * The canvas grew.
     *
     * Ids are `y * width + x`, so every one a mode is holding now names a
     * different pixel - `previous` carries what they meant, since `ctx.canvas`
     * is already the new one. Usually the simplest correct answer is to
     * re-derive from the canvas exactly as `onRecover` does: `resize` carries
     * authorship across, so whatever a mode reads its state from is still
     * there, at the right coordinates.
     */
    onExpand?(ctx: ModeContext<C>, previous: PreviousCanvas): void;

    /** The season ended. Timers are stopped from outside. */
    onEnd?(ctx: ModeContext<C>): void;

    /**
     * The mode's own turn to act, inside the sweep's exclusive hold on the
     * canvas.
     *
     * Synchronous on purpose: the sweep holds `canvas.exclusive()`, so an
     * `await` in here would block `sync()` and `expand()` for as long as it
     * takes. A mode has no business doing IO.
     */
    onTick?(ctx: ModeContext<C>): void;

    /**
     * Pixels just written by somebody - a player, a moderator fill, a
     * rollback, another mode.
     *
     * Careful: this only arrives if every write site remembers to announce it,
     * and a new write site is easy to add without noticing. A mode whose state
     * would be *wrong* rather than merely stale is better off verifying it
     * lazily against the canvas (see the infection mode) than trusting this.
     */
    onPlaced?(ctx: ModeContext<C>, ids: ReadonlySet<number>): void;

    /**
     * What this mode wants every client to know about it right now.
     *
     * Called outside the sweep and outside `exclusive()`, so it may read the
     * canvas but must be cheap and must not write: it runs on every lifecycle
     * broadcast and again whenever the service checks whether anything moved.
     *
     * Returning nothing is a real answer - Entropy has nothing to say beyond
     * the settings the season was scheduled with, and those already reach the
     * client over HTTP. The mode is still listed; it is the id that tells a
     * client the mode is running at all, which is how one already connected
     * finds out a mode was switched on or stopped mid-season.
     *
     * Only publish what a player is meant to act on. This is a broadcast to
     * everybody, and anything in it that a mode would rather players did not
     * plan around - where a blot is about to appear, say - is published to the
     * people who would plan around it hardest.
     */
    publicState?(ctx: ModeContext<C>): PublicState | undefined;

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

/** What the canvas looked like before an expansion. */
export interface PreviousCanvas {
    width: number;
    height: number;
    /** Where the old top-left corner ended up in the new canvas. */
    offset: Point;
}

/** A mode paired with the context built for the season it is running in. */
export interface BoundMode<C = unknown> {
    readonly def: GameMode<C>;
    readonly ctx: ModeContext<C>;
}
