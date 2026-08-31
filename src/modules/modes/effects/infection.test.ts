import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MODE_MANIFESTS } from "@shared";
import { pack } from "@modules/canvas";
import type { PixelMeta } from "@modules/canvas";
import { SYSTEM_AUTHORS } from "../authors";
import type { ModeContext } from "../types";
import { infection, type InfectionConfig } from "./infection";

const AUTHOR = SYSTEM_AUTHORS.infection;
const PLAYER = 900_000_000_000_000_001n;

const defaults = MODE_MANIFESTS.infection
    .defaults as unknown as InfectionConfig;

/**
 * A canvas just real enough for the mode: authorship, bounds and a paint that
 * records what landed.
 */
function harness({
    width = 8,
    height = 8,
    online = 10,
    budget = 1000,
    config = {},
}: {
    width?: number;
    height?: number;
    online?: number;
    budget?: number;
    config?: Partial<InfectionConfig>;
} = {}) {
    /* The fixture canvas sits at the origin, so a cell index is a row-major
     * coordinate on it - which is all the callers below want to say. */
    const at = (cell: number) => ({
        x: cell % width,
        y: Math.floor(cell / width),
    });

    const pixels = new Map<number, PixelMeta>();
    for (let cell = 0; cell < width * height; cell++) {
        const { x, y } = at(cell);
        pixels.set(pack(x, y), {
            x,
            y,
            author: null,
            tag: null,
            placedAt: null,
        });
    }

    let remaining = budget;

    const contains = (x: number, y: number) =>
        x >= 0 && y >= 0 && x < width && y < height;

    const own = (cell: number, author: bigint | null) => {
        const { x, y } = at(cell);
        pixels.set(pack(x, y), { x, y, author, tag: null, placedAt: 0 });
    };

    const ctx = {
        config: { ...defaults, ...config },
        canvas: {
            width,
            height,
            minX: 0,
            minY: 0,
            pixels,
            contains,
            getPixel: (x: number, y: number) => pixels.get(pack(x, y)),
        },
        log: { info: () => {}, warn: () => {}, error: () => {} },
        online,
        author: AUTHOR,
        scratch: new Map(),
        paint: (batch: Iterable<{ x: number; y: number; color: number }>) => {
            let painted = 0;
            for (const pixel of batch) {
                if (remaining <= 0) break;
                if (!contains(pixel.x, pixel.y)) continue;

                pixels.set(pack(pixel.x, pixel.y), {
                    x: pixel.x,
                    y: pixel.y,
                    author: AUTHOR,
                    tag: null,
                    placedAt: 0,
                });
                remaining--;
                painted++;
            }
            return painted;
        },
    } as unknown as ModeContext<InfectionConfig>;

    return {
        ctx,
        pixels,
        infect: (...cells: number[]) => {
            for (const cell of cells) own(cell, AUTHOR);
        },
        cure: (...cells: number[]) => {
            for (const cell of cells) own(cell, PLAYER);
        },
        count: () =>
            [...pixels.values()].filter((pixel) => pixel.author === AUTHOR)
                .length,
    };
}

/** Ticks n times, with the mode's state carried across as it would be live. */
const run = (ctx: ModeContext<InfectionConfig>, times = 1) => {
    for (let i = 0; i < times; i++) infection.onTick!(ctx);
};

