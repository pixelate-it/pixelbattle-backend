import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setSystemTime } from "bun:test";
import type { FastifyInstance } from "fastify";
import type { CanvasAnchor, CanvasService } from "@modules/canvas";
import { config } from "@core/config";
import { GameStatus, type MongoGame } from "./entity";
import { GameService } from "./service";

/* Bun's fake clock does not engage for a zero base timestamp, so anchor
 * everything to a real-looking instant. */
const NOW = new Date("2026-07-26T12:00:00.000Z").getTime();
const MINUTE = 60_000;

/**
 * Mirrors `GameService`'s own private `timestamp()`. The fake repository's
 * `modes` round-trips through `JSON.stringify`/`JSON.parse` now, the same as
 * a real Postgres JSONB column does - a `Date` nested inside comes back an
 * ISO string, not a `Date` instance (schema.ts's own note on this).
 */
function asDate(value: unknown): Date {
    return value instanceof Date ? value : new Date(value as string | number);
}

const makeGame = (over: Partial<MongoGame> = {}): MongoGame => ({
    id: 1n,
    name: "Season 1",
    status: GameStatus.Scheduled,
    cooldown: 500,
    width: 100,
    height: 100,
    minX: 0,
    minY: 0,
    startsAt: new Date(NOW + MINUTE),
    endsAt: null,
    startedAt: null,
    endedAt: null,
    tagsEnabled: true,
    territoryRules: { ...config.territories, sectorSize: 64 },
    modes: [],
    statsComputedAt: null,
    statsStartedAt: null,
    statsError: null,
    territoriesComputedAt: null,
    recording: null,
    discordEventId: null,
    ...over,
});

/** In-memory stand-in for GameRepository, mirroring the queries it exposes. */
function makeApp(seed: MongoGame[]) {
    const store = new Map(seed.map((game) => [game.id, game]));

    const games = {
        findRunning: async () =>
            [...store.values()].find(
                (game) => game.status === GameStatus.Running,
            ) ?? null,
        // Mirrors the { endedAt: -1, startsAt: -1 } sort, nulls last.
        findLastEnded: async () =>
            [...store.values()]
                .filter((game) => game.status === GameStatus.Ended)
                .sort(
                    (a, b) =>
                        (b.endedAt?.getTime() ?? -Infinity) -
                            (a.endedAt?.getTime() ?? -Infinity) ||
                        b.startsAt.getTime() - a.startsAt.getTime(),
                )[0] ?? null,
        findDue: async (now: Date) =>
            [...store.values()]
                .filter(
                    (game) =>
                        game.status === GameStatus.Scheduled &&
                        game.startsAt <= now,
                )
                .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime()),
        findUpcoming: async (limit = 25) =>
            [...store.values()]
                .filter((game) => game.status === GameStatus.Scheduled)
                .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())
                .slice(0, limit),
        findMissingDiscordEvent: async () => [],
        findCancelledWithDiscordEvent: async () => [],
        findById: async (id: bigint) => store.get(id) ?? null,
        // Equality filters only - all the service asks this stand-in for.
        findOne: async (filter: Partial<MongoGame>) =>
            [...store.values()].find((game) =>
                Object.entries(filter).every(
                    ([key, value]) => game[key as keyof MongoGame] === value,
                ),
            ) ?? null,
        insertOne: async (game: MongoGame & { modes: unknown }) => {
            /* Real Postgres round-trips `modes` through JSON (see
             * base.repository.ts's insertOne) - the stand-in has to mimic
             * that, since the service now hands this a JSON.stringify'd
             * string, not the array it keeps for itself. */
            const stored = {
                ...game,
                ...(typeof game.modes === "string"
                    ? { modes: JSON.parse(game.modes) }
                    : {}),
            } as MongoGame;

            store.set(stored.id, stored);
            return stored;
        },
        updateOne: async (
            { id, ...rest }: { id: bigint; status?: GameStatus },
            update: Partial<MongoGame> & { modes?: unknown },
        ) => {
            const current = store.get(id);
            if (!current) return null;

            /* Conditional updates are how the service claims a game
             * atomically, so the filter has to actually filter. */
            if (rest.status !== undefined && current.status !== rest.status)
                return null;

            const next = {
                ...current,
                ...update,
                ...(typeof update.modes === "string"
                    ? { modes: JSON.parse(update.modes) }
                    : {}),
            } as MongoGame;
            store.set(id, next);
            return next;
        },
    };

    const app = {
        log: { info() {}, warn() {}, error() {} },
        repository: { games },
    } as unknown as FastifyInstance;

    return { app, store };
}

const freshColors = (size: number) => new Uint8ClampedArray(size).fill(255);
type MockColors = ReturnType<typeof freshColors>;
type MockPixels = Map<number, unknown>;

/** Records the order of the canvas/recording calls a transition makes. */
function makeCanvas(width = 100, height = 100) {
    const calls: string[] = [];

    const canvas = {
        width,
        height,
        /* Modelled, not omitted: attach() reconciles the document against
         * these, so a stub without them makes the service write `undefined`
         * over a real column and nothing notices. */
        minX: 0,
        minY: 0,
        // Distinct per instance so a restored reference is provably the same
        // array, not a coincidentally-equal fresh one.
        colors: freshColors(width * height) as MockColors,
        pixels: new Map() as MockPixels,
        calls,
        exclusive: <T>(task: () => Promise<T>) => task(),
        flush: async () => {
            calls.push("flush");
        },
        buildImage: async () => {
            calls.push("buildImage");
        },
        reset(w: number, h: number, min = { x: 0, y: 0 }) {
            calls.push(`reset:${w}x${h}@${min.x},${min.y}`);
            canvas.width = w;
            canvas.height = h;
            canvas.minX = min.x;
            canvas.minY = min.y;
            // The real reset() swaps in a fresh blank buffer wholesale.
            canvas.colors = freshColors(w * h);
            canvas.pixels = new Map();
        },
        restoreSnapshot(snapshot: {
            width: number;
            height: number;
            minX: number;
            minY: number;
            colors: MockColors;
            pixels: MockPixels;
        }) {
            calls.push("restoreSnapshot");
            canvas.width = snapshot.width;
            canvas.height = snapshot.height;
            canvas.minX = snapshot.minX;
            canvas.minY = snapshot.minY;
            canvas.colors = snapshot.colors;
            canvas.pixels = snapshot.pixels;
        },
        resize(w: number, h: number, anchor: string) {
            calls.push(`resize:${w}x${h}:${anchor}`);

            /* Only "center" is exercised below, and only to prove the corner
             * reaches the document - the real anchor maths has its own tests
             * in canvas.test.ts. */
            const offset =
                anchor === "center"
                    ? {
                          x: Math.floor((w - canvas.width) / 2),
                          y: Math.floor((h - canvas.height) / 2),
                      }
                    : { x: 0, y: 0 };

            canvas.width = w;
            canvas.height = h;
            canvas.minX -= offset.x;
            canvas.minY -= offset.y;

            return offset;
        },
        contract(w: number, h: number, anchor: string) {
            calls.push(`contract:${w}x${h}:${anchor}`);

            const cut = {
                x: anchor === "center" ? Math.floor((canvas.width - w) / 2) : 0,
                y:
                    anchor === "center"
                        ? Math.floor((canvas.height - h) / 2)
                        : 0,
            };

            canvas.width = w;
            canvas.height = h;
            canvas.minX += cut.x;
            canvas.minY += cut.y;

            return { offset: { x: -cut.x, y: -cut.y }, destroyed: 0 };
        },
        recording: {
            filename: "1753531200000.mltn" as string | null,
            roll: async () => {
                calls.push("roll");
                return "1753531200000.mltn";
            },
            close: async () => {
                calls.push("close");
            },
            finalize: async () => {
                calls.push("finalize");
            },
            writeResize: async () => {
                calls.push("writeResize");
            },
        },
    };

    return canvas as unknown as CanvasService & { calls: string[] };
}

