import { afterEach, describe, expect, test } from "bun:test";
import { setSystemTime } from "bun:test";
import { MODE_MANIFESTS } from "@shared";
import { pack } from "@modules/canvas";
import type { PixelMeta } from "@modules/canvas";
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
    config = {},
}: {
    side?: number;
    config?: Partial<InflationConfig>;
} = {}) {
    const pixels = new Map<number, PixelMeta>();
    const resizes: [number, number, string][] = [];

    const canvas = {
        width: side,
        height: side,
        minX: 0,
        minY: 0,
        pixels,
        getPixel: (x: number, y: number) => pixels.get(pack(x, y)),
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
        /** Gives `author` `count` pixels, filling the canvas row by row. */
        hold: (author: bigint | null, count: number, from = 0) => {
            for (let i = 0; i < count; i++) {
                const cell = from + i;
                const x = cell % side;
                const y = Math.floor(cell / side);

                pixels.set(pack(x, y), {
                    x,
                    y,
                    author,
                    tag: null,
                    placedAt: 0,
                });
            }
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

    /* The floor is the mode's own `startSide`, and now that is all it is: the
     * canvas will happily cut past where the season began, since a coordinate
     * is signed and a canvas that has moved can say so. */
    test("never falls below the size it started at", () => {
        setSystemTime(new Date(NOW));
        const { ctx, resizes } = harness({ side: 8 });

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

    test("onRecover corrects a size this mode could never have grown to itself", () => {
        const { ctx, resizes } = harness({ side: 10 });

        inflation.onRecover!(ctx);

        expect(resizes).toEqual([[8, 8, "center"]]);
    });

    /* 16 is on this mode's own ladder from a startSide of 8 and a step of 2
     * (8, 12, 16, ...), so a restart finding the canvas there is exactly what
     * an ordinary mid-season restart looks like, not a season the mode never
     * touched. */
    test("onRecover leaves a canvas already on this mode's own ladder alone", () => {
        const { ctx, resizes } = harness({ side: 16 });

        inflation.onRecover!(ctx);

        expect(resizes).toEqual([]);
    });

    test("onPlaced gives up a pixel it takes from someone rather than leaving their count inflated", () => {
        const { ctx, hold } = harness({ side: 12 });

        hold(PLAYER, 20);
        inflation.onTick!(ctx);

        const overwritten = new Set<number>();
        for (let cell = 0; cell < 16; cell++) {
            overwritten.add(pack(cell % 12, Math.floor(cell / 12)));
        }
        hold(RIVAL, 16);
        inflation.onPlaced!(ctx, overwritten);

        const s = ctx.scratch.get("state") as { held: Map<bigint, number> };
        expect(s.held.get(PLAYER)).toBe(4);
        expect(s.held.get(RIVAL)).toBe(16);
    });

    test("onPlaced does not double-count a pixel repainted by its own owner", () => {
        const { ctx, hold } = harness({ side: 12 });

        hold(PLAYER, 10);
        inflation.onTick!(ctx);
        inflation.onPlaced!(ctx, new Set([pack(0, 0)]));

        const s = ctx.scratch.get("state") as { held: Map<bigint, number> };
        expect(s.held.get(PLAYER)).toBe(10);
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
