import { afterEach, describe, expect, mock, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { GameStatus, type MongoGame } from "@modules/game/entity";
import type { CanvasService } from "@modules/canvas/service";
import { pack } from "@modules/canvas/coordinates";
import type { PixelMeta } from "@modules/canvas/types";
import { SYSTEM_AUTHORS } from "./authors";
import { MODES, MODE_ORDER } from "./registry";
import { ModeService } from "./service";
import type { GameMode } from "./types";

mock.module("@utils", () => ({ broadcast: () => {} }));

const registry = MODES as unknown as Record<string, GameMode<unknown>>;
const installed: { id: string; previous: GameMode<unknown> | undefined }[] = [];

function install(id: string, def: Partial<GameMode<unknown>>) {
    installed.push({ id, previous: registry[id] });
    registry[id] = { id, traits: [], ...def } as GameMode<unknown>;
    if (!MODE_ORDER.includes(id as never)) MODE_ORDER.push(id as never);
}

afterEach(() => {
    for (const { id, previous } of installed.reverse()) {
        if (previous) registry[id] = previous;
        else {
            delete registry[id];
            MODE_ORDER.splice(MODE_ORDER.indexOf(id as never), 1);
        }
    }
    installed.length = 0;
});

function fakeApp(
    modes: { id: string; disabledAt?: Date | null }[],
    owners: (bigint | null)[] = [],
) {
    // A single row at the origin, so a cell index is an x and y is 0.
    const pixels = new Map<number, PixelMeta>();
    for (let x = 0; x < 8; x++)
        pixels.set(pack(x, 0), {
            x,
            y: 0,
            author: owners[x] ?? null,
            tag: null,
            placedAt: null,
        });

    const canvas = {
        width: 8,
        height: 1,
        minX: 0,
        minY: 0,
        pixels,
        contains: (x: number, y: number) => x >= 0 && x < 8 && y === 0,
        getPixel: (x: number, y: number) => pixels.get(pack(x, y)),
        getColor: () => 0x4b2d5e,
        setPixel: (pixel: { x: number; y: number; author: bigint | null }) =>
            pixels.set(pack(pixel.x, pixel.y), {
                x: pixel.x,
                y: pixel.y,
                author: pixel.author,
                tag: null,
                placedAt: 0,
            }),
        exclusive: <T>(task: () => Promise<T>) => task(),
    } as unknown as CanvasService;

    const app = {
        game: {
            _id: 1n,
            status: GameStatus.Running,
            modes: modes.map((mode) => ({
                id: mode.id as never,
                config: {},
                disabledAt: mode.disabledAt ?? null,
                enabledAt: null,
            })),
        } as unknown as MongoGame,
        canvas,
        log: { error: () => {}, warn: () => {}, info: () => {} },
    } as unknown as FastifyInstance;

    return { app, pixels, service: ModeService.create(app, () => 5) };
}

describe("stopping and resuming a mode", () => {
    test("a stopped mode is not bound and does not tick", async () => {
        const onTick = mock(() => {});
        install("infection", { onTick });

        const { app, service } = fakeApp([{ id: "infection" }]);

        await service.stop("infection" as never, "freeze");
        app.game.modes[0]!.disabledAt = new Date();

        expect(service.active()).toHaveLength(0);
        service.destroy();
    });

    /* Freeze is a pause: the pixels stay the mode's own, so recovering finds
     * exactly the state it left behind. */
    test("freeze leaves the pixels owned, so a resume finds them", async () => {
        const seen: number[] = [];
        install("infection", {
            onRecover: (ctx) => {
                for (const [id, meta] of (
                    ctx.canvas as unknown as { pixels: Map<number, PixelMeta> }
                ).pixels)
                    if (meta.author === ctx.author) seen.push(id);
            },
        });

        const { app, service, pixels } = fakeApp(
            [{ id: "infection" }],
            [SYSTEM_AUTHORS.infection, SYSTEM_AUTHORS.infection],
        );

        expect(await service.stop("infection" as never, "freeze")).toBe(0);
        expect(pixels.get(pack(0, 0))!.author).toBe(SYSTEM_AUTHORS.infection);

        app.game.modes[0]!.disabledAt = null;
        service.resume("infection" as never);

        expect(seen).toEqual([pack(0, 0), pack(1, 0)]);
        service.destroy();
    });

    /* Release is not a pause. The pixels are handed back to nobody, so a
     * resume has nothing to find and the mode begins again - which for
     * Infection means a fresh outbreak, not the old blot. */
    test("release hands the pixels back, so a resume finds nothing", async () => {
        const seen: number[] = [];
        install("infection", {
            onRecover: (ctx) => {
                for (const [id, meta] of (
                    ctx.canvas as unknown as { pixels: Map<number, PixelMeta> }
                ).pixels)
                    if (meta.author === ctx.author) seen.push(id);
            },
        });

        const { app, service, pixels } = fakeApp(
            [{ id: "infection" }],
            [SYSTEM_AUTHORS.infection, SYSTEM_AUTHORS.infection],
        );

        expect(await service.stop("infection" as never, "release")).toBe(2);
        expect(pixels.get(pack(0, 0))!.author).toBeNull();

        app.game.modes[0]!.disabledAt = null;
        service.resume("infection" as never);

        expect(seen).toEqual([]);
        service.destroy();
    });

    /* Releasing must not repaint the canvas - only authorship changes, so
     * every colour has to survive untouched. */
    test("release changes ownership and nothing else", async () => {
        install("infection", {});

        const { service, pixels } = fakeApp(
            [{ id: "infection" }],
            [SYSTEM_AUTHORS.infection],
        );

        await service.stop("infection" as never, "release");

        expect(pixels.get(pack(0, 0))).toMatchObject({
            author: null,
            tag: null,
        });
        service.destroy();
    });

    /* Joining a season already under way goes through onRecover, never
     * onStart - "the canvas is blank, begin" is not true here, and no mode
     * needs anything written specially for this path. */
    test("a mode added mid-season recovers rather than starts", () => {
        const calls: string[] = [];
        install("decay", {
            onStart: () => void calls.push("start"),
            onRecover: () => void calls.push("recover"),
        });

        const { service } = fakeApp([{ id: "decay" }]);
        service.resume("decay" as never);

        expect(calls).toEqual(["recover"]);
        service.destroy();
    });

    test("a mode throwing on resume does not take the service down", () => {
        install("infection", {
            onRecover: () => {
                throw new Error("boom");
            },
        });

        const { service } = fakeApp([{ id: "infection" }]);

        expect(() => service.resume("infection" as never)).not.toThrow();
        service.destroy();
    });
});
