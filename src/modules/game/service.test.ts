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
    minX: 0,
    minY: 0,
    startsAt: new Date(NOW + MINUTE),
    endsAt: null,
    startedAt: null,
    endedAt: null,
    tagsEnabled: true,
    modes: [],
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
        /* Modelled, not omitted: attach() reconciles the document against
         * these, so a stub without them makes the service write `undefined`
         * over a real column and nothing notices. */
        minX: 0,
        minY: 0,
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
                _id: 1n,
                status: GameStatus.Running,
                startsAt: new Date(NOW - 10 * MINUTE),
            }),
            makeGame({
                _id: 2n,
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

        /* Pending pixels are flushed before the file is sealed, so the footer's
         * checksum covers them - and sealed rather than merely closed, because
         * this is the transition that knows the season is over. */
        expect(canvas.calls).toEqual(["flush", "finalize"]);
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
            makeGame({ _id: 1n, status: GameStatus.Running }),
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

    test("mirrors the canvas' corner onto the document", async () => {
        const { app, store } = makeApp([
            makeGame({ _id: 1n, status: GameStatus.Running }),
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
            makeGame({ _id: 1n, status: GameStatus.Running, width: 200 }),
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
                _id: 1n,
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
            _id: 1n,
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
            stop: async (_id: string, behaviour: string) => {
                order.push(`stop:${behaviour}`);
                return 0;
            },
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
        // Released after the undo, so nothing is left owned by a dead mode.
        expect(order).toEqual(["revert", "stop:release"]);
        expect(store.get(1n)!.modes[0]!.disabledAt).toBeInstanceOf(Date);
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
});

describe("GameService canvas resize", () => {
    const attach = async (seed: MongoGame[], canvas = makeCanvas(300, 120)) => {
        const { app, store } = makeApp(seed);
        const service = track(await GameService.create(app));

        await service.attach(canvas);
        canvas.calls.length = 0;

        return { service, store, canvas };
    };

    const running = () =>
        makeGame({
            _id: 1n,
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
            _id: 1n,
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

        expect(store.get(1n)!.modes[0]!.disabledAt).toBeInstanceOf(Date);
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

        expect(store.get(1n)!.modes[0]!.trialUntil).toEqual(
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

        expect(store.get(1n)!.modes[0]!.disabledAt).toBeInstanceOf(Date);
    });

    test("leaves a mode without a window alone", async () => {
        const { service, store } = await attach([withTrial(null)]);

        setSystemTime(new Date(NOW + 24 * 60 * MINUTE));
        await tick(service);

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
