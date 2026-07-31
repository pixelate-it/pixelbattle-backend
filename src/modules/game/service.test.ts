import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { setSystemTime } from "bun:test";
import type { FastifyInstance } from "fastify";
import type { CanvasService } from "@modules/canvas";
import { config } from "@core/config";
import { GameStatus, type MongoGame } from "./entity";
import { GameService } from "./service";

/* Bun's fake clock does not engage for a zero base timestamp, so anchor
 * everything to a real-looking instant. */
const NOW = new Date("2026-07-26T12:00:00.000Z").getTime();
const MINUTE = 60_000;

const makeGame = (over: Partial<MongoGame> = {}): MongoGame => ({
    _id: 1n,
    name: "Season 1",
    status: GameStatus.Scheduled,
    cooldown: 500,
    width: 100,
    height: 100,
    startsAt: new Date(NOW + MINUTE),
    endsAt: null,
    startedAt: null,
    endedAt: null,
    tagsEnabled: true,
    statsComputedAt: null,
    statsStartedAt: null,
    statsError: null,
    recording: null,
    discordEventId: null,
    ...over,
});

/** In-memory stand-in for GameRepository, mirroring the queries it exposes. */
function makeApp(seed: MongoGame[]) {
    const store = new Map(seed.map((game) => [game._id, game]));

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
        findUnmigrated: async () =>
            [...store.values()].filter(
                (game) => (game as Partial<MongoGame>).status === undefined,
            ),
        /* Catch-up pass for per-season settings added after a document was
         * written. Mirrors the real updateMany: only documents missing the
         * field are touched, so an explicit `false` is never overwritten. */
        backfillSettings: async () => {
            let modified = 0;

            for (const [_id, game] of store) {
                if (game.tagsEnabled !== undefined) continue;

                store.set(_id, { ...game, tagsEnabled: true });
                modified++;
            }

            return modified;
        },
        findById: async (_id: bigint) => store.get(_id) ?? null,
        insertOne: async (game: MongoGame) => {
            store.set(game._id, game);
            return game;
        },
        updateOne: async (
            { _id, ...rest }: { _id: bigint; status?: GameStatus },
            update: { $set?: Partial<MongoGame>; $unset?: object },
        ) => {
            const current = store.get(_id);
            if (!current) return null;

            /* Conditional updates are how the service claims a game
             * atomically, so the filter has to actually filter. */
            if (rest.status !== undefined && current.status !== rest.status)
                return null;

            const next = { ...current, ...update.$set };
            for (const key of Object.keys(update.$unset ?? {})) {
                delete (next as Record<string, unknown>)[key];
            }

            store.set(_id, next);
            return next;
        },
    };

    const app = {
        log: { info() {}, warn() {}, error() {} },
        repository: { games },
    } as unknown as FastifyInstance;

    return { app, store };
}

