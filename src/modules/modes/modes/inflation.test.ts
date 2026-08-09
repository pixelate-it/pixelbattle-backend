import { afterEach, describe, expect, test } from "bun:test";
import { setSystemTime } from "bun:test";
import { MODE_MANIFESTS } from "@shared";
import type { PixelMeta } from "@modules/canvas/types";
import { SYSTEM_AUTHORS } from "../authors";
import type { ModeContext } from "../types";
import { inflation, type InflationConfig } from "./inflation";

/* Bun's fake clock does not engage for a zero base timestamp. */
const NOW = new Date("2026-08-09T12:00:00.000Z").getTime();
const PLAYER = 900_000_000_000_000_001n;
const RIVAL = 900_000_000_000_000_002n;

const defaults = MODE_MANIFESTS.inflation
    .defaults as unknown as InflationConfig;

afterEach(() => setSystemTime());

/**
 * A canvas just real enough for this mode: a size it can read, a sparse map of
 * who owns what, and a record of the sizes it was asked for.
 */
function harness({
    side = 12,
    origin = 1000,
    config = {},
}: {
    side?: number;
    origin?: number;
    config?: Partial<InflationConfig>;
} = {}) {
    const pixels = new Map<number, PixelMeta>();
    const resizes: [number, number, string][] = [];

    const canvas = {
        width: side,
        height: side,
        pixels,
        getPixel: (id: number) => pixels.get(id),
        /* Room the canvas has to give back. A season that started smaller than
         * it is now has some; one at its original size has none. */
        originX: origin,
        originY: origin,
    };

    const ctx = {
        config: { ...defaults, ...config },
        canvas,
        log: { info: () => {}, warn: () => {}, error: () => {} },
        online: 5,
        author: 0n,
        scratch: new Map(),
        paint: () => 0,
        requestResize: (w: number, h: number, anchor: string) => {
            resizes.push([w, h, anchor]);
            canvas.width = w;
            canvas.height = h;
        },
    } as unknown as ModeContext<InflationConfig>;

    return {
        ctx,
        resizes,
        /** Gives `author` `count` pixels, from id 0 up. */
        hold: (author: bigint | null, count: number, from = 0) => {
            for (let i = 0; i < count; i++)
                pixels.set(from + i, {
                    id: from + i,
                    author,
                    tag: null,
                    placedAt: 0,
                });
        },
    };
}

