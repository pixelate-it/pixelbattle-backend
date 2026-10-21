import {
    afterEach,
    describe,
    expect,
    mock,
    setSystemTime,
    test,
} from "bun:test";
import type { FastifyInstance } from "fastify";
import { config } from "@core/config";
import { GameStatus, type MongoGame } from "@modules/game/entity";
import type { CanvasService } from "@modules/canvas";
import { pack } from "@modules/canvas";
import type { PixelMeta } from "@modules/canvas";
import { SYSTEM_AUTHORS } from "./authors";
import { MODES, MODE_ORDER } from "./registry";
import { ModeService } from "./service";
import type { GameMode, ModeContext } from "./types";

mock.module("@utils", () => ({ broadcast: () => {} }));

const registry = MODES as unknown as Record<string, GameMode<unknown>>;
const installed: {
    id: string;
    previous: GameMode<unknown> | undefined;
    ordered: boolean;
}[] = [];

/**
 * Puts a stand-in mode in the registry for the length of one test.
 *
 * Both halves matter: `MODES` is what binding looks the implementation up in,
 * and `MODE_ORDER` is the order the service applies them in - it is a snapshot
 * taken at load, precisely so production order cannot drift at run time.
 */
function install(id: string, def: Partial<GameMode<unknown>>) {
    /* Some of these shadow real modes ("infection" is one). Put the original
     * back afterwards rather than deleting the key, or the suite runs the rest
     * of its tests against a registry with a hole in it. */
    const previous = registry[id];
    const ordered = !MODE_ORDER.includes(id as never);

    registry[id] = { id, traits: [], ...def } as GameMode<unknown>;
    if (ordered) MODE_ORDER.push(id as never);

    installed.push({ id, previous, ordered });
}

afterEach(() => {
    for (const { id, previous, ordered } of installed.reverse()) {
        if (previous) registry[id] = previous;
        else delete registry[id];

        if (ordered) MODE_ORDER.splice(MODE_ORDER.indexOf(id as never), 1);
    }
    installed.length = 0;
});

