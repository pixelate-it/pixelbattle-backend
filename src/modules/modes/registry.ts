import Ajv, { type ValidateFunction } from "ajv";
import { MODE_MANIFESTS, isModeId, type ModeId, type ModeTrait } from "@shared";
import {
    DuplicateModeError,
    IncompatibleModesError,
    InvalidModeConfigError,
    UnknownModeError,
} from "./errors";
import type { GameModeConfig } from "@modules/game/entity";
import { decay } from "./effects/decay";
import { infection } from "./effects/infection";
import { inflation } from "./effects/inflation";
import { palette } from "./effects/palette";
import type { GameMode } from "./types";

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
    /* Declaration order is application order (§1.6 of the plan): what a player
     * may place is decided before anything acts on the canvas. */
    palette,
    infection,
    decay,
    inflation,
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
 * Rules a JSON Schema cannot express - relations *between* a mode's settings.
 *
 * Returns the complaint, or nothing if the config is fine. Kept beside the
 * schema rather than inside the mode, because this runs when a season is
 * created and a mode's own code does not exist yet at that point.
 */
const crossChecks: Partial<
    Record<ModeId, (config: Record<string, unknown>) => string | null>
> = {
    inflation(config) {
        const start = config.startSide as number;
        const max = config.maxSide as number;
        const step = (config.step as number) * 2;

        if (max < start)
            return `maxSide (${max}) is smaller than startSide (${start})`;

        /* The ladder has to land on the ceiling exactly. Otherwise the last
         * step clamps, the frame drawn for players stops being the size the
         * canvas can actually reach, and the mode's whole promise - "this is
         * how far it goes" - is off by a few pixels. */
        if ((max - start) % step !== 0)
            return (
                `maxSide (${max}) is not startSide (${start}) plus a whole ` +
                `number of steps of ${step}`
            );

        const shrinkBelow = config.shrinkBelow as number;
        const growAt = config.growAt as number;

        /* Above it, the canvas would grow and immediately start counting down
         * to a cut at the same time. */
        if (shrinkBelow > growAt)
            return `shrinkBelow (${shrinkBelow}) is above growAt (${growAt})`;

        return null;
    },
};

/**
 * Refuses a season whose canvas is not the size its modes need it to be.
 *
 * Only Inflation cares, and it cares absolutely. It runs the canvas between a
 * floor and a ceiling by resizing it centred, which moves the origin - and the
 * origin is a `uint32` on the wire, both here (`Canvas.origin_x`) and in
 * molten's `Keyframe`. So the canvas can never be cut *inside* the coordinate
 * space the season started in, which makes the season's starting size a hard
 * floor underneath the configured one.
 *
 * Schedule a 100x100 season with `startSide: 8` and nothing errors: the mode
 * simply never gets below 100, and an admin is left watching a mode that
 * ignores three quarters of its own configuration. Caught here instead, at the
 * one moment the size is still free to be anything.
 */
export function checkSeasonSize(
    modes: readonly GameModeConfig[],
    width: number,
    height: number,
): string | null {
    const entry = modes.find((mode) => mode.id === "inflation");
    if (!entry) return null;

    const side = entry.config.startSide as number;

    if (width !== side || height !== side)
        return (
            `the "inflation" mode runs the canvas from ${side}x${side}, so the ` +
            `season has to start at that size, not ${width}x${height}`
        );

    return null;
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

        const beyondSchema = crossChecks[id]?.(config);
        if (beyondSchema) throw new InvalidModeConfigError(id, beyondSchema);

        return {
            id,
            config,
            disabledAt: null,
            enabledAt: null,
            trialUntil: null,
        };
    });
}