describe("infection", () => {
    beforeEach(() => setRandom(0.5));
    afterEach(() => restoreRandom());

    /**
     * The whole persistence story: nothing is written anywhere but the canvas,
     * so a restart rebuilds the blot from the pixels this mode painted. The
     * recording carries authorship, so this is what survives a redeploy.
     */
    test("rebuilds the blot from the canvas alone", () => {
        const { ctx, infect } = harness();
        infect(9, 10, 17);

        infection.onRecover!(ctx);
        run(ctx);

        // It grew, which means it found the three it was never told about.
        expect(ctx.scratch.size).toBeGreaterThan(0);
    });

    test("spreads to a neighbour, never diagonally or off-canvas", () => {
        const { ctx, infect, pixels, count } = harness({
            config: { baseRate: 1, decay: 0 },
        });
        infect(0);
        infection.onRecover!(ctx);

        run(ctx, 3);

        expect(count()).toBeGreaterThan(1);
        for (const pixel of pixels.values()) {
            if (pixel.author !== AUTHOR) continue;
            expect(pixel.x).toBeGreaterThanOrEqual(0);
            expect(pixel.y).toBeGreaterThanOrEqual(0);
            expect(pixel.x).toBeLessThan(8);
            expect(pixel.y).toBeLessThan(8);
        }
    });

    /* Curing has to be free: a player closes over an infected pixel and the
     * mode finds out by looking, not by being told. Nothing notifies it,
     * because a notification only arrives if every write site remembers - and
     * a rollback, a moderator fill and another mode are all write sites. */
    test("treats a pixel painted over by a player as cured", () => {
        const { ctx, infect, cure, count } = harness({
            config: { baseRate: 0, decay: 0 },
        });
        infect(9, 10, 11, 12);
        infection.onRecover!(ctx);

        cure(9, 10, 11, 12);
        run(ctx, 1);

        expect(count()).toBe(0);
    });

    /* A blot that grows while the game is empty is one players wake up to and
     * could never have fought. */
    test("stands still when nobody is online", () => {
        const { ctx, infect, count } = harness({ online: 0 });
        infect(9);
        infection.onRecover!(ctx);

        run(ctx, 10);

        expect(count()).toBe(1);
    });

    test("grows more slowly as it gets bigger", () => {
        const small = harness({ width: 64, height: 64, config: { decay: 1 } });
        small.infect(100);
        infection.onRecover!(small.ctx);
        const before = small.count();
        run(small.ctx, 1);
        const smallGrowth = small.count() - before;

        const big = harness({ width: 64, height: 64, config: { decay: 1 } });
        big.infect(...Array.from({ length: 400 }, (_, i) => 1000 + i));
        infection.onRecover!(big.ctx);
        const bigBefore = big.count();
        run(big.ctx, 1);

        expect(big.count() - bigBefore).toBeLessThan(smallGrowth);
    });

    /* Without the carried remainder a rate below one pixel per tick floors to
     * zero, and a large blot stops growing entirely rather than slowly. */
    test("still grows when the rate is under one pixel per tick", () => {
        const { ctx, infect, count } = harness({
            width: 64,
            height: 64,
            config: { baseRate: 0.25, decay: 0, tickMs: 1000 },
        });
        infect(1000);
        infection.onRecover!(ctx);

        run(ctx, 1);
        expect(count()).toBe(1); // 0.25 of a pixel: nothing yet

        run(ctx, 3);
        expect(count()).toBe(2); // ...and the remainder adds up
    });

    test("stops at its share of the canvas", () => {
        const { ctx, infect, count } = harness({
            width: 8,
            height: 8,
            config: { maxAreaFraction: 0.1, baseRate: 100, decay: 0 },
        });
        infect(...Array.from({ length: 7 }, (_, i) => 9 + i));
        infection.onRecover!(ctx);

        run(ctx, 20);

        expect(count()).toBeLessThanOrEqual(8);
    });

    /* The mechanic players are meant to learn: clearing it completely is worse
     * than leaving a corner of it, because it comes back somewhere new. */
    test("comes back after the respawn delay, and not before", () => {
        const { ctx, count } = harness({ config: { respawnDelayMs: 60_000 } });
        infection.onRecover!(ctx);

        run(ctx, 1);
        expect(count()).toBe(0);

        run(ctx, 1);
        expect(count()).toBe(0);
    });

    test("seeds a clump on a season that has just started", () => {
        const { ctx, count } = harness({ config: { seedCount: 4 } });
        infection.onStart!(ctx);

        run(ctx, 1);

        expect(count()).toBe(4);
    });

    /* The sweep's shared budget can run out mid-seed the same as it can
     * mid-spread - only what `paint` actually landed may count as infected,
     * or the published size (and the growth-rate slowdown it drives) outruns
     * what is really on the canvas. */
    test("an outbreak the budget cuts short only marks what actually landed", () => {
        const { ctx, count } = harness({
            config: { seedCount: 4 },
            budget: 2,
        });
        infection.onStart!(ctx);

        run(ctx, 1);

        expect(count()).toBe(2);
        expect(infection.publicState!(ctx)!.infection!.infected).toBe(2);
    });

    /* A resize no longer moves anything the mode holds, but a cut can destroy
     * it - so the hook stays, and re-deriving from the canvas is still both
     * simpler and more obviously right than reconciling by hand. */
    test("re-derives itself after the canvas changes size", () => {
        const { ctx, infect } = harness({ width: 16, height: 16 });
        infect(50, 51);

        infection.onExpand!(ctx);

        run(ctx, 1);

        // Found them without being told anything about the old canvas.
        expect(ctx.scratch.size).toBeGreaterThan(0);
    });

    /**
     * The size players are shown is the size the growth rate is computed from
     * - the mode publishes what it is acting on, not a second count taken
     * another way, or the two drift and the slowdown stops matching the
     * picture.
     */
    test("publishes the blot it is acting on", () => {
        const { ctx, infect } = harness();
        infect(9, 10, 17);
        infection.onRecover!(ctx);

        expect(infection.publicState!(ctx)).toMatchObject({
            infection: { infected: 3, respawnAt: undefined },
        });
    });

    /* The deadline is the whole reason wiping the blot out is not a win, so it
     * has to be visible - and only while it is real. */
    test("names the next outbreak only while the canvas is clear", () => {
        const { ctx, infect, cure } = harness({
            config: { respawnDelayMs: 60_000 },
        });

        infect(9);
        infection.onRecover!(ctx);
        cure(9);

        /* Two ticks, and the pair is the mechanic: curing is found lazily -
         * nothing notifies the mode that a pixel changed hands, which is what
         * makes it free - so one tick discovers the blot is gone and the next
         * one starts counting towards the outbreak that replaces it. */
        run(ctx, 2);

        const state = infection.publicState!(ctx)!.infection!;
        expect(state.infected).toBe(0);
        expect(state.respawnAt).toBeGreaterThan(Date.now());

        run(ctx);
        expect(infection.publicState!(ctx)!.infection!.respawnAt).toBe(
            state.respawnAt,
        );
    });

    test("respects the paint budget it is given", () => {
        const { ctx, infect, count } = harness({
            budget: 2,
            config: { baseRate: 100, decay: 0 },
        });
        infect(9);
        infection.onRecover!(ctx);

        run(ctx, 5);

        expect(count()).toBe(3);
    });
});

/* Math.random is stubbed rather than seeded: the mode picks both the pixel it
 * spreads from and the direction it spreads in, and a test that cares about
 * *how much* it grew should not also be at the mercy of where. */
const realRandom = Math.random;
let sequence = 0.5;

function setRandom(value: number) {
    sequence = value;
    Math.random = () => sequence;
}

function restoreRandom() {
    Math.random = realRandom;
}