/** tick() is private; the scheduler's behaviour is what these tests cover. */
const tick = (service: GameService) =>
    (service as unknown as { tick(): Promise<void> }).tick();

/* attach() arms a real setInterval, so a service left undestroyed keeps
 * ticking against a stale store for the rest of the run. */
const attached: GameService[] = [];
const track = (service: GameService) => {
    attached.push(service);
    return service;
};

beforeEach(() => setSystemTime(new Date(NOW)));
afterEach(() => {
    while (attached.length) attached.pop()!.destroy();
    setSystemTime();
});

describe("GameService bootstrap", () => {
    test("seeds a running game into an empty database", async () => {
        const { app, store } = makeApp([]);
        const service = await GameService.create(app);

        expect(service.current.status).toBe(GameStatus.Running);
        // Against config, not a literal: GAME_DEFAULT_WIDTH is in .env.example,
        // so a developer who has it set would fail a hardcoded 100.
        expect(service.current.width).toBe(config.game.width);
        expect(service.current.name).toBe(config.game.name);
        expect(store.size).toBe(1);
    });

    test("adopts the running game over a finished one", async () => {
        const { app } = makeApp([
            makeGame({ id: 1n, status: GameStatus.Ended }),
            makeGame({ id: 2n, status: GameStatus.Running }),
        ]);

        const service = await GameService.create(app);

        expect(service.current.id).toBe(2n);
    });

    test("falls back to the last finished game between seasons", async () => {
        const { app } = makeApp([
            makeGame({
                id: 1n,
                status: GameStatus.Ended,
                startsAt: new Date(NOW - 10 * MINUTE),
            }),
            makeGame({
                id: 2n,
                status: GameStatus.Ended,
                startsAt: new Date(NOW - MINUTE),
            }),
        ]);

        const service = await GameService.create(app);

        expect(service.current.id).toBe(2n);
    });

    test("prefers the season that finished last, not the one scheduled last", async () => {
        const { app } = makeApp([
            // Started later, but was a short season that finished first.
            makeGame({
                id: 1n,
                status: GameStatus.Ended,
                startsAt: new Date(NOW - MINUTE),
                endedAt: new Date(NOW - 30 * MINUTE),
            }),
            makeGame({
                id: 2n,
                status: GameStatus.Ended,
                startsAt: new Date(NOW - 10 * MINUTE),
                endedAt: new Date(NOW - MINUTE),
            }),
        ]);

        const service = await GameService.create(app);

        expect(service.current.id).toBe(2n);
    });

    test("adopts an announced game rather than inventing a season", async () => {
        const { app, store } = makeApp([
            makeGame({ id: 1n, startsAt: new Date(NOW + 10 * MINUTE) }),
        ]);

        const service = await GameService.create(app);

        expect(service.current.id).toBe(1n);
        expect(service.current.status).toBe(GameStatus.Scheduled);
        // No bootstrap game invented alongside it.
        expect(store.size).toBe(1);
    });
});

