import { describe, expect, test } from "bun:test";
import type { CanvasService } from "@modules/canvas/service";
import type { PixelMeta } from "@modules/canvas/types";
import { SYSTEM_AUTHORS } from "./authors";
import { Painter } from "./painter";

const PLAYER = 900_000_000_000_000_001n;

/** Just enough canvas for ownership and bounds. */
function fakeCanvas(owners: (bigint | null)[]) {
    const pixels = new Map<number, PixelMeta>(
        owners.map((author, id) => [
            id,
            { id, author, tag: null, placedAt: null },
        ]),
    );

    const writes: { id: number; color: number; author: bigint | null }[] = [];

    return {
        writes,
        canvas: {
            getPixel: (id: number) => pixels.get(id),
            /* Bounds, which used to be answered by whether the map held an
             * entry - it no longer does, since a blank pixel has none. */
            contains: (id: number) => id >= 0 && id < 16,
            setPixel: (pixel: {
                id: number;
                color: number;
                author: bigint | null;
                tag: bigint | null;
            }) => {
                writes.push(pixel);
                pixels.set(pixel.id, {
                    id: pixel.id,
                    author: pixel.author,
                    tag: pixel.tag,
                    placedAt: 0,
                });
            },
        } as unknown as CanvasService,
    };
}

const px = (id: number) => ({ id, color: 0x4b2d5e });

describe("Painter", () => {
    test("refuses to paint at all without a mode holding the brush", () => {
        const { canvas } = fakeCanvas([null]);

        expect(() => new Painter(canvas, 10).paint([px(0)])).toThrow(
            /only available inside onTick/,
        );
    });

    test("paints blank canvas, a player's pixel and its own", () => {
        const { canvas, writes } = fakeCanvas([
            null,
            PLAYER,
            SYSTEM_AUTHORS.infection,
        ]);

        const painter = new Painter(canvas, 10);
        painter.bind(SYSTEM_AUTHORS.infection, new Set());

        expect(painter.paint([px(0), px(1), px(2)])).toBe(3);
        expect(writes.map((write) => write.id)).toEqual([0, 1, 2]);
        expect(
            writes.every((write) => write.author === SYSTEM_AUTHORS.infection),
        ).toBe(true);
    });

    /* Without this two painting modes fight over the same pixels and whoever
     * the registry happens to list last wins - a season's mechanics decided by
     * declaration order. */
    test("leaves another mode's pixels alone", () => {
        const { canvas } = fakeCanvas([SYSTEM_AUTHORS.decay]);

        const painter = new Painter(canvas, 10);
        painter.bind(SYSTEM_AUTHORS.infection, new Set());

        expect(painter.paint([px(0)])).toBe(0);
    });

    test("paints over a mode it declared it overrides", () => {
        const { canvas } = fakeCanvas([SYSTEM_AUTHORS.decay]);

        const painter = new Painter(canvas, 10);
        painter.bind(SYSTEM_AUTHORS.infection, new Set([SYSTEM_AUTHORS.decay]));

        expect(painter.paint([px(0)])).toBe(1);
    });

    /* A refusal is data, not an error: a mode that cannot grow this sweep
     * simply does not grow this sweep. */
    test("stops at the sweep's budget and says how much landed", () => {
        const { canvas } = fakeCanvas([null, null, null, null]);

        const painter = new Painter(canvas, 2);
        painter.bind(SYSTEM_AUTHORS.infection, new Set());

        expect(painter.paint([px(0), px(1), px(2), px(3)])).toBe(2);
        expect(painter.commit().size).toBe(2);
    });

    /* The budget is the sweep's, not each mode's - three painting modes must
     * not cost the recording and every client three times as much. */
    test("shares one budget across the modes in a sweep", () => {
        const { canvas } = fakeCanvas([null, null, null]);

        const painter = new Painter(canvas, 2);

        painter.bind(SYSTEM_AUTHORS.infection, new Set());
        expect(painter.paint([px(0), px(1)])).toBe(2);

        painter.bind(SYSTEM_AUTHORS.decay, new Set());
        expect(painter.paint([px(2)])).toBe(0);
    });

    test("skips an id the canvas does not have", () => {
        const { canvas } = fakeCanvas([null]);

        const painter = new Painter(canvas, 10);
        painter.bind(SYSTEM_AUTHORS.infection, new Set());

        expect(painter.paint([px(99)])).toBe(0);
    });

    /* A mode is not a team. Letting one carry a tag would put the season's tag
     * war in the hands of whatever paints fastest. */
    test("never attributes a tag", () => {
        const { canvas, writes } = fakeCanvas([null]);

        const painter = new Painter(canvas, 10);
        painter.bind(SYSTEM_AUTHORS.infection, new Set());
        painter.paint([px(0)]);

        expect(writes[0]).toMatchObject({ tag: null });
    });

    test("commit takes the brush away", () => {
        const { canvas } = fakeCanvas([null, null]);

        const painter = new Painter(canvas, 10);
        painter.bind(SYSTEM_AUTHORS.infection, new Set());
        painter.paint([px(0)]);
        painter.commit();

        expect(() => painter.paint([px(1)])).toThrow(
            /only available inside onTick/,
        );
    });
});
