import { describe, expect, test } from "bun:test";
import { MODE_MANIFESTS } from "@shared";
import type { PixelMeta } from "@modules/canvas";
import { SYSTEM_AUTHORS } from "../authors";
import type { ModeContext } from "../types";
import { decay, type DecayConfig } from "./decay";

const defaults = MODE_MANIFESTS.decay.defaults as unknown as DecayConfig;
const PLAYER = 900_000_000_000_000_001n;
const NOW = 1_800_000_000_000;

/* A single row at the origin, so a cell index is an x and y is always 0. */
function harness(config: Partial<DecayConfig> = {}, size = 16) {
    const pixels = new Map<number, PixelMeta>();
    const colors = new Map<number, number>();

    for (let x = 0; x < size; x++) colors.set(x, 0xffffff);

    const ctx = {
        config: { ...defaults, ...config },
        canvas: {
            width: size,
            height: 1,
            minX: 0,
            minY: 0,
            getPixel: (x: number) => pixels.get(x),
            getColor: (x: number) => colors.get(x) ?? 0xffffff,
        },
        log: { info: () => {}, warn: () => {}, error: () => {} },
        online: 5,
        author: SYSTEM_AUTHORS.decay,
        scratch: new Map(),
        paint: (batch: Iterable<{ x: number; y: number; color: number }>) => {
            let painted = 0;
            for (const pixel of batch) {
                colors.set(pixel.x, pixel.color);
                pixels.set(pixel.x, {
                    x: pixel.x,
                    y: pixel.y,
                    author: SYSTEM_AUTHORS.decay,
                    tag: null,
                    // As the real Painter does: a write restamps the pixel.
                    placedAt: Date.now(),
                });
                painted++;
            }
            return painted;
        },
    } as unknown as ModeContext<DecayConfig>;

    return {
        ctx,
        colors,
        paint: (x: number, color: number, placedAt: number | null) => {
            colors.set(x, color);
            pixels.set(x, { x, y: 0, author: PLAYER, tag: null, placedAt });
        },
    };
}

const at = <T>(now: number, run: () => T): T => {
    const real = Date.now;
    Date.now = () => now;
    try {
        return run();
    } finally {
        Date.now = real;
    }
};

describe("decay", () => {
    test("fades art nobody has touched in a while", () => {
        const { ctx, colors, paint } = harness({ ageMs: 1000, scanTicks: 1 });
        paint(0, 0x000000, NOW - 5000);

        at(NOW, () => decay.onTick!(ctx));

        expect(colors.get(0)).not.toBe(0x000000);
        expect(colors.get(0)! & 0xff).toBeGreaterThan(0);
    });

    test("leaves art that is still being tended", () => {
        const { ctx, colors, paint } = harness({ ageMs: 10_000, scanTicks: 1 });
        paint(0, 0x000000, NOW - 1000);

        at(NOW, () => decay.onTick!(ctx));

        expect(colors.get(0)).toBe(0x000000);
    });

    /* Repainting restamps the pixel, so it cannot fade again until it has been
     * abandoned for another full ageMs. That is what makes the rate one step
     * per ageMs rather than one per scan, and what makes a single touch put a
     * piece back to the beginning. */
    test("does not fade the same pixel twice in a row", () => {
        const { ctx, colors, paint } = harness({ ageMs: 1000, scanTicks: 1 });
        paint(0, 0x000000, NOW - 5000);

        at(NOW, () => decay.onTick!(ctx));
        const once = colors.get(0)!;

        at(NOW + 1, () => decay.onTick!(ctx));

        expect(colors.get(0)).toBe(once);
    });

    /* Fading by a fraction of what is left never actually arrives. Two guards
     * against the tail: a step that lands close enough goes all the way... */
    test("snaps home instead of approaching white forever", () => {
        const { ctx, colors, paint } = harness({
            ageMs: 1000,
            scanTicks: 1,
            stepFraction: 0.9,
        });
        paint(0, 0xf0f0f0, NOW - 5000);

        at(NOW, () => decay.onTick!(ctx));

        expect(colors.get(0)).toBe(0xffffff);
    });

    /* ...and one that is already there is never picked up at all, so a pixel a
     * shade off white does not get rewritten into every delta forever. */
    test("leaves a pixel that is already as good as white", () => {
        const { ctx, colors, paint } = harness({ ageMs: 1000, scanTicks: 1 });
        paint(0, 0xfefefe, NOW - 5000);

        at(NOW, () => decay.onTick!(ctx));

        expect(colors.get(0)).toBe(0xfefefe);
    });

    test("ignores pixels that are already white", () => {
        const { ctx, colors } = harness({ ageMs: 1000, scanTicks: 1 });

        at(NOW, () => decay.onTick!(ctx));

        expect([...colors.values()].every((color) => color === 0xffffff)).toBe(
            true,
        );
    });

    /**
     * A null `placedAt` is a pixel nobody can date - what a rollback restores,
     * whose original paint time is long gone. Ageing something out from under
     * a player on a time the server does not have is the wrong direction to
     * guess in. (This used to be a *negative* time, the bound an expansion
     * keyframe handed down; nothing produces one now.)
     */
    test("leaves a pixel whose time is unknown", () => {
        const { ctx, colors, paint } = harness({ ageMs: 1000, scanTicks: 1 });
        paint(0, 0x000000, null);

        at(NOW, () => decay.onTick!(ctx));

        expect(colors.get(0)).toBe(0x000000);
    });

    /* A full pass at the size cap is 1.5M reads; doing that every tick to find
     * a few hundred pixels would be the most expensive thing on the server. */
    test("spreads one pass over scanTicks, and wraps", () => {
        const { ctx, colors, paint } = harness({ ageMs: 1000, scanTicks: 4 });
        for (let id = 0; id < 16; id++) paint(id, 0x000000, NOW - 5000);

        at(NOW, () => decay.onTick!(ctx));

        const touched = [...colors.values()].filter(
            (color) => color !== 0x000000,
        ).length;
        expect(touched).toBe(4);

        // Second tick picks up where it left off rather than starting over.
        at(NOW + 1, () => decay.onTick!(ctx));
        expect(colors.get(4)).not.toBe(0x000000);
    });

    test("never exceeds maxPerTick", () => {
        const { ctx, colors, paint } = harness({
            ageMs: 1000,
            scanTicks: 1,
            maxPerTick: 3,
        });
        for (let id = 0; id < 16; id++) paint(id, 0x000000, NOW - 5000);

        at(NOW, () => decay.onTick!(ctx));

        expect(
            [...colors.values()].filter((color) => color !== 0x000000).length,
        ).toBe(3);
    });
});