describe("GameService scheduling", () => {
    const attach = async (seed: MongoGame[], canvas = makeCanvas()) => {
        const { app, store } = makeApp(seed);
        const service = track(await GameService.create(app));

        await service.attach(canvas);
        canvas.calls.length = 0;

        return { service, store, canvas, app };
    };

    test("adopts the recording it is being played on", async () => {
        /* Only start() names a game's recording, so one that became current
         * without passing through it - the boot bootstrap - carried none. The
         * aggregation job reads that name and nothing else, so the season
         * ended as statsError "no_recording" with nothing to show for it. */
        const { store } = await attach([
            makeGame({
                id: 1n,
                status: GameStatus.Running,
                startedAt: new Date(NOW - MINUTE),
                recording: null,
            }),
        ]);

        expect(store.get(1n)!.recording).toBe("1753531200000.mltn");
    });

    test("leaves a recording that is the one being written alone", async () => {
        const { store } = await attach([
            makeGame({
                id: 1n,
                status: GameStatus.Running,
                startedAt: new Date(NOW - MINUTE),
                recording: "1753531200000.mltn",
            }),
        ]);

        expect(store.get(1n)!.recording).toBe("1753531200000.mltn");
    });

    test("follows the canvas onto a file other than the one it names", async () => {
        /* Boot recovers the file the row names. If recover() refused it and
         * rolled a fresh one, a row left naming the refused file would have
         * every later boot refuse it again and roll yet another, each time
         * stranding what the last one recorded. */
        const { store } = await attach([
            makeGame({
                id: 1n,
                status: GameStatus.Running,
                startedAt: new Date(NOW - MINUTE),
                recording: "its-old.mltn",
            }),
        ]);

        expect(store.get(1n)!.recording).toBe("1753531200000.mltn");
    });

    test("does not hand a recording to a season that is over", async () => {
        // Between seasons the canvas keeps rolling; that file is not theirs.
        const { store } = await attach([
            makeGame({
                id: 1n,
                status: GameStatus.Ended,
                endedAt: new Date(NOW - MINUTE),
                recording: null,
            }),
        ]);

        expect(store.get(1n)!.recording).toBeNull();
    });

    test("starts a scheduled game once its time arrives", async () => {
        const { service, canvas, store } = await attach([
            makeGame({
                id: 1n,
                status: GameStatus.Ended,
                startsAt: new Date(NOW - MINUTE),
            }),
            makeGame({ id: 2n, width: 64, height: 32 }),
        ]);

        await tick(service);
        expect(store.get(2n)!.status).toBe(GameStatus.Scheduled);

        setSystemTime(new Date(NOW + 2 * MINUTE));
        await tick(service);

        const started = store.get(2n)!;

        expect(started.status).toBe(GameStatus.Running);
        expect(started.startedAt).toBeInstanceOf(Date);
        expect(started.recording).toBe("1753531200000.mltn");
        expect(service.current.id).toBe(2n);

        // Blank canvas at the new game's size, then a fresh recording.
        expect(canvas.calls).toEqual(["reset:64x32@0,0", "roll", "buildImage"]);
    });

    /**
     * Almost every season starts on the origin, which is what makes code that
     * assumes it work almost always - and is how a real bug hid on the client
     * until a season had been expanded. A season that starts somewhere else is
     * the cheap way to make that class of mistake fail on the first run.
     */
    test("starts a season on the corner it was scheduled with", async () => {
        const { service, canvas, store } = await attach([
            makeGame({
                id: 1n,
                status: GameStatus.Running,
                startsAt: new Date(NOW - 10 * MINUTE),
            }),
            makeGame({
                id: 2n,
                startsAt: new Date(NOW - MINUTE),
                width: 64,
                height: 32,
                minX: -50,
                minY: -50,
            }),
        ]);

        await tick(service);

        expect(canvas.calls).toContain("reset:64x32@-50,-50");
        expect([canvas.minX, canvas.minY]).toEqual([-50, -50]);
        expect(store.get(2n)!.minX).toBe(-50);

        service.destroy();
    });

    test("ends a running game whose end time has passed", async () => {
        const { service, canvas, store } = await attach([
            makeGame({
                id: 1n,
                status: GameStatus.Running,
                startsAt: new Date(NOW - 10 * MINUTE),
                startedAt: new Date(NOW - 10 * MINUTE),
                endsAt: new Date(NOW + MINUTE),
            }),
        ]);

        await tick(service);
        expect(store.get(1n)!.status).toBe(GameStatus.Running);

        setSystemTime(new Date(NOW + 2 * MINUTE));
        await tick(service);

        const ended = store.get(1n)!;

        expect(ended.status).toBe(GameStatus.Ended);
        expect(ended.endedAt).toBeInstanceOf(Date);
        expect(service.current.status).toBe(GameStatus.Ended);

        /* Pending pixels are flushed before the file is sealed, so the footer's
         * checksum covers them - and sealed rather than merely closed, because
         * this is the transition that knows the season is over. */
        expect(canvas.calls).toEqual(["flush", "finalize"]);
    });

    test("winds down the previous game before starting the next", async () => {
        const { service, canvas, store } = await attach([
            makeGame({
                id: 1n,
                status: GameStatus.Running,
                startsAt: new Date(NOW - 10 * MINUTE),
            }),
            makeGame({
                id: 2n,
                startsAt: new Date(NOW - MINUTE),
                width: 64,
                height: 64,
            }),
        ]);

        await tick(service);

        expect(store.get(1n)!.status).toBe(GameStatus.Ended);
        expect(store.get(2n)!.status).toBe(GameStatus.Running);
        expect(service.current.id).toBe(2n);

        // Old recording is flushed and sealed before the new one is opened.
        expect(canvas.calls).toEqual([
            "flush",
            "finalize",
            "reset:64x64@0,0",
            "roll",
            "buildImage",
        ]);
    });

    test("leaves a cancelled game alone", async () => {
        const { service, store } = await attach([
            makeGame({
                id: 1n,
                status: GameStatus.Cancelled,
                startsAt: new Date(NOW - MINUTE),
            }),
            makeGame({ id: 2n, status: GameStatus.Ended }),
        ]);

        setSystemTime(new Date(NOW + 5 * MINUTE));
        await tick(service);

        expect(store.get(1n)!.status).toBe(GameStatus.Cancelled);
        expect(service.current.status).toBe(GameStatus.Ended);
    });

    test("starts a due game exactly once when ticks overlap", async () => {
        const { service, canvas, store } = await attach([
            makeGame({
                id: 1n,
                status: GameStatus.Ended,
                startsAt: new Date(NOW - 10 * MINUTE),
            }),
            makeGame({ id: 2n, startsAt: new Date(NOW - MINUTE) }),
        ]);

        await Promise.all([tick(service), tick(service)]);

        expect(store.get(2n)!.status).toBe(GameStatus.Running);
        expect(canvas.calls.filter((call) => call === "roll")).toHaveLength(1);
    });

    test("refuses to start a game that is no longer scheduled", async () => {
        const { service, canvas, store } = await attach([
            makeGame({
                id: 1n,
                status: GameStatus.Ended,
                startsAt: new Date(NOW - 10 * MINUTE),
            }),
            makeGame({ id: 2n, startsAt: new Date(NOW - MINUTE) }),
        ]);

        const due = store.get(2n)!;

        await service.start(due);
        canvas.calls.length = 0;

        // Same pre-claim snapshot a racing caller would be holding.
        await service.start(due);

        expect(canvas.calls).toEqual([]);
    });

    test("rolls a failed start back to scheduled, and restores the canvas it blanked", async () => {
        const canvas = makeCanvas(64, 32);
        // Stands in for the previous season's own art, still on screen
        // between seasons - reset() would otherwise wipe it for good.
        canvas.colors[0] = 42;
        const previousColors = canvas.colors;
        const previousPixels = canvas.pixels;

        const { service, store } = await attach(
            [
                makeGame({
                    id: 1n,
                    status: GameStatus.Ended,
                    startsAt: new Date(NOW - 10 * MINUTE),
                    width: 64,
                    height: 32,
                }),
                makeGame({ id: 2n, startsAt: new Date(NOW - MINUTE) }),
            ],
            canvas,
        );

        (canvas.recording as unknown as { roll: () => Promise<string> }).roll =
            async () => {
                throw new Error("no space left on device");
            };

        // tick() swallows the failure, so the state it leaves behind is the
        // whole assertion: the game has to stay startable, and the canvas
        // reset() blanked has to come back exactly as it was.
        await tick(service);

        const game = store.get(2n)!;

        expect(game.status).toBe(GameStatus.Scheduled);
        expect(game.startedAt).toBeNull();
        expect(service.current.id).toBe(1n);

        expect(canvas.width).toBe(64);
        expect(canvas.height).toBe(32);
        expect(canvas.colors).toBe(previousColors);
        expect(canvas.colors[0]).toBe(42);
        expect(canvas.pixels).toBe(previousPixels);
        expect(canvas.calls).toContain("restoreSnapshot");
    });

    /* A pre-scheduled first season is `current` before it starts, so the
     * unwind hands `current` back to that same game - and the rollback write
     * used to read "it is current" as "it already started" and skip itself,
     * leaving the row Running under a Scheduled `current` that nothing ever
     * retried. */
    test("rolls a failed start back when the game was already current", async () => {
        const { service, store, canvas } = await attach([
            makeGame({ id: 1n, startsAt: new Date(NOW - MINUTE) }),
        ]);

        expect(service.current.id).toBe(1n);

        (canvas.recording as unknown as { roll: () => Promise<string> }).roll =
            async () => {
                throw new Error("no space left on device");
            };

        await tick(service);

        expect(store.get(1n)!.status).toBe(GameStatus.Scheduled);
        expect(store.get(1n)!.startedAt).toBeNull();
        expect(service.current.status).toBe(GameStatus.Scheduled);
    });

    /* Regression: the unwind awaited `recording.close()` before the status
     * write, so a close that rejected skipped it and left the row Running -
     * every later start then hit `games_one_running_uidx`. */
    test("puts a failed start back even when closing its recording fails", async () => {
        const { service, store, canvas } = await attach([
            makeGame({
                id: 1n,
                status: GameStatus.Ended,
                startsAt: new Date(NOW - 10 * MINUTE),
            }),
            makeGame({ id: 2n, startsAt: new Date(NOW - MINUTE) }),
        ]);

        const recording = canvas.recording as unknown as {
            roll: () => Promise<string>;
            close: () => Promise<void>;
        };
        recording.roll = async () => {
            throw new Error("no space left on device");
        };
        recording.close = async () => {
            throw new Error("input/output error");
        };

        await tick(service);

        expect(store.get(2n)!.status).toBe(GameStatus.Scheduled);
        expect(service.current.id).toBe(1n);
    });

    /* The unwind runs while the database may be what failed, so its own
     * write failing too is the likely case - it used to be logged and
     * forgotten, leaving the row Running with nothing to ever retry it. */
    test("retries a rollback the database refused on the next tick", async () => {
        const { service, store, canvas, app } = await attach([
            makeGame({
                id: 1n,
                status: GameStatus.Ended,
                startsAt: new Date(NOW - 10 * MINUTE),
            }),
            makeGame({ id: 2n, startsAt: new Date(NOW - MINUTE) }),
        ]);

        const games = app.repository.games as unknown as {
            updateOne: (...args: unknown[]) => Promise<MongoGame | null>;
        };
        const updateOne = games.updateOne;
        let down = false;
        games.updateOne = async (...args) => {
            if (down) throw new Error("connection terminated");
            return updateOne(...args);
        };

        (canvas.recording as unknown as { roll: () => Promise<string> }).roll =
            async () => {
                down = true;
                throw new Error("no space left on device");
            };

        await tick(service);
        expect(store.get(2n)!.status).toBe(GameStatus.Running);

        down = false;
        (canvas.recording as unknown as { roll: () => Promise<string> }).roll =
            async () => "1753531200000.mltn";
        await tick(service);

        /* Put back first, then started again by the same tick, now that
         * nothing stands in its way. */
        expect(store.get(2n)!.status).toBe(GameStatus.Running);
        expect(service.current.id).toBe(2n);
    });

    /* Regression: the rollback reset the live totals onto the previous season
     * instead of restoring them, so its heat map - still served between
     * seasons - went empty until the next start. */
    test("a failed start hands the ended season its live stats back", async () => {
        const canvas = makeCanvas(64, 32);
        const { service, app } = await attach(
            [
                makeGame({
                    id: 1n,
                    status: GameStatus.Ended,
                    startsAt: new Date(NOW - 10 * MINUTE),
                }),
                makeGame({ id: 2n, startsAt: new Date(NOW - MINUTE) }),
            ],
            canvas,
        );

        const snapshot = { held: "previous season" };
        const calls: unknown[] = [];
        (app as unknown as { stats: unknown }).stats = {
            live: {
                capture: () => (calls.push("capture"), snapshot),
                restore: (taken: unknown) => calls.push(["restore", taken]),
            },
            onSeasonStart: (game: MongoGame) => calls.push(["start", game.id]),
        };

        (canvas.recording as unknown as { roll: () => Promise<string> }).roll =
            async () => {
                throw new Error("no space left on device");
            };

        await tick(service);

        expect(calls).toEqual([
            "capture",
            ["start", 2n],
            ["restore", snapshot],
        ]);
    });

    test("reconciles a canvas recovered at a larger size than stored", async () => {
        const { app, store } = makeApp([
            makeGame({ id: 1n, status: GameStatus.Running }),
        ]);

        const service = await GameService.create(app);
        // The recording replayed an expansion the database never recorded.
        await service.attach(makeCanvas(256, 128));

        expect(store.get(1n)!.width).toBe(256);
        expect(store.get(1n)!.height).toBe(128);
        expect(service.current.height).toBe(128);

        service.destroy();
    });

    /**
     * The document follows the canvas in both directions now. It used to be
     * reconciled "only upwards" - a canvas is grow-only, so the larger of the
     * two had to be the one that saw the expansion - but a `relocates` mode
     * cuts the canvas down as part of how its season is played, and that rule
     * would have inflated it back to its historical maximum on every restart.
     *
     * The cost is that a truncated recording now writes its smaller size back
     * instead of being repaired. Bounded to one `syncTime`, logged, and not
     * guessable apart from a deliberate cut - see `attach`.
     */
    test("follows a canvas that came back smaller instead of regrowing it", async () => {
        const { app, store } = makeApp([
            makeGame({ id: 1n, status: GameStatus.Running }),
        ]);

        const service = track(await GameService.create(app));
        const canvas = makeCanvas(50, 50);
        await service.attach(canvas);

        expect(store.get(1n)!.width).toBe(50);
        expect(store.get(1n)!.height).toBe(50);
        expect(canvas.width).toBe(50);
        // Nothing is rewritten on the canvas: the recording is the authority.
        expect(canvas.calls).toEqual([]);
    });
});

