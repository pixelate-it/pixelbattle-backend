import { describe, expect, test } from "bun:test";
import { ColorNotAllowedError } from "@modules/canvas/errors.ws";
import { composePlacement } from "../compose";
import type { BoundMode, Placement } from "../types";
import { palette, type PaletteConfig } from "./palette";

const colors = [0x000000, 0xff0000, 0xffffff];

const bind = (config: PaletteConfig): BoundMode => ({
    def: palette as BoundMode["def"],
    ctx: {
        config,
        game: {},
        // `composePlacement` bounds-checks every mode's `expandPlacement`
        // output against this, even for a mode like `palette` that has none.
        canvas: { contains: () => true },
    } as unknown as BoundMode["ctx"],
});

const place = (color: number) =>
    ({ id: 1, color, user: {} }) as unknown as Placement;

describe("palette", () => {
    test("lets an allowed colour through untouched", () => {
        const result = composePlacement(
            [bind({ colors })],
            15000,
            place(0xff0000),
        );

        expect(result.color).toBe(0xff0000);
        expect(result.cooldown).toBe(15000);
    });

    test("refuses anything outside the season's set", () => {
        expect(() =>
            composePlacement([bind({ colors })], 15000, place(0x00ff00)),
        ).toThrow(ColorNotAllowedError);
    });

    /* The refusal carries the palette because the client picked from one it
     * believes in - a tab left open from before the season started has a set
     * that can only produce rejections, and this is what lets it correct
     * itself instead of the player guessing. */
    test("names the allowed colours in the refusal", () => {
        try {
            composePlacement([bind({ colors })], 15000, place(0x00ff00));
            throw new Error("should have refused");
        } catch (err) {
            expect((err as ColorNotAllowedError).data).toEqual({ colors });
        }
    });

    /* Refuses rather than substitutes: a snapped colour puts a pixel on the
     * canvas the player did not choose, in a game made of chosen pixels. */
    test("never rewrites the player's colour", () => {
        expect(palette.filterColor).toBeUndefined();
    });
});
