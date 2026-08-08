import Ajv, { type ValidateFunction } from "ajv";
import { config } from "@core/config";
import { MODE_MANIFESTS, isModeId, type ModeId, type ModeTrait } from "@shared";
import {
    DuplicateModeError,
    IncompatibleModesError,
    InvalidModeConfigError,
    UnknownModeError,
} from "@core/errors/api";
import type { MongoGame, GameModeConfig } from "@modules/game/entity";
import type { CanvasService } from "@modules/canvas/service";
import { palette } from "./modes/palette";
import type { BoundMode, GameMode } from "./types";

/**
 * Every mode this build knows how to run.
 *
 * Declaration order is *the* order: it decides the `filterColor` chain and, once
 * modes paint, who gets the sweep's pixel budget first. It lives here rather
 * than in the game document on purpose - an admin dragging modes around in a
 * form would otherwise silently rebalance a season, and the diff would look
 * like a reordering.
 *
 * `satisfies` against the manifests is what keeps the two halves honest: a
 * manifest without an implementation does not compile.
 */
export const MODES = {
    palette,
} satisfies Record<ModeId, GameMode<never>>;

export const MODE_ORDER = Object.keys(MODES) as ModeId[];

/** Traits only one mode in a season may carry. See ModeTrait. */
const EXCLUSIVE_TRAITS: ModeTrait[] = ["relocates", "owns-cooldown"];

const ajv = new Ajv({ allErrors: true, useDefaults: false });
const schemas = new Map<ModeId, ValidateFunction>();

function schemaFor(id: ModeId): ValidateFunction {
    let validate = schemas.get(id);
    if (!validate) {
        validate = ajv.compile(MODE_MANIFESTS[id].configSchema);
        schemas.set(id, validate);
    }
    return validate;
}

/**
 * Checks a requested set of modes and returns it normalised: deduplicated
 * against the registry's order, with each config validated and merged onto its
 * defaults.
 *
 * Everything here is refused at the moment a season is created rather than
 * discovered at run time, because the alternative is a live season behaving in
 * a way nobody chose.
 */
export function resolveModeConfigs(
    requested: readonly { id: string; config?: Record<string, unknown> }[],
): GameModeConfig[] {
    const seen = new Set<string>();

    for (const entry of requested) {
        if (!isModeId(entry.id)) throw new UnknownModeError(entry.id);
        if (seen.has(entry.id)) throw new DuplicateModeError(entry.id);
        seen.add(entry.id);
    }

    for (const trait of EXCLUSIVE_TRAITS) {
        const holders = [...seen].filter((id) =>
            MODE_MANIFESTS[id as ModeId].traits.includes(trait),
        );
        if (holders.length > 1)
            throw new IncompatibleModesError(trait, holders);
    }

    /* Ordered by the registry, not by however the request happened to list
     * them - see MODES. */
    return MODE_ORDER.filter((id) => seen.has(id)).map((id) => {
        const entry = requested.find((mode) => mode.id === id)!;
        const config = { ...MODE_MANIFESTS[id].defaults, ...entry.config };

        const validate = schemaFor(id);
        if (!validate(config))
            throw new InvalidModeConfigError(
                id,
                ajv.errorsText(validate.errors),
            );

        return { id, config };
    });
}

/**
 * The modes a game is running, paired with the context they act through.
 *
 * Rebuilt whenever the game document or the canvas changes identity rather
 * than cached forever: `game` is read straight off the document, and a stale
 * one would have a mode acting on the previous season's settings.
 */
export function bindModes(game: MongoGame, canvas: CanvasService): BoundMode[] {
    return (game.modes ?? [])
        .filter((entry): entry is GameModeConfig => isModeId(entry.id))
        .map((entry) => ({
            def: MODES[entry.id] as GameMode<unknown>,
            ctx: { config: entry.config, game, canvas },
        }));
}

/**
 * The bound modes for whatever season is live, rebuilt only when it changes.
 *
 * Placement is hot enough that rebuilding contexts per pixel would be waste,
 * and stale enough to be wrong if they were never rebuilt: `ctx.game` is the
 * document itself, so a cached binding from the previous season would have a
 * mode reading last season's settings. Keyed on the document identity, which
 * `GameService` replaces wholesale on every save.
 */
let bound: {
    game: MongoGame;
    canvas: CanvasService;
    modes: BoundMode[];
} | null = null;

export function activeModes(app: {
    game: MongoGame;
    canvas: CanvasService;
}): BoundMode[] {
    /* The master switch reports "no modes" rather than unbinding them: a
     * season keeps its modes on the document, so flipping this back on
     * resumes rather than resets. */
    if (!config.modes.enabled) return [];

    if (bound && bound.game === app.game && bound.canvas === app.canvas)
        return bound.modes;

    bound = {
        game: app.game,
        canvas: app.canvas,
        modes: bindModes(app.game, app.canvas),
    };

    return bound.modes;
}

/** Drops the memo. Tests only - nothing in the app outlives its own process. */
export function resetActiveModes() {
    bound = null;
}