describe("GameService admin operations", () => {
    test("refuses to cancel a game the scheduler already started", async () => {
        const { app, store } = makeApp([
            makeGame({ id: 1n, status: GameStatus.Ended }),
            makeGame({ id: 2n, startsAt: new Date(NOW - MINUTE) }),
        ]);

        const service = track(await GameService.create(app));
        await service.attach(makeCanvas());

        // The snapshot a route would be holding from its own read.
        const stale = { ...store.get(2n)! };

        await tick(service);
        expect(store.get(2n)!.status).toBe(GameStatus.Running);

        expect(await service.cancel(stale)).toBeNull();
        expect(store.get(2n)!.status).toBe(GameStatus.Running);
    });

    test("refuses a start-time edit once the game is no longer scheduled", async () => {
        const { app, store } = makeApp([
            makeGame({ id: 1n, status: GameStatus.Running }),
        ]);

        const service = track(await GameService.create(app));
        await service.attach(makeCanvas());

        const running = store.get(1n)!;
        const moved = { startsAt: new Date(NOW + MINUTE) };

        expect(
            await service.edit(running, moved, GameStatus.Scheduled),
        ).toBeNull();

        // Unconditional edits still land.
        const renamed = await service.edit(running, { name: "Season 2" });
        expect(renamed!.name).toBe("Season 2");
    });

    /* The recording header is rolled from the row `start()` claimed, so an
     * end time landing after the claim would never reach it. */
    test("refuses any edit of a game that is being started", async () => {
        const { app, store } = makeApp([makeGame({ id: 1n })]);

        const service = track(await GameService.create(app));
        await service.attach(makeCanvas());

        const scheduled = { ...store.get(1n)! };
        (service as unknown as { starting: bigint | null }).starting = 1n;

        const endsAt = new Date(NOW + 60 * MINUTE);
        expect(await service.edit(scheduled, { endsAt })).toBeNull();
        expect(store.get(1n)!.endsAt).not.toEqual(endsAt);
    });
});