/** Records the order of the canvas/recording calls a transition makes. */
function makeCanvas(width = 100, height = 100) {
    const calls: string[] = [];

    const canvas = {
        width,
        height,
        calls,
        exclusive: <T>(task: () => Promise<T>) => task(),
        flush: async () => {
            calls.push("flush");
        },
        buildImage: async () => {
            calls.push("buildImage");
        },
        reset(w: number, h: number) {
            calls.push(`reset:${w}x${h}`);
            canvas.width = w;
            canvas.height = h;
        },
        resize(w: number, h: number, anchor: string) {
            calls.push(`resize:${w}x${h}:${anchor}`);
            canvas.width = w;
            canvas.height = h;
            return { x: 0, y: 0 };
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
            makeGame({ _id: 1n, status: GameStatus.Ended }),
            makeGame({ _id: 2n, status: GameStatus.Running }),
        ]);

        const service = await GameService.create(app);

        expect(service.current._id).toBe(2n);
    });

    test("falls back to the last finished game between seasons", async () => {
        const { app } = makeApp([
            makeGame({
                _id: 1n,
                status: GameStatus.Ended,
                startsAt: new Date(NOW - 10 * MINUTE),
            }),
            makeGame({
                _id: 2n,
                status: GameStatus.Ended,
                startsAt: new Date(NOW - MINUTE),
            }),
        ]);

        const service = await GameService.create(app);

        expect(service.current._id).toBe(2n);
    });

    test("prefers the season that finished last, not the one scheduled last", async () => {
        const { app } = makeApp([
            // Started later, but was a short season that finished first.
            makeGame({
                _id: 1n,
                status: GameStatus.Ended,
                startsAt: new Date(NOW - MINUTE),
                endedAt: new Date(NOW - 30 * MINUTE),
            }),
            makeGame({
                _id: 2n,
                status: GameStatus.Ended,
                startsAt: new Date(NOW - 10 * MINUTE),
                endedAt: new Date(NOW - MINUTE),
            }),
        ]);

        const service = await GameService.create(app);

        expect(service.current._id).toBe(2n);
    });

    test("adopts an announced game rather than inventing a season", async () => {
        const { app, store } = makeApp([
            makeGame({ _id: 1n, startsAt: new Date(NOW + 10 * MINUTE) }),
        ]);

        const service = await GameService.create(app);

        expect(service.current._id).toBe(1n);
        expect(service.current.status).toBe(GameStatus.Scheduled);
        // No bootstrap game invented alongside it.
        expect(store.size).toBe(1);
    });

    test("migrates a pre-scheduling document", async () => {
        const legacy = {
            _id: 99n,
            name: "Old",
            cooldown: 500,
            width: 100,
            height: 100,
            ended: false,
        };

        const { app, store } = makeApp([legacy as unknown as MongoGame]);
        const service = await GameService.create(app);

        const migrated = store.get(99n)!;

        expect(migrated.status).toBe(GameStatus.Running);
        expect(migrated.startedAt).toBeInstanceOf(Date);
        expect("ended" in migrated).toBe(false);
        expect(service.current._id).toBe(99n);
    });

    test("keeps only the newest legacy game running", async () => {
        const legacy = (_id: bigint, startsAt: Date) =>
            ({
                _id,
                name: `Old ${_id}`,
                cooldown: 500,
                width: 100,
                height: 100,
                startsAt,
                ended: false,
            }) as unknown as MongoGame;

        const { app, store } = makeApp([
            legacy(1n, new Date(NOW - 10 * MINUTE)),
            legacy(2n, new Date(NOW - MINUTE)),
        ]);

        const service = await GameService.create(app);

        // "At most one Running" is an invariant the old schema never had.
        expect(store.get(2n)!.status).toBe(GameStatus.Running);
        expect(store.get(1n)!.status).toBe(GameStatus.Ended);
        expect(service.current._id).toBe(2n);

        // Fabricating an end time would out-rank genuinely recent seasons.
        expect(store.get(1n)!.endedAt).toBeNull();
    });

    test("records a migrated season as having had tags on", async () => {
        const legacy = {
            _id: 99n,
            name: "Old",
            cooldown: 500,
            width: 100,
            height: 100,
            ended: true,
        };

        const { app, store } = makeApp([legacy as unknown as MongoGame]);
        await GameService.create(app);

        // Per-season tags did not exist then; those seasons all attributed.
        expect(store.get(99n)!.tagsEnabled).toBe(true);
    });

    test("backfills a game that migrated before the setting existed", async () => {
        /* findUnmigrated only matches pre-lifecycle documents, so a game
         * migrated back then would never gain a field added later. */
        const { tagsEnabled: _drop, ...withoutSetting } = makeGame({
            _id: 5n,
            status: GameStatus.Ended,
        });

        const { app, store } = makeApp([withoutSetting as MongoGame]);
        await GameService.create(app);

        expect(store.get(5n)!.tagsEnabled).toBe(true);
    });

    test("leaves an explicit tag-war-off season alone", async () => {
        const { app, store } = makeApp([
            makeGame({ _id: 7n, status: GameStatus.Ended, tagsEnabled: false }),
        ]);

        await GameService.create(app);

        // The backfill fills gaps; it must not overwrite a deliberate false.
        expect(store.get(7n)!.tagsEnabled).toBe(false);
    });
});

