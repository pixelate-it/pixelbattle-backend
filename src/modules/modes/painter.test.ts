import { describe, expect, test } from "bun:test";
import type { CanvasService } from "@modules/canvas";
import type { PixelMeta } from "@modules/canvas";
import { pack } from "@modules/canvas";
import { SYSTEM_AUTHORS } from "./authors";
import { Painter } from "./painter";

const PLAYER = 900_000_000_000_000_001n;

/** The fixture canvas is 4x4 at the origin, so a cell index is a coordinate. */
const WIDTH = 4;
const at = (cell: number) => ({ x: cell % WIDTH, y: Math.floor(cell / WIDTH) });

/** Just enough canvas for ownership and bounds. */
function fakeCanvas(owners: (bigint | null)[]) {
    const pixels = new Map<number, PixelMeta>(
        owners.map((author, cell) => {
            const { x, y } = at(cell);

            return [pack(x, y), { x, y, author, tag: null, placedAt: null }];
        }),
    );

    const writes: {
        x: number;
        y: number;
        color: number;
        author: bigint | null;
    }[] = [];

    return {
        writes,
        canvas: {
            getPixel: (x: number, y: number) => pixels.get(pack(x, y)),
            /* Bounds, which used to be answered by whether the map held an
             * entry - it no longer does, since a blank pixel has none. */
            contains: (x: number, y: number) =>
                x >= 0 && y >= 0 && x < WIDTH && y < WIDTH,
            setPixel: (pixel: {
                x: number;
                y: number;
                color: number;
                author: bigint | null;
                tag: bigint | null;
            }) => {
                writes.push(pixel);
                pixels.set(pack(pixel.x, pixel.y), {
                    x: pixel.x,
                    y: pixel.y,
                    author: pixel.author,
                    tag: pixel.tag,
                    placedAt: 0,
                });
            },
        } as unknown as CanvasService,
    };
}

const px = (cell: number) => ({ ...at(cell), color: 0x4b2d5e });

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
        expect(writes.map((write) => [write.x, write.y])).toEqual([
            [0, 0],
            [1, 0],
            [2, 0],
        ]);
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

    test("skips a coordinate the canvas does not have", () => {
        const { canvas } = fakeCanvas([null]);

        const painter = new Painter(canvas, 10);
        painter.bind(SYSTEM_AUTHORS.infection, new Set());

        expect(painter.paint([{ x: 99, y: 99, color: 0x4b2d5e }])).toBe(0);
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

    /* LiveStats.ownership has to agree with what the canvas now shows after a
     * mode's overwrite, or the next real placement on that pixel reads its
     * reclaim against a stale prior owner - see revert.ts's own
     * recordSystemWrite call for the same reasoning on a different write path. */
    describe("system-write recording", () => {
        function stubRecorder() {
            const calls: { author: bigint | null; x: number; y: number }[] =
                [];

            return {
                calls,
                recordSystemWrite: (
                    author: bigint | null,
                    x: number,
                    y: number,
                ) => calls.push({ author, x, y }),
            };
        }

        test("records one system write per pixel actually painted", () => {
            const { canvas } = fakeCanvas([null, PLAYER, null]);
            const stats = stubRecorder();

            const painter = new Painter(canvas, 10, stats);
            painter.bind(SYSTEM_AUTHORS.infection, new Set());
            painter.paint([px(0), px(1), px(2)]);

            expect(stats.calls).toEqual([
                { author: SYSTEM_AUTHORS.infection, x: 0, y: 0 },
                { author: SYSTEM_AUTHORS.infection, x: 1, y: 0 },
                { author: SYSTEM_AUTHORS.infection, x: 2, y: 0 },
            ]);
        });

        test("does not record a pixel paint() skipped", () => {
            const { canvas } = fakeCanvas([SYSTEM_AUTHORS.decay]);
            const stats = stubRecorder();

            // Budget of zero for the out-of-bounds case, and a foreign
            // mode's pixel with no override for the mayWrite case - neither
            // should reach setPixel, so neither should reach recordSystemWrite.
            const painter = new Painter(canvas, 10, stats);
            painter.bind(SYSTEM_AUTHORS.infection, new Set());

            expect(painter.paint([{ x: 99, y: 99, color: 0x4b2d5e }])).toBe(
                0,
            );
            expect(painter.paint([px(0)])).toBe(0); // decay's pixel, not overridden

            expect(stats.calls).toEqual([]);
        });

        test("omitting the recorder entirely still paints normally", () => {
            const { canvas, writes } = fakeCanvas([null]);

            const painter = new Painter(canvas, 10);
            painter.bind(SYSTEM_AUTHORS.infection, new Set());

            expect(painter.paint([px(0)])).toBe(1);
            expect(writes).toHaveLength(1);
        });
    });
});