describe("GameService event id save", () => {
    /* Reached through the private method: the Discord client is real, and
     * what matters here is only what a failed write leads to. */
    const save = async (committed: boolean) => {
        const { app, store } = makeApp([makeGame({ id: 1n })]);
        const service = track(await GameService.create(app));

        const cancelled: string[] = [];
        (service as any).events = {
            cancel: async (game: MongoGame) => {
                cancelled.push(game.discordEventId!);
                return true;
            },
        };

        const withEvent = { ...store.get(1n)!, discordEventId: "evt" };
        const result = await (service as any).saveEventId(
            withEvent,
            async () => {
                if (committed) store.set(1n, withEvent);
                throw new Error("connection lost");
            },
        );

        return { result, cancelled };
    };

    /* The connection dropped after COMMIT: cancelling would leave the row
     * pointing at a dead event that nothing lists for a retry again. */
    test("keeps the event when the write committed before the error", async () => {
        const { result, cancelled } = await save(true);

        expect(result?.discordEventId).toBe("evt");
        expect(cancelled).toEqual([]);
    });

    test("cancels the event when the write never landed", async () => {
        const { result, cancelled } = await save(false);

        expect(result).toBeUndefined();
        expect(cancelled).toEqual(["evt"]);
    });
});

describe("GameService.expand", () => {
    test("flushes, remaps, then records the resize", async () => {
        const { app, store } = makeApp([
            makeGame({ id: 1n, status: GameStatus.Running }),
        ]);

        const service = await GameService.create(app);
        const canvas = makeCanvas();
        await service.attach(canvas);
        canvas.calls.length = 0;

        const updated = await service.expand(200, 150, "center");

        expect(canvas.calls).toEqual([
            "flush",
            "resize:200x150:center",
            "writeResize",
            "buildImage",
        ]);

        expect(updated.width).toBe(200);
        expect(updated.height).toBe(150);
        expect(store.get(1n)!.width).toBe(200);
        expect(service.current.height).toBe(150);

        service.destroy();
    });

    /* Regression: a failed Resize write threw straight out of the locked
     * block, after the canvas was already resized - the heat map, the modes
     * and the game document were all left on the old window. */
    test("a failed resize write still brings everything onto the new window", async () => {
        const { app, store } = makeApp([
            makeGame({ id: 1n, status: GameStatus.Running }),
        ]);
        const resized: unknown[] = [];
        let modesExpanded = 0;
        const withMirrors = app as unknown as {
            stats?: unknown;
            modes?: unknown;
        };
        withMirrors.stats = {
            onCanvasResize: (canvas: unknown) => resized.push(canvas),
        };
        withMirrors.modes = {
            ...(withMirrors.modes as object),
            expand: () => void modesExpanded++,
            relocating: () => false,
        };

        const service = await GameService.create(app);
        const canvas = makeCanvas();
        await service.attach(canvas);
        (
            canvas.recording as unknown as { writeResize(): Promise<void> }
        ).writeResize = async () => {
            throw new Error("ENOSPC");
        };

        await expect(service.expand(200, 150, "center")).rejects.toThrow(
            "ENOSPC",
        );

        expect(resized).toHaveLength(1);
        expect(modesExpanded).toBe(1);
        expect(store.get(1n)!.width).toBe(200);
        expect(service.current.height).toBe(150);
    });

    /* Regression: the row write runs inside the lock, after the canvas and
     * the recording have moved, and a throw from it skipped the image, the
     * broadcast and `current` - clients stayed on the old window until the
     * next state broadcast, and the row until a restart. */
    test("a failed row write still moves current, and the tick saves it later", async () => {
        const { app, store } = makeApp([
            makeGame({ id: 1n, status: GameStatus.Running }),
        ]);

        const games = app.repository.games as unknown as {
            updateOne(...args: unknown[]): Promise<unknown>;
        };
        const updateOne = games.updateOne.bind(games);
        let down = false;
        games.updateOne = async (...args) => {
            if (down) throw new Error("Connection terminated");
            return updateOne(...args);
        };

        const service = track(await GameService.create(app));
        const canvas = makeCanvas();
        await service.attach(canvas);
        canvas.calls.length = 0;
        down = true;

        await expect(service.expand(200, 150, "center")).rejects.toThrow(
            "Connection terminated",
        );

        expect(canvas.calls).toContain("buildImage");
        expect(service.current.width).toBe(200);
        expect(service.state().canvas.minX).toBe(-50);
        expect(store.get(1n)!.width).toBe(100);

        // Still down: the tick leaves it owed rather than giving up.
        await tick(service);
        expect(store.get(1n)!.width).toBe(100);

        down = false;
        await tick(service);

        expect(store.get(1n)!.width).toBe(200);
        expect(store.get(1n)!.minX).toBe(-50);
    });

    test("mirrors the canvas' corner onto the document", async () => {
        const { app, store } = makeApp([
            makeGame({ id: 1n, status: GameStatus.Running }),
        ]);

        const service = await GameService.create(app);
        const canvas = makeCanvas();
        await service.attach(canvas);

        /* 100x100 -> 200x150 anchored centre: the artwork stays put and the
         * canvas reaches (50, 25) further up and to the left than it did. */
        await service.expand(200, 150, "center");

        expect(store.get(1n)!.minX).toBe(-50);
        expect(store.get(1n)!.minY).toBe(-25);
        // GET /game and the state broadcast read the document, not the canvas.
        expect(service.state().canvas.minX).toBe(-50);

        // Cumulative: a second expansion stacks on the first.
        await service.expand(300, 250, "center");

        expect(store.get(1n)!.minX).toBe(-100);
        expect(store.get(1n)!.minY).toBe(-75);

        service.destroy();
    });
});

