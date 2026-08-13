import { ColorNotAllowedError } from "@modules/canvas/errors.ws";
import type { GameMode } from "../types";

export interface PaletteConfig {
    /** Allowed colors as 0x00RRGGBB. Validated against the manifest's schema. */
    colors: number[];
}

/**
 * Restricts the season to a fixed set of colors.
 *
 * Refuses rather than substitutes. Quietly snapping a placement to the nearest
 * allowed color would put a pixel on the canvas the player did not choose, in
 * a game whose entire content is pixels players chose; being told no is the
 * lesser surprise, and it is the only version the client can explain.
 *
 * The refusal carries the allowed set, so a client whose palette has drifted -
 * a tab left open from before the season started - can correct itself instead
 * of letting the player keep picking colors that cannot land.
 */
export const palette: GameMode<PaletteConfig> = {
    id: "palette",
    traits: ["constrains"],

    vetoPlacement(ctx, placement) {
        if (ctx.config.colors.includes(placement.color)) return null;

        return { error: new ColorNotAllowedError(ctx.config.colors) };
    },

    /* The same set the refusal carries, sent before there is anything to
     * refuse. A client that has it can grey the rest of the picker out, which
     * is the difference between a season with a palette and a season that
     * keeps saying no for reasons the player has to infer.
     *
     * It is also on `GET /game` as this mode's config, and that is what a
     * client loads with - this exists for the mode being switched on partway
     * through, when nobody is going to reload. */
    publicState(ctx) {
        return { palette: { colors: ctx.config.colors } };
    },
};
