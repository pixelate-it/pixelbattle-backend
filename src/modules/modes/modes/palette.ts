import { ColorNotAllowedError } from "@core/errors/websocket";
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
};