describe("GameService.attach corner reconcile", () => {
    test("takes the corner from the canvas the recording rebuilt", async () => {
        /* The database missed an expansion the recording has - an unclean
         * shutdown between the keyframe and the write. */
        const { app, store } = makeApp([
            makeGame({ id: 1n, status: GameStatus.Running, width: 200 }),
        ]);

        const service = await GameService.create(app);
        const canvas = makeCanvas(200, 100);
        canvas.minX = -50;

        await service.attach(canvas);

        expect(store.get(1n)!.minX).toBe(-50);
        expect(service.current.minX).toBe(-50);

        service.destroy();
    });

    test("follows the canvas down, size and corner together", async () => {
        /* The document claims an expansion the recording does not have. Both
         * numbers describe the buffer that actually exists, so both follow it:
         * a stale corner describes a canvas nobody has, and every client laying
         * the served image against it would be out by the difference. */
        const { app, store } = makeApp([
            makeGame({
                id: 1n,
                status: GameStatus.Running,
                width: 200,
                height: 200,
                minX: -50,
                minY: -50,
            }),
        ]);

        const service = await GameService.create(app);
        const canvas = makeCanvas(100, 100);

        await service.attach(canvas);

        // The canvas is left alone; the document is corrected to match it.
        expect(canvas.calls).toEqual([]);
        expect(store.get(1n)!.width).toBe(100);
        expect(store.get(1n)!.minX).toBe(0);

        service.destroy();
    });
});