describe("inflation", () => {
    /* The trigger is a quarter of the *current* area. On 12x12 that is 36
     * pixels, and holding them takes the canvas to 16x16 - where the same
     * quarter is 64, which is the whole mechanic: the threshold inflates
     * faster than one person fills it. */
    test("grows the moment one player holds the share", () => {
        const { ctx, resizes, hold } = harness({ side: 12 });

        hold(PLAYER, 35);
        inflation.onTick!(ctx);
        expect(resizes).toEqual([]);

        hold(PLAYER, 36);
        inflation.onTick!(ctx);
        expect(resizes).toEqual([[16, 16, "center"]]);
    });

    /* Growth answers the placement, not the next poll: a player puts down the
     * pixel that takes them past the quarter and the canvas reacts to that. */
    test("grows straight out of a placement, without waiting for a tick", () => {
        const { ctx, resizes, hold } = harness({ side: 12 });

        hold(PLAYER, 36);
        inflation.onRecover!(ctx);
        inflation.onPlaced!(ctx, new Set([35]));

        expect(resizes).toEqual([[16, 16, "center"]]);
    });

    /* Two holders of a fifth each are worse than one holder of a quarter -
     * the canvas falls under both. Fragmentation is the enemy, and it is the
     * only reason to co-ordinate. */
    test("counts the largest holding, not the total", () => {
        const { ctx, resizes, hold } = harness({ side: 12 });

        hold(PLAYER, 35);
        hold(RIVAL, 35, 40);

        inflation.onTick!(ctx);
        expect(resizes).toEqual([]);
    });

    /* A mode is not a player and cannot hold the canvas up - but its pixels
     * still count towards the area everyone is measured against, so Infection
     * running alongside works against every player at once. */
    test("a mode's own pixels never hold the canvas up", () => {
        const { ctx, resizes, hold } = harness({ side: 12 });

        hold(SYSTEM_AUTHORS.infection, 100);

        inflation.onTick!(ctx);
        expect(resizes).toEqual([]);
    });

    test("counts down to a cut only while the share is short", () => {
        setSystemTime(new Date(NOW));
        const { ctx, resizes, hold } = harness({ side: 16 });

        hold(PLAYER, 10);

        // First tick short of the share arms the deadline, and nothing else.
        inflation.onTick!(ctx);
        expect(resizes).toEqual([]);

        setSystemTime(new Date(NOW + 10_000));
        inflation.onTick!(ctx);
        expect(resizes).toEqual([]);

        /* Crossing back cancels it outright rather than pausing it: the
         * countdown exists only while it is needed. */
        hold(PLAYER, 64);
        inflation.onTick!(ctx);

        hold(null, 64);
        setSystemTime(new Date(NOW + 20_000));
        inflation.onTick!(ctx);

        // Back to short, but the clock starts over from here.
        setSystemTime(new Date(NOW + 200_000));
        inflation.onTick!(ctx);

        expect(resizes.filter((r) => r[0] < 16)).toEqual([]);
    });

    test("cuts the canvas once the deadline passes", () => {
        setSystemTime(new Date(NOW));
        const { ctx, resizes, hold } = harness({ side: 16 });

        hold(PLAYER, 10);

        inflation.onTick!(ctx);
        setSystemTime(new Date(NOW + 10 * 60_000));
        inflation.onTick!(ctx);

        expect(resizes).toEqual([[12, 12, "center"]]);
    });

    /* The floor is the size the season opened at - and it is not decoration:
     * `CanvasService.contract` refuses to cut into the space the season's
     * canonical coordinates started in, because the origin on the wire is a
     * uint32. */
    test("never falls below the size it started at", () => {
        setSystemTime(new Date(NOW));
        const { ctx, resizes } = harness({ side: 8 });

        inflation.onTick!(ctx);
        setSystemTime(new Date(NOW + 10 * 60_000));
        inflation.onTick!(ctx);

        expect(resizes).toEqual([]);
    });

    /* The canvas has a floor of its own, below the configured one: it cannot
     * cut into the space the season started in, because the origin on the wire
     * is a uint32. Asking anyway is an error in the log every tick. */
    test("stops cutting when the canvas has no origin left to give back", () => {
        setSystemTime(new Date(NOW));
        const { ctx, resizes } = harness({ side: 200, origin: 0 });

        inflation.onTick!(ctx);
        setSystemTime(new Date(NOW + 10 * 60_000));
        inflation.onTick!(ctx);

        expect(resizes).toEqual([]);
    });

    test("never grows past the frame it is drawn in", () => {
        const { ctx, resizes, hold } = harness({
            side: 100,
            config: { maxSide: 100 },
        });

        hold(PLAYER, 2500);
        inflation.onTick!(ctx);

        expect(resizes).toEqual([]);
    });

    /* The number that matters at the ceiling, and it is not a quarter of the
     * ceiling. Holding a quarter of 96x96 - 2304 - is what takes the canvas to
     * 100 and what takes it back there after every cut; a quarter of 100x100
     * (2500) is only needed to make it stand still up there. */
    test("2304 pixels reach the ceiling, and keep bouncing back to it", () => {
        const { ctx, resizes, hold } = harness({
            side: 96,
            config: { maxSide: 100 },
        });

        hold(PLAYER, 2304);
        inflation.onTick!(ctx);
        expect(resizes).toEqual([[100, 100, "center"]]);

        // At 100 the same holding is under a quarter, so the clock starts.
        inflation.onTick!(ctx);
        const s = ctx.scratch.get("state") as { shrinkAt: number | null };
        expect(s.shrinkAt).not.toBeNull();
    });

    test("publishes the frame, the share and the deadline", () => {
        setSystemTime(new Date(NOW));
        const { ctx, hold } = harness({ side: 16 });

        hold(PLAYER, 32);
        inflation.onTick!(ctx);

        expect(inflation.publicState!(ctx)!.inflation).toMatchObject({
            side: 16,
            maxSide: 100,
            // 32 of 256, in tenths of a percent.
            share: 125,
        });
    });
});