describe("GameService scheduling", () => {
    const attach = async (seed: MongoGame[], canvas = makeCanvas()) => {
        const { app, store } = makeApp(seed);
        const service = track(await GameService.create(app));

        await service.attach(canvas);
        canvas.calls.length = 0;

        return { service, store, canvas };
    };

    test("adopts the recording it is being played on", async () => {
        /* Only start() names a game's recording, so one that became current
         * without passing through it - the boot bootstrap - carried none. The
         * aggregation job reads that name and nothing else, so the season
         * ended as statsError "no_recording" with nothing to show for it. */
        const { store } = await attach([
            makeGame({
                _id: 1n,
                status: GameStatus.Running,
                startedAt: new Date(NOW - MINUTE),
                recording: null,
            }),
        ]);

        expect(store.get(1n)!.recording).toBe("1753531200000.mltn");
    });

    test("leaves a recording it already has alone", async () => {
        const { store } = await attach([
            makeGame({
                _id: 1n,
                status: GameStatus.Running,
                startedAt: new Date(NOW - MINUTE),
                recording: "its-own.mltn",
            }),
        ]);

        expect(store.get(1n)!.recording).toBe("its-own.mltn");
    });

    test("does not hand a recording to a season that is over", async () => {
        // Between seasons the canvas keeps rolling; that file is not theirs.
        const { store } = await attach([
            makeGame({
                _id: 1n,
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
                _id: 1n,
                status: GameStatus.Ended,
                startsAt: new Date(NOW - MINUTE),
            }),
            makeGame({ _id: 2n, width: 64, height: 32 }),
        ]);

        await tick(service);
        expect(store.get(2n)!.status).toBe(GameStatus.Scheduled);

        setSystemTime(new Date(NOW + 2 * MINUTE));
        await tick(service);

        const started = store.get(2n)!;

        expect(started.status).toBe(GameStatus.Running);
        expect(started.startedAt).toBeInstanceOf(Date);
        expect(started.recording).toBe("1753531200000.mltn");
        expect(service.current._id).toBe(2n);

        // Blank canvas at the new game's size, then a fresh recording.
        expect(canvas.calls).toEqual(["reset:64x32", "roll", "buildImage"]);
    });

    test("ends a running game whose end time has passed", async () => {
        const { service, canvas, store } = await attach([
            makeGame({
                _id: 1n,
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

        // Pending pixels are flushed before the file is closed.
        expect(canvas.calls).toEqual(["flush", "close"]);
    });

    test("winds down the previous game before starting the next", async () => {
        const { service, canvas, store } = await attach([
            makeGame({
                _id: 1n,
                status: GameStatus.Running,
                startsAt: new Date(NOW - 10 * MINUTE),
            }),
            makeGame({
                _id: 2n,
                startsAt: new Date(NOW - MINUTE),
                width: 64,
                height: 64,
            }),
        ]);

        await tick(service);

        expect(store.get(1n)!.status).toBe(GameStatus.Ended);
        expect(store.get(2n)!.status).toBe(GameStatus.Running);
        expect(service.current._id).toBe(2n);

        // Old recording is flushed and closed before the new one is opened.
        expect(canvas.calls).toEqual([
            "flush",
            "close",
            "reset:64x64",
            "roll",
            "buildImage",
        ]);
    });

    test("leaves a cancelled game alone", async () => {
        const { service, store } = await attach([
            makeGame({
                _id: 1n,
                status: GameStatus.Cancelled,
                startsAt: new Date(NOW - MINUTE),
            }),
            makeGame({ _id: 2n, status: GameStatus.Ended }),
        ]);

        setSystemTime(new Date(NOW + 5 * MINUTE));
        await tick(service);

        expect(store.get(1n)!.status).toBe(GameStatus.Cancelled);
        expect(service.current.status).toBe(GameStatus.Ended);
    });

    test("starts a due game exactly once when ticks overlap", async () => {
        const { service, canvas, store } = await attach([
            makeGame({
                _id: 1n,
                status: GameStatus.Ended,
                startsAt: new Date(NOW - 10 * MINUTE),
            }),
            makeGame({ _id: 2n, startsAt: new Date(NOW - MINUTE) }),
        ]);

        await Promise.all([tick(service), tick(service)]);

        expect(store.get(2n)!.status).toBe(GameStatus.Running);
        expect(canvas.calls.filter((call) => call === "roll")).toHaveLength(1);
    });

    test("refuses to start a game that is no longer scheduled", async () => {
        const { service, canvas, store } = await attach([
            makeGame({
                _id: 1n,
                status: GameStatus.Ended,
                startsAt: new Date(NOW - 10 * MINUTE),
            }),
            makeGame({ _id: 2n, startsAt: new Date(NOW - MINUTE) }),
        ]);

        const due = store.get(2n)!;

        await service.start(due);
        canvas.calls.length = 0;

        // Same pre-claim snapshot a racing caller would be holding.
        await service.start(due);

        expect(canvas.calls).toEqual([]);
    });

    test("rolls a failed start back to scheduled", async () => {
        const canvas = makeCanvas();
        const { service, store } = await attach(
            [
                makeGame({
                    _id: 1n,
                    status: GameStatus.Ended,
                    startsAt: new Date(NOW - 10 * MINUTE),
                }),
                makeGame({ _id: 2n, startsAt: new Date(NOW - MINUTE) }),
            ],
            canvas,
        );

        (canvas.recording as unknown as { roll: () => Promise<string> }).roll =
            async () => {
                throw new Error("no space left on device");
            };

        // tick() swallows the failure, so the state it leaves behind is the
        // whole assertion: the canvas is blanked either way, but the game has
        // to stay startable.
        await tick(service);

        const game = store.get(2n)!;

        expect(game.status).toBe(GameStatus.Scheduled);
        expect(game.startedAt).toBeNull();
        expect(service.current._id).toBe(1n);
    });

    test("reconciles a canvas recovered at a larger size than stored", async () => {
        const { app, store } = makeApp([
            makeGame({ _id: 1n, status: GameStatus.Running }),
        ]);

        const service = await GameService.create(app);
        // The recording replayed an expansion the database never recorded.
        await service.attach(makeCanvas(256, 128));

        expect(store.get(1n)!.width).toBe(256);
        expect(store.get(1n)!.height).toBe(128);
        expect(service.current.height).toBe(128);

        service.destroy();
    });

    test("regrows a canvas recovered smaller instead of shrinking the game", async () => {
        const { app, store } = makeApp([
            makeGame({ _id: 1n, status: GameStatus.Running }),
        ]);

        const service = track(await GameService.create(app));
        // A lost or truncated recording never replayed the expansion.
        const canvas = makeCanvas(50, 50);
        await service.attach(canvas);

        // The stored size is the real one; a canvas only ever grows.
        expect(store.get(1n)!.width).toBe(100);
        expect(store.get(1n)!.height).toBe(100);
        expect(canvas.width).toBe(100);
        expect(canvas.calls).toEqual([
            "resize:100x100:top-left",
            "writeResize",
            "buildImage",
        ]);
    });
});

describe("GameService admin operations", () => {
    test("refuses to cancel a game the scheduler already started", async () => {
        const { app, store } = makeApp([
            makeGame({ _id: 1n, status: GameStatus.Ended }),
            makeGame({ _id: 2n, startsAt: new Date(NOW - MINUTE) }),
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
            makeGame({ _id: 1n, status: GameStatus.Running }),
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
});

describe("GameService.expand", () => {
    test("flushes, remaps, then records the resize", async () => {
        const { app, store } = makeApp([
            makeGame({ _id: 1n, status: GameStatus.Running }),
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
});