describe("GameService mode revert", () => {
    const running = () =>
        makeGame({
            id: 1n,
            status: GameStatus.Running,
            startsAt: new Date(NOW - MINUTE),
            startedAt: new Date(NOW - MINUTE),
            recording: "1.mltn",
            modes: [
                {
                    id: "infection" as never,
                    config: {},
                    disabledAt: null,
                    enabledAt: new Date(NOW - MINUTE),
                    trialUntil: null,
                },
            ],
        });

    /**
     * Undoing has to come first, while the pixels are still the mode's own and
     * therefore still findable: `release` rewrites their author to nobody, and
     * after that there is nothing to look for.
     */
    test("undoes before it releases", async () => {
        const { app, store } = makeApp([running()]);
        const service = track(await GameService.create(app));
        await service.attach(makeCanvas());

        const order: string[] = [];
        (app as unknown as { modes: unknown }).modes = {
            stop: async (id: string, behaviour: string) => {
                order.push(`stop:${behaviour}`);
                return 0;
            },
            pause: () => order.push("pause"),
            unpause: () => order.push("unpause"),
            notify: () => {},
        };
        (service as unknown as { revertMode(): Promise<number> }).revertMode =
            async () => {
                order.push("revert");
                return 7;
            };

        const result = await service.disableMode(
            "infection" as never,
            "revert",
        );

        expect(result).not.toBeNull();
        /* Released after the undo, so nothing is left owned by a dead mode -
         * and held off its tick throughout, so it paints nothing the undo
         * would mistake for a player's placement. */
        expect(order).toEqual(["pause", "revert", "stop:release", "unpause"]);
        expect(
            asDate(store.get(1n)!.modes[0]!.disabledAt).getTime(),
        ).not.toBeNaN();
    });

    /**
     * Pressing "revert" and quietly getting "release" is not a smaller version
     * of what was asked - it is a different, irreversible thing, and it also
     * forecloses ever reverting, because `release` is what makes the mode's
     * pixels impossible to find again.
     */
    test("changes nothing at all when the undo cannot be done", async () => {
        const { app, store } = makeApp([running()]);
        const service = track(await GameService.create(app));
        await service.attach(makeCanvas());

        let stopped = false;
        (app as unknown as { modes: unknown }).modes = {
            stop: async () => {
                stopped = true;
                return 0;
            },
            pause: () => {},
            unpause: () => {},
            notify: () => {},
        };
        (service as unknown as { revertMode(): Promise<number> }).revertMode =
            async () => {
                throw new Error("expanded inside the window");
            };

        await expect(
            service.disableMode("infection" as never, "revert"),
        ).rejects.toThrow(/expanded/);

        expect(stopped).toBe(false);
        expect(store.get(1n)!.modes[0]!.disabledAt).toBeNull();
    });

    /* Freezing is a pause, not an undo - it must never reach the recording. */
    test("freeze does not revert", async () => {
        const { app } = makeApp([running()]);
        const service = track(await GameService.create(app));
        await service.attach(makeCanvas());

        let reverted = false;
        (service as unknown as { revertMode(): Promise<number> }).revertMode =
            async () => {
                reverted = true;
                return 0;
            };

        await service.disableMode("infection" as never, "freeze");

        expect(reverted).toBe(false);
    });

    /**
     * Between seasons `current` stays pointed at the last Ended game so its
     * art keeps being served - which used to mean disableMode had nothing
     * stopping it from reverting pixels on a season nobody can place on
     * anymore, the one thing rollback itself refuses outright.
     */
    test("refuses to touch a mode once the season is no longer running", async () => {
        const { app } = makeApp([running()]);
        const service = track(await GameService.create(app));
        await service.attach(makeCanvas());

        let stopped = false;
        (app as unknown as { modes: unknown }).modes = {
            stop: async () => {
                stopped = true;
                return 0;
            },
            pause: () => {},
            unpause: () => {},
            notify: () => {},
        };
        let reverted = false;
        (service as unknown as { revertMode(): Promise<number> }).revertMode =
            async () => {
                reverted = true;
                return 0;
            };

        // The season ended (or was cancelled/restarted) between the click
        // this simulates and the moderator's request landing.
        service.current = { ...service.current, status: GameStatus.Ended };

        const result = await service.disableMode(
            "infection" as never,
            "revert",
        );

        expect(result).toBeNull();
        expect(reverted).toBe(false);
        expect(stopped).toBe(false);
    });

    /* A later-issued write to the row that answers first makes the mode
     * switch's own publish a refused one, and `current` only catches up on
     * the re-read. `resume()` rebinds from `current` straight away, so it
     * used to bind a season without the mode it was asked to start. */
    test("resumes a mode against a current that has it, even when its publish was refused", async () => {
        const { app, store } = makeApp([running()]);
        const service = track(await GameService.create(app));
        await service.attach(makeCanvas());

        let seen: string[] = [];
        (app as unknown as { modes: unknown }).modes = {
            stop: async () => 0,
            resume: () => {
                seen = service.current.modes.map((mode) => mode.id);
            },
            reload: () => {},
            pause: () => {},
            unpause: () => {},
            notify: () => {},
        };

        const games = app.repository.games as unknown as {
            updateOne: (...args: unknown[]) => Promise<unknown>;
        };
        const updateOne = games.updateOne;
        let release = () => {};
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        games.updateOne = async (...args) => {
            const update = args[1] as { modes?: unknown };
            if (update.modes !== undefined) await gate;
            return updateOne(...args);
        };

        const enabling = service.enableMode(
            "inflation" as never,
            {},
            (requested) =>
                requested.map((mode) => ({
                    id: mode.id as never,
                    config: mode.config ?? {},
                    disabledAt: null,
                    enabledAt: new Date(),
                    trialUntil: null,
                })),
        );

        // Let the mode write get issued and park on the gate.
        for (let i = 0; i < 10; i++) await Promise.resolve();

        await service.edit(service.current, { name: "Renamed" });

        release();
        await enabling;

        expect(store.get(1n)!.modes.map((mode) => mode.id)).toContain(
            "inflation",
        );
        expect(seen).toContain("inflation");
    });

    /**
     * disableMode awaits revertMode - which can run for seconds - between
     * reading `current.modes` and writing the whole array back. Without
     * serializing it against enableMode, a mode switched on while the revert
     * is in flight gets read into neither version and its write is simply
     * overwritten once the revert's own stale copy lands.
     */
    test("does not lose a mode enabled while its own revert is still running", async () => {
        const { app, store } = makeApp([running()]);
        const service = track(await GameService.create(app));
        await service.attach(makeCanvas());

        (app as unknown as { modes: unknown }).modes = {
            stop: async () => 0,
            resume: () => {},
            pause: () => {},
            unpause: () => {},
            notify: () => {},
        };

        let releaseRevert = () => {};
        const revertGate = new Promise<void>((resolve) => {
            releaseRevert = resolve;
        });

        (service as unknown as { revertMode(): Promise<number> }).revertMode =
            async () => {
                await revertGate;
                return 3;
            };

        const disabling = service.disableMode("infection" as never, "revert");

        const enabling = service.enableMode(
            "inflation" as never,
            {},
            (requested) =>
                requested.map((mode) => ({
                    id: mode.id as never,
                    config: mode.config ?? {},
                    disabledAt: null,
                    enabledAt: new Date(),
                    trialUntil: null,
                })),
        );

        // If enableMode were not serialized behind disableMode, it would
        // already have read-modified-written by now, before the revert gate
        // even opens.
        await Promise.resolve();
        await Promise.resolve();
        releaseRevert();

        await Promise.all([disabling, enabling]);

        const modes = store.get(1n)!.modes;
        const infection = modes.find((mode) => mode.id === "infection");
        const inflation = modes.find((mode) => mode.id === "inflation");

        expect(asDate(infection!.disabledAt!).getTime()).not.toBeNaN();
        expect(inflation).toBeDefined();
    });
});

describe("GameService canvas resize", () => {
    const attach = async (seed: MongoGame[], canvas = makeCanvas(300, 120)) => {
        const { app, store } = makeApp(seed);
        const service = track(await GameService.create(app));

        await service.attach(canvas);
        canvas.calls.length = 0;

        return { service, store, canvas, app };
    };

    const running = () =>
        makeGame({
            id: 1n,
            status: GameStatus.Running,
            width: 300,
            height: 120,
            startsAt: new Date(NOW - MINUTE),
            startedAt: new Date(NOW - MINUTE),
        });

    /**
     * One axis grows while the other is cut - which is exactly what a season
     * that was rectangular before a mode took charge of its size does on the
     * mode's first move. Neither canvas method handles that on its own, and
     * neither should, so it is carried out as the two operations it is.
     */
    test("grows one axis and cuts the other in one go", async () => {
        const { service, store, canvas } = await attach([running()]);

        await service.resizeCanvas(296, 296, "center");

        expect(canvas.calls).toEqual([
            "flush",
            // Grown to cover both axes first...
            "resize:300x296:center",
            // ...then cut down to the target, and keyframed once.
            "contract:296x296:center",
            "writeResize",
            "buildImage",
        ]);
        expect(store.get(1n)!.width).toBe(296);
        expect(store.get(1n)!.height).toBe(296);
    });

    test("a pure grow never reaches the cut", async () => {
        const { service, canvas } = await attach([running()]);

        await service.resizeCanvas(400, 400, "center");

        expect(canvas.calls).toEqual([
            "flush",
            "resize:400x400:center",
            "writeResize",
            "buildImage",
        ]);
    });

    /**
     * The bug this guards: `reframe()` drops a cut pixel from the canvas'
     * own `pixels`/`changes`, but `app.publisher` is a separate object with
     * its own queue that nothing else told about the cut - so a pixel still
     * queued for this tick's broadcast could outlive the window it was named
     * against. `prune()` has to run inside the same `exclusive()` hold the
     * cut itself ran in, which is exactly where `resizeCanvas` calls it.
     */
    test("prunes the publisher's queue when a cut actually destroys pixels", async () => {
        const { service, canvas, app } = await attach([running()]);
        const pruneCalls: number[] = [];
        (app as unknown as { publisher: { prune(): void } }).publisher = {
            prune: () => pruneCalls.push(1),
        };

        // The mock always reports 0 destroyed - override it to report what
        // a real contract() does whenever the shrink actually cuts painted
        // pixels, which is the only case prune() needs to run for.
        const originalContract = canvas.contract.bind(canvas);
        canvas.contract = (w: number, h: number, anchor: CanvasAnchor) => ({
            ...originalContract(w, h, anchor),
            destroyed: 3,
        });

        await service.resizeCanvas(296, 296, "center");

        expect(pruneCalls).toEqual([1]);
    });

    test("does not prune on a pure grow, which never cuts anything", async () => {
        const { service, app } = await attach([running()]);
        const pruneCalls: number[] = [];
        (app as unknown as { publisher: { prune(): void } }).publisher = {
            prune: () => pruneCalls.push(1),
        };

        await service.resizeCanvas(400, 400, "center");

        expect(pruneCalls).toEqual([]);
    });
});