function fakeApp(
    modes: { id: string; config?: Record<string, unknown> }[],
    { status = GameStatus.Running, online = 5, resizeThrows = false } = {},
) {
    // 8x2 at the origin, so a cell index is a row-major coordinate on it.
    const at = (cell: number) => ({ x: cell % 8, y: Math.floor(cell / 8) });

    const pixels = new Map<number, PixelMeta>();
    for (let cell = 0; cell < 16; cell++) {
        const { x, y } = at(cell);
        pixels.set(pack(x, y), {
            x,
            y,
            author: null,
            tag: null,
            placedAt: null,
        });
    }

    const canvas = {
        width: 8,
        height: 2,
        minX: 0,
        minY: 0,
        pixels,
        getPixel: (x: number, y: number) => pixels.get(pack(x, y)),
        contains: (x: number, y: number) => x >= 0 && y >= 0 && x < 8 && y < 2,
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

    const game = {
        id: 1n,
        status,
        modes: modes.map((mode) => ({
            id: mode.id as never,
            config: mode.config ?? {},
        })),
    } as unknown as MongoGame;

    const broadcasts = mock(() => {});
    const resizes: [number, number, string][] = [];

    const app = {
        game,
        canvas,
        games: {
            broadcastState: broadcasts,
            resizeCanvas: async (w: number, h: number, anchor: string) => {
                resizes.push([w, h, anchor]);
                if (resizeThrows) throw new Error("nope");
            },
        },
        log: { error: () => {}, warn: () => {}, info: () => {} },
    } as unknown as FastifyInstance;

    return {
        app,
        pixels,
        broadcasts,
        resizes,
        service: ModeService.create(app, () => online),
        setGame: (next: Partial<MongoGame>) =>
            Object.assign(app.game as MongoGame, next),
    };
}

/** Drives one sweep without waiting on the interval. */
const sweep = (service: ModeService) =>
    (service as unknown as { sweep(): Promise<void> }).sweep();

/** Drives the state push at a chosen moment, since it is throttled by time. */
const pushState = (service: ModeService, now: number) =>
    (service as unknown as { pushState(now: number): void }).pushState(now);

describe("ModeService", () => {
    test("binds only the modes the season declares, in registry order", () => {
        install("alpha", {});
        install("beta", {});

        const { service } = fakeApp([{ id: "beta" }]);

        expect(service.active().map((mode) => mode.def.id)).toEqual([
            "beta" as never,
        ]);
        service.destroy();
    });

    test("gives a mode its own reserved author", () => {
        install("infection", {});

        const { service } = fakeApp([{ id: "infection" }]);

        expect(service.active()[0]!.ctx.author).toBe(SYSTEM_AUTHORS.infection);
        service.destroy();
    });

    test("a tick paints under that author", async () => {
        install("infection", {
            onTick: (ctx) => void ctx.paint([{ x: 3, y: 0, color: 0x4b2d5e }]),
        });

        const { service, pixels } = fakeApp([{ id: "infection" }]);
        await sweep(service);

        expect(pixels.get(pack(3, 0))!.author).toBe(SYSTEM_AUTHORS.infection);
        service.destroy();
    });

    /* Between seasons the canvas is frozen and still being served: a mode
     * painting on it would edit a finished season's artwork. */
    test("does not sweep unless a season is running", async () => {
        const onTick = mock(() => {});
        install("infection", { onTick });

        const { service } = fakeApp([{ id: "infection" }], {
            status: GameStatus.Ended,
        });
        await sweep(service);

        expect(onTick).not.toHaveBeenCalled();
        service.destroy();
    });

    /* A mode is a season's rules, not the server. One throwing costs it its
     * turn; it must not take the sweep - or the other modes - down with it. */
    test("one mode throwing does not stop the others", async () => {
        const painted = mock(() => {});

        install("infection", {
            onTick: () => {
                throw new Error("boom");
            },
        });
        install("decay", {
            onTick: (ctx) => {
                painted();
                ctx.paint([{ x: 1, y: 0, color: 0xffffff }]);
            },
        });

        const { service, pixels } = fakeApp([
            { id: "infection" },
            { id: "decay" },
        ]);
        await sweep(service);

        expect(painted).toHaveBeenCalled();
        expect(pixels.get(pack(1, 0))!.author).toBe(SYSTEM_AUTHORS.decay);
        service.destroy();
    });

    test("paint outside a tick is refused", () => {
        let escaped: ModeContext<unknown> | null = null;
        install("infection", {
            onStart: (ctx) => {
                escaped = ctx;
            },
        });

        const { service } = fakeApp([{ id: "infection" }]);
        service.start();

        expect(() => escaped!.paint([{ x: 0, y: 0, color: 0x000000 }])).toThrow(
            /only available inside onTick/,
        );
        service.destroy();
    });

    /**
     * `GameService` replaces the game document on every save - a recording
     * filename, a status, an expansion. Rebinding on document identity would
     * throw a mode's scratch away several times a season, quietly restarting
     * whatever it was counting.
     */
    test("keeps scratch across a document replacement within a season", () => {
        install("infection", {});

        const { service, setGame } = fakeApp([{ id: "infection" }]);
        service.active()[0]!.ctx.scratch.set("carry", 0.5);

        setGame({ recording: "1.mltn" });

        expect(service.active()[0]!.ctx.scratch.get("carry")).toBe(0.5);
        service.destroy();
    });

    /**
     * A rebind is triggered by *any* mode being switched on or stopped, and
     * the modes that were not touched have no idea it happened. Infection kept
     * its blot in `scratch`: dropping it left the mode looking at a canvas
     * covered in its own pixels while believing it had none, so it declared
     * itself extinct, seeded a fresh outbreak, and left the old blot standing
     * there growing not at all for the rest of the season.
     */
    test("keeps scratch when another mode is switched on mid-season", () => {
        install("infection", {});
        install("decay", {});

        const { service, app } = fakeApp([{ id: "infection" }]);
        service.active()[0]!.ctx.scratch.set("blot", [1, 2, 3]);

        // What enableMode does: adds the entry, then forces a rebind.
        (app.game.modes as unknown[]).push({
            id: "decay" as never,
            config: {},
            disabledAt: null,
            enabledAt: null,
            trialUntil: null,
        });
        service.reload();

        const infection = service
            .active()
            .find((mode) => mode.def.id === ("infection" as never))!;

        expect(infection.ctx.scratch.get("blot")).toEqual([1, 2, 3]);
        service.destroy();
    });

    test("rebinds - and so resets scratch - when the season changes", () => {
        install("infection", {});

        const { service, setGame } = fakeApp([{ id: "infection" }]);
        service.active()[0]!.ctx.scratch.set("carry", 0.5);

        setGame({ id: 2n });

        expect(service.active()[0]!.ctx.scratch.get("carry")).toBeUndefined();
        service.destroy();
    });

    test("hands a mode the live online count", () => {
        install("infection", {});

        const { service } = fakeApp([{ id: "infection" }], { online: 42 });

        expect(service.active()[0]!.ctx.online).toBe(42);
        service.destroy();
    });

    test("a mode ticks no faster than it declared", async () => {
        const onTick = mock(() => {});
        install("infection", { onTick, tickMs: 60_000 });

        const { service } = fakeApp([{ id: "infection" }]);

        await sweep(service);
        await sweep(service);

        expect(onTick).toHaveBeenCalledTimes(1);
        service.destroy();
    });

    /* The manifests make `tickMs` an admin setting. Only the implementation's
     * default used to be read, so a mode configured to tick once a minute
     * still ticked every second. */
    test("a mode ticks at the period its season configured", async () => {
        const onTick = mock(() => {});
        install("infection", { onTick, tickMs: 1000 });

        const { service } = fakeApp([
            { id: "infection", config: { tickMs: 60_000 } },
        ]);

        const base = new Date("2026-07-26T12:00:00.000Z").getTime();
        try {
            setSystemTime(new Date(base));
            await sweep(service);

            // Past the implementation's period, inside the configured one.
            setSystemTime(new Date(base + 5_000));
            await sweep(service);
            expect(onTick).toHaveBeenCalledTimes(1);

            setSystemTime(new Date(base + 61_000));
            await sweep(service);
            expect(onTick).toHaveBeenCalledTimes(2);
        } finally {
            setSystemTime();
            service.destroy();
        }
    });

    test("a paused mode does not tick until it is let go", async () => {
        const onTick = mock(() => {});
        install("infection", { onTick });

        const { service } = fakeApp([{ id: "infection" }]);

        service.pause("infection" as never);
        await sweep(service);
        expect(onTick).not.toHaveBeenCalled();

        service.unpause("infection" as never);
        await sweep(service);
        expect(onTick).toHaveBeenCalledTimes(1);
        service.destroy();
    });

    // -- owning the canvas size --------------------------------------------

    /* Which modes are due used to be read before the sweep queued for the
     * lock, so a mode stopped while it waited still ticked - and a resize it
     * asked for was carried out for a mode that was off. */
    test("a mode stopped while the sweep waited for the lock does not resize", async () => {
        install("infection", {
            traits: ["relocates"],
            onTick: (ctx) => ctx.requestResize(12, 12, "center"),
        });

        const { service, resizes, app } = fakeApp([{ id: "infection" }]);

        let release!: () => void;
        const held = new Promise<void>((resolve) => (release = resolve));
        const canvas = app.canvas as unknown as {
            exclusive: <T>(task: () => Promise<T>) => Promise<T>;
        };
        canvas.exclusive = async (task) => {
            await held;
            return task();
        };

        const sweeping = sweep(service);

        // What disableMode does: publishes the row, then stops the mode.
        (app.game.modes[0] as { disabledAt: Date | null }).disabledAt =
            new Date();
        await service.stop("infection" as never, "freeze");

        release();
        await sweeping;

        expect(resizes).toEqual([]);
        service.destroy();
    });

    /* A tick runs inside the sweep's exclusive() hold on the canvas, and
     * resizing takes that same hold - doing it from the tick would have the
     * canvas wait on itself. So the tick asks and the service carries it out
     * afterwards. */
    test("carries out a size a mode asked for, once the sweep has let go", async () => {
        install("infection", {
            traits: ["relocates"],
            onTick: (ctx) => ctx.requestResize(12, 12, "center"),
        });

        const { service, resizes } = fakeApp([{ id: "infection" }]);
        await sweep(service);

        expect(resizes).toEqual([[12, 12, "center"]]);
        service.destroy();
    });

    test("asking for the size it already is does nothing", async () => {
        install("infection", {
            traits: ["relocates"],
            onTick: (ctx) => ctx.requestResize(8, 2, "center"),
        });

        const { service, resizes } = fakeApp([{ id: "infection" }]);
        await sweep(service);

        expect(resizes).toEqual([]);
        service.destroy();
    });

    /* The trait is what says a mode owns the season's size, and it is
     * exclusive - so it is also what stops two modes fighting over one
     * number. */
    test("a mode without the trait may not resize", async () => {
        install("infection", {
            onTick: (ctx) => ctx.requestResize(12, 12, "center"),
        });

        const { service, resizes } = fakeApp([{ id: "infection" }]);
        await sweep(service);

        expect(resizes).toEqual([]);
        expect(service.relocating()).toBe(false);
        service.destroy();
    });

    test("says when a mode owns the size", () => {
        install("infection", { traits: ["relocates"] });

        const { service } = fakeApp([{ id: "infection" }]);

        expect(service.relocating()).toBe(true);
        service.destroy();
    });

    /* Cleared before the work, so a resize that throws is not retried every
     * sweep for the rest of the season - the mode asks again when it next
     * wants to, with a size that reflects the canvas as it is by then. */
    test("does not repeat a resize that failed", async () => {
        install("infection", {
            traits: ["relocates"],
            onTick: (ctx) => {
                if (!ctx.scratch.get("asked")) {
                    ctx.scratch.set("asked", true);
                    ctx.requestResize(12, 12, "center");
                }
            },
        });

        const { service, resizes } = fakeApp([{ id: "infection" }], {
            resizeThrows: true,
        });

        await sweep(service);
        await sweep(service);

        expect(resizes).toEqual([[12, 12, "center"]]);
        service.destroy();
    });

    // -- what the client is told ------------------------------------------

    test("lists every running mode, with whatever it publishes", () => {
        install("infection", {
            publicState: () => ({ infection: { infected: 7 } }),
        });
        /* A mode with nothing to say is still listed: the id alone is what
         * tells an already-connected client the mode is running. */
        install("decay", {});

        const { service } = fakeApp([{ id: "infection" }, { id: "decay" }]);

        expect(service.states()).toEqual([
            { id: "infection" as never, infection: { infected: 7 } },
            { id: "decay" as never },
        ]);
        service.destroy();
    });

    test("a mode failing to describe itself keeps its place and the others", () => {
        install("infection", {
            publicState: () => {
                throw new Error("boom");
            },
        });
        install("decay", { publicState: () => ({ palette: { colors: [1] } }) });

        const { service } = fakeApp([{ id: "infection" }, { id: "decay" }]);

        expect(service.states()).toEqual([
            { id: "infection" as never },
            { id: "decay" as never, palette: { colors: [1] } },
        ]);
        service.destroy();
    });

    test("broadcasts when the modes start saying something else", () => {
        let infected = 1;
        install("infection", {
            publicState: () => ({ infection: { infected } }),
        });

        const { service, broadcasts } = fakeApp([{ id: "infection" }]);
        const start = 1_000_000;

        pushState(service, start);
        expect(broadcasts).toHaveBeenCalledTimes(1);

        /* Unchanged: silent however long it has been. This one goes to every
         * connected client, so "nothing moved" has to cost nothing. */
        pushState(service, start + 60_000);
        expect(broadcasts).toHaveBeenCalledTimes(1);

        infected = 2;
        pushState(service, start + 120_000);
        expect(broadcasts).toHaveBeenCalledTimes(2);

        service.destroy();
    });

    /* A blot changes size every second; a broadcast to everybody every second
     * is not what that is worth. Change is measured against what was last
     * *sent*, so a value that wobbles inside one window and comes back never
     * reaches the wire at all. */
    test("does not broadcast again inside the throttle window", () => {
        let infected = 1;
        install("infection", {
            publicState: () => ({ infection: { infected } }),
        });

        const { service, broadcasts } = fakeApp([{ id: "infection" }]);
        const start = 1_000_000;

        pushState(service, start);

        infected = 2;
        pushState(service, start + 1000);
        expect(broadcasts).toHaveBeenCalledTimes(1);

        infected = 1;
        pushState(service, start + config.modes.statePushMs);
        expect(broadcasts).toHaveBeenCalledTimes(1);

        service.destroy();
    });

    test("notify reaches every mode", () => {
        const seen: number[][] = [];
        install("infection", {
            onPlaced: (_ctx, ids) => void seen.push([...ids]),
        });

        const { service } = fakeApp([{ id: "infection" }]);
        service.notify(new Set([4, 5]));

        expect(seen).toEqual([[4, 5]]);
        service.destroy();
    });
});