describe("GameService mode trials", () => {
    const attach = async (seed: MongoGame[]) => {
        const { app, store } = makeApp(seed);
        const service = track(await GameService.create(app));

        await service.attach(makeCanvas());

        return { service, store };
    };

    const withTrial = (trialUntil: Date | null) =>
        makeGame({
            id: 1n,
            status: GameStatus.Running,
            startsAt: new Date(NOW - MINUTE),
            startedAt: new Date(NOW - MINUTE),
            modes: [
                {
                    id: "infection" as never,
                    config: {},
                    disabledAt: null,
                    enabledAt: new Date(NOW - MINUTE),
                    trialUntil,
                },
            ],
        });

    /* The whole point of a trial: a combination gets tried on real players
     * without scheduling a season to do it, and it cannot be forgotten about,
     * which is the failure mode of switching one on by hand. */
    test("switches a mode off once its window runs out", async () => {
        const { service, store } = await attach([
            withTrial(new Date(NOW + 30 * MINUTE)),
        ]);

        await tick(service);
        expect(store.get(1n)!.modes[0]!.disabledAt).toBeNull();

        setSystemTime(new Date(NOW + 31 * MINUTE));
        await tick(service);

        expect(
            asDate(store.get(1n)!.modes[0]!.disabledAt).getTime(),
        ).not.toBeNaN();
        // The entry stays: a season has to remember what it was played under.
        expect(store.get(1n)!.modes).toHaveLength(1);
    });

    test("switching a mode on for a window stamps its deadline", async () => {
        const { service, store } = await attach([withTrial(null)]);

        await service.enableMode(
            "infection" as never,
            undefined,
            (requested) =>
                requested.map((mode) => ({
                    id: mode.id as never,
                    config: mode.config ?? {},
                    disabledAt: null,
                    enabledAt: null,
                    trialUntil: null,
                })),
            30 * MINUTE,
        );

        expect(asDate(store.get(1n)!.modes[0]!.trialUntil)).toEqual(
            new Date(NOW + 30 * MINUTE),
        );
    });

    /* Switching a mode on plainly is the way to say "and leave it on", so it
     * has to clear a window the mode was already under rather than leave one
     * standing that nobody can see. */
    test("switching it on without a window clears the old one", async () => {
        const { service, store } = await attach([
            withTrial(new Date(NOW + 30 * MINUTE)),
        ]);

        await service.enableMode("infection" as never, undefined, (requested) =>
            requested.map((mode) => ({
                id: mode.id as never,
                config: mode.config ?? {},
                disabledAt: null,
                enabledAt: null,
                trialUntil: null,
            })),
        );

        expect(store.get(1n)!.modes[0]!.trialUntil).toBeNull();
    });

    /* Nested dates are the ones nothing checks - no schema describes them and
     * `resolveModeConfigs` never sees them - so a document written by an older
     * build, or fixed by hand, keeps whatever shape it was given. Epoch ms
     * compares correctly and then throws when something formats it, which took
     * the whole tick down and with it every season start and end. */
    test("expires a window stored as epoch milliseconds", async () => {
        const game = withTrial(null);
        (game.modes[0] as unknown as { trialUntil: number }).trialUntil =
            NOW + MINUTE;

        const { service, store } = await attach([game]);

        setSystemTime(new Date(NOW + 2 * MINUTE));
        await tick(service);

        expect(
            asDate(store.get(1n)!.modes[0]!.disabledAt).getTime(),
        ).not.toBeNaN();
    });

    test("leaves a mode without a window alone", async () => {
        const { service, store } = await attach([withTrial(null)]);

        setSystemTime(new Date(NOW + 24 * 60 * MINUTE));
        await tick(service);

        expect(store.get(1n)!.modes[0]!.disabledAt).toBeNull();
    });

    /* Between seasons `current` is the last one to end, whose trial was
     * still on when it did. `disableMode` refuses a season that is not
     * Running, so every tick of the gap used to log an expiry and do
     * nothing. */
    test("leaves a finished season's trial alone", async () => {
        const game = {
            ...withTrial(new Date(NOW + MINUTE)),
            status: GameStatus.Ended,
            endedAt: new Date(NOW),
        };
        const { app, store } = makeApp([game]);
        const warned: string[] = [];
        (app.log as unknown as { warn: (o: unknown, m: string) => void }).warn =
            (_, message) => warned.push(message);

        const service = track(await GameService.create(app));
        await service.attach(makeCanvas());

        setSystemTime(new Date(NOW + 2 * MINUTE));
        await tick(service);

        expect(warned).not.toContain("game.mode_trial_expired");
        expect(store.get(1n)!.modes[0]!.disabledAt).toBeNull();
    });

    /* An expiry that fired twice would stop a mode somebody had deliberately
     * switched back on in between. */
    test("expires a window once", async () => {
        const { service, store } = await attach([
            withTrial(new Date(NOW + MINUTE)),
        ]);

        setSystemTime(new Date(NOW + 2 * MINUTE));
        await tick(service);

        const stoppedAt = store.get(1n)!.modes[0]!.disabledAt;

        await tick(service);
        expect(store.get(1n)!.modes[0]!.disabledAt).toBe(stoppedAt!);
    });
});
