import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import Long from "long";
import type { FastifyInstance } from "fastify";
import { RecordingChunk } from "@proto";
import { config } from "@core/config";
import { GameStatus, type MongoGame } from "@modules/game";
import { achievements } from "./achievements";
import { StatsService } from "./service";
import type { MongoUserSeasonStats, MongoUserStats } from "./entity";
import {
    TerritoryReplay,
    type TerritorySeasonRow,
    type TerritorySectorRow,
} from "@modules/territories";

const NOW = new Date("2026-07-26T12:00:00.000Z").getTime();

let dir: string;
let previousDir: string;

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pixelbattle-stats-"));
    previousDir = config.recording.dir;
    config.recording.dir = dir;
});

afterEach(async () => {
    config.recording.dir = previousDir;
    await rm(dir, { recursive: true, force: true });
});

/** Writes a minimal but valid recording: header, sizing keyframe, deltas. */
async function writeRecording(
    name: string,
    deltas: { at: number; changes: object[] }[],
) {
    const chunks: RecordingChunk[] = [
        RecordingChunk.create({
            timestamp: Long.fromNumber(NOW),
            header: {
                version: 3,
                name: "Season",
                startedAt: Long.fromNumber(NOW),
            },
        }),
        // The window, which every recording declares as its second chunk.
        RecordingChunk.create({
            timestamp: Long.fromNumber(NOW),
            resize: { width: 4, height: 4, minX: 0, minY: 0 },
        }),
        ...deltas.map((delta) =>
            RecordingChunk.create({
                timestamp: Long.fromNumber(delta.at),
                delta: { changes: delta.changes as never },
            }),
        ),
    ];

    const buffer = Buffer.concat(
        chunks.map((chunk) => {
            const body = RecordingChunk.encode(chunk).finish();
            const prefix = Buffer.allocUnsafe(4);
            prefix.writeUInt32BE(body.byteLength);
            return Buffer.concat([prefix, Buffer.from(body)]);
        }),
    );

    await writeFile(join(dir, name), buffer);

    return name;
}

const makeGame = (over: Partial<MongoGame> = {}): MongoGame => ({
    id: 1n,
    name: "Season 1",
    status: GameStatus.Ended,
    cooldown: 500,
    width: 4,
    height: 4,
    minX: 0,
    minY: 0,
    startsAt: new Date(NOW),
    endsAt: null,
    startedAt: new Date(NOW),
    endedAt: new Date(NOW + 3_600_000),
    tagsEnabled: true,
    territoryRules: { ...config.territories, sectorSize: 4 },
    modes: [],
    statsComputedAt: null,
    statsStartedAt: null,
    statsError: null,
    territoriesComputedAt: null,
    recording: null,
    discordEventId: null,
    ...over,
});

/**
 * In-memory stand-ins. The important part, as in game/service.test.ts, is that
 * `claimStats` honours its filter - a stand-in that ignored it would make the
 * race tests pass without proving anything.
 */
function makeApp(seed: MongoGame[]) {
    const games = new Map(seed.map((game) => [game.id, game]));
    const seasonRows: MongoUserSeasonStats[] = [];
    const userRows = new Map<bigint, MongoUserStats>();
    const territoryRows = new Map<
        bigint,
        { seasons: TerritorySeasonRow[]; sectors: TerritorySectorRow[] }
    >();
    const disbanded = new Map<bigint, number>();
    const missingTags = new Set<bigint>();

    const app = {
        log: { info() {}, warn() {}, error() {}, debug() {} },
        game: seed[0],
        repository: {
            games: {
                findPendingStats: async (staleBefore: Date) =>
                    [...games.values()]
                        .filter(
                            (game) =>
                                game.status === GameStatus.Ended &&
                                game.statsComputedAt === null &&
                                (game.statsStartedAt === null ||
                                    game.statsStartedAt < staleBefore),
                        )
                        .slice(0, 1),
                claimStats: async (id: bigint, staleBefore: Date) => {
                    const game = games.get(id);

                    if (
                        !game ||
                        game.statsComputedAt !== null ||
                        (game.statsStartedAt !== null &&
                            game.statsStartedAt >= staleBefore)
                    )
                        return null;

                    const next = { ...game, statsStartedAt: new Date() };
                    games.set(id, next);
                    return next;
                },
                updateOne: async (
                    filter: { id: bigint },
                    update: Partial<MongoGame>,
                ) => {
                    const game = games.get(filter.id);
                    if (!game) return null;

                    const next = { ...game, ...update };
                    games.set(filter.id, next);
                    return next;
                },
            },
            seasonStats: {
                writeSeason: async (
                    game: bigint,
                    rows: Omit<MongoUserSeasonStats, "id" | "game">[],
                ) => {
                    for (const row of rows) {
                        const index = seasonRows.findIndex(
                            (existing) =>
                                existing.user === row.user &&
                                existing.game === game,
                        );

                        const doc = {
                            id: BigInt(seasonRows.length + 1),
                            game,
                            ...row,
                        } as MongoUserSeasonStats;

                        // Upsert on { user, game }, mirroring the unique index.
                        if (index >= 0)
                            seasonRows[index] = {
                                ...seasonRows[index]!,
                                ...row,
                            };
                        else seasonRows.push(doc);
                    }

                    return rows.length;
                },
                rollup: async (users: bigint[]) => {
                    const totals = new Map<
                        bigint,
                        {
                            user: bigint;
                            placed: number;
                            survived: number;
                            seasons: number;
                            earned: (string | null)[];
                        }
                    >();

                    for (const row of seasonRows) {
                        if (!users.includes(row.user)) continue;

                        const current = totals.get(row.user) ?? {
                            user: row.user,
                            placed: 0,
                            survived: 0,
                            seasons: 0,
                            earned: [],
                        };

                        current.placed += row.placed;
                        current.survived += row.survived;
                        current.seasons += 1;
                        current.earned.push(row.achievements ?? null);

                        totals.set(row.user, current);
                    }

                    return [...totals.values()];
                },
            },
            userStats: {
                write: async (rows: MongoUserStats[]) => {
                    for (const row of rows) userRows.set(row.user, { ...row });

                    return rows.length;
                },
            },
            tags: {
                disbandedSince: async () => disbanded,
                // Every tag exists, unless a test says it does not.
                findByIds: async (ids: bigint[]) =>
                    ids
                        .filter((id) => !missingTags.has(id))
                        .map((id) => ({ id })),
            },
            territories: {
                // Replaces the season whole, as the real transaction does.
                writeSeason: async (
                    game: bigint,
                    seasons: TerritorySeasonRow[],
                    sectors: TerritorySectorRow[],
                ) => {
                    territoryRows.set(game, { seasons, sectors });
                },
            },
        },
    } as unknown as FastifyInstance;

    return {
        app,
        games,
        seasonRows,
        userRows,
        territoryRows,
        disbanded,
        missingTags,
    };
}

/** Builds the service without arming its interval. */
const makeService = (app: FastifyInstance) =>
    new (StatsService as unknown as new (app: FastifyInstance) => StatsService)(
        app,
    );

/* author/tag are uint64 on the wire, so they have to go in as Longs - a raw
 * bigint encodes as nothing and the pixel comes back unauthored. */
/* Player ids are snowflakes, never small integers: the 1..255 band belongs to
 * game modes, and `aggregateSeason` now skips it (see modes/authors.ts). The
 * fixtures are shifted into snowflake territory so they take the same path a
 * real season does. Tags and game ids are untouched - only authorship is
 * reserved. */
const PLAYER = 900_000_000_000_000_000n;
const who = (n: bigint) => PLAYER + n;

const px = (x: number, author: bigint, tag: bigint | null = null) => ({
    // Every fixture here paints along row 0; only the counts matter.
    x,
    y: 0,
    color: 0x112233,
    author: Long.fromBigInt(author),
    ...(tag === null ? {} : { tag: Long.fromBigInt(tag) }),
});

describe("StatsService.runPending", () => {
    test("aggregates a finished season into rows and lifetime totals", async () => {
        const recording = await writeRecording("1.mltn", [
            { at: NOW + 1000, changes: [px(0, who(7n)), px(1, who(8n))] },
            { at: NOW + 2000, changes: [px(0, who(8n))] },
        ]);

        const { app, games, seasonRows, userRows } = makeApp([
            makeGame({ recording }),
        ]);

        await makeService(app).runPending();

        expect(seasonRows).toHaveLength(2);

        expect(seasonRows.every((row) => row.behavior === null)).toBe(true);
        const eight = seasonRows.find((row) => row.user === who(8n))!;
        const seven = seasonRows.find((row) => row.user === who(7n))!;

        // 8n placed twice and holds both pixels; 7n's single pixel was taken.
        expect(eight).toMatchObject({ placed: 2, survived: 2, rank: 1 });
        expect(seven).toMatchObject({ placed: 1, survived: 0, rank: 2 });

        expect(userRows.get(who(8n))).toMatchObject({ placed: 2, seasons: 1 });

        // Stamped last, and only after every write landed.
        expect(games.get(1n)!.statsComputedAt).toBeInstanceOf(Date);
        expect(games.get(1n)!.statsStartedAt).toBeNull();
    });

    test("stamps achievements on both the season and the lifetime row", async () => {
        const recording = await writeRecording("1.mltn", [
            // Placed a minute in, which is inside the early-bird window.
            { at: NOW + 60_000, changes: [px(0, who(7n), 3n)] },
        ]);

        const { app, seasonRows, userRows } = makeApp([
            makeGame({ recording }),
        ]);

        await makeService(app).runPending();

        const season = seasonRows.find((row) => row.user === who(7n))!;

        expect(achievements.decode(season.achievements)).toEqual([
            "early-bird",
            "team-player",
        ]);

        /* A one-player season ranks nobody, so rank 1 earns nothing - and the
         * lifetime row still picks up the milestone plus the season's own. */
        expect(
            achievements.decode(userRows.get(who(7n))!.achievements),
        ).toEqual(["first-pixel", "early-bird", "team-player"]);
    });

    test("a second run produces identical rows", async () => {
        const recording = await writeRecording("1.mltn", [
            { at: NOW + 1000, changes: [px(0, who(7n)), px(1, who(8n))] },
        ]);

        const { app, games, seasonRows, userRows } = makeApp([
            makeGame({ recording }),
        ]);

        const service = makeService(app);
        await service.runPending();

        const first = JSON.stringify(seasonRows, (_, v) =>
            typeof v === "bigint" ? v.toString() : v,
        );
        const lifetime = userRows.get(who(7n))!.placed;

        // Force a re-run the way a crashed claim would be reclaimed.
        games.set(1n, {
            ...games.get(1n)!,
            statsComputedAt: null,
            statsStartedAt: null,
        });

        await service.runPending();

        expect(
            JSON.stringify(seasonRows, (_, v) =>
                typeof v === "bigint" ? v.toString() : v,
            ),
        ).toBe(first);

        /* The crux: lifetime totals are re-derived from the season rows, so a
         * retry cannot double-count the way $inc would. */
        expect(userRows.get(who(7n))!.placed).toBe(lifetime);
    });

    describe("territories", () => {
        /* The fixture canvas is 4x4 and the game's sectors are 4 wide, so the
         * whole canvas is one sector of 16; the default 30% share is 5. */
        const five = (tag: bigint) => [
            ...[0, 1, 2, 3].map((x) => px(x, who(7n), tag)),
            { ...px(0, who(7n), tag), y: 1 },
        ];

        test("stores who held what and the score it earned", async () => {
            const recording = await writeRecording("1.mltn", [
                { at: NOW + 1000, changes: five(5n) },
            ]);

            const { app, games, territoryRows } = makeApp([
                makeGame({ recording }),
            ]);
            await makeService(app).runPending();

            expect(games.get(1n)!.territoriesComputedAt).toBeInstanceOf(Date);

            const stored = territoryRows.get(1n)!;
            const period = config.territories.sampleMs;
            const matured = NOW + 1000 + config.territories.maturityMs;

            /* Every instant from the first one after the pixels matured up to,
             * not including, the season's end. */
            const samples =
                (Math.ceil((NOW + 3_600_000) / period) * period -
                    Math.ceil(matured / period) * period) /
                period;

            expect(stored.sectors).toEqual([{ x: 0, y: 0, tag: 5n }]);
            expect(stored.seasons).toHaveLength(1);
            expect(stored.seasons[0]!.tag).toBe(5n);
            expect(stored.seasons[0]!.finalSectors).toBe(1);
            expect(stored.seasons[0]!.score).toBeCloseTo(
                samples * (period / 60_000),
                10,
            );
        });

        /* The season's stored rules, not the deployment's: a maturity changed
         * in the config since the season began must not re-score it. */
        test("plays a season by its own rules, not the config's", async () => {
            const recording = await writeRecording("1.mltn", [
                { at: NOW + 1000, changes: five(5n) },
            ]);

            const { app, territoryRows } = makeApp([
                makeGame({
                    recording,
                    territoryRules: {
                        ...config.territories,
                        sectorSize: 4,
                        // Longer than the season: nothing ever matures.
                        maturityMs: 2 * 3_600_000,
                    },
                }),
            ]);
            await makeService(app).runPending();

            expect(territoryRows.get(1n)).toEqual({ seasons: [], sectors: [] });
        });

        test("holds a disbanded tag to nothing from its disband on", async () => {
            const recording = await writeRecording("1.mltn", [
                { at: NOW + 1000, changes: five(5n) },
            ]);

            const { app, territoryRows, disbanded } = makeApp([
                makeGame({ recording }),
            ]);
            disbanded.set(5n, NOW + 1000);

            await makeService(app).runPending();

            expect(territoryRows.get(1n)!.sectors).toEqual([]);
            expect(territoryRows.get(1n)!.seasons).toEqual([]);
        });

        /* An id with no row behind it would fail the foreign key on every
         * retry until the season was given up on. */
        test("leaves out a tag that has no row", async () => {
            const recording = await writeRecording("1.mltn", [
                { at: NOW + 1000, changes: five(5n) },
            ]);

            const { app, territoryRows, missingTags } = makeApp([
                makeGame({ recording }),
            ]);
            missingTags.add(5n);

            await makeService(app).runPending();

            expect(territoryRows.get(1n)).toEqual({ seasons: [], sectors: [] });
        });

        test("writes nothing for a season without the tag war", async () => {
            const recording = await writeRecording("1.mltn", [
                { at: NOW + 1000, changes: five(5n) },
            ]);

            const { app, games, territoryRows } = makeApp([
                makeGame({ recording, tagsEnabled: false }),
            ]);
            await makeService(app).runPending();

            expect(territoryRows.get(1n)).toEqual({ seasons: [], sectors: [] });
            expect(games.get(1n)!.territoriesComputedAt).toBeNull();
        });

        /* A territory bug costs the season its territories, not its player
         * stats - the season used to be given up on with neither. */
        test("still writes the player stats when the replay throws", async () => {
            const recording = await writeRecording("1.mltn", [
                { at: NOW + 1000, changes: five(5n) },
            ]);

            const { app, games, seasonRows, territoryRows } = makeApp([
                makeGame({ recording }),
            ]);
            /* What an earlier run left, crashed before its stamp. Left in
             * place, the campaign summed a season reading `unavailable`. */
            territoryRows.set(1n, {
                seasons: [
                    { tag: 5n, score: 9, peakSectors: 1, finalSectors: 1 },
                ],
                sectors: [{ x: 0, y: 0, tag: 5n }],
            } as never);
            const apply = spyOn(
                TerritoryReplay.prototype,
                "apply",
            ).mockImplementation(() => {
                throw new Error("territory bug");
            });

            try {
                await makeService(app).runPending();
            } finally {
                apply.mockRestore();
            }

            expect(seasonRows).toHaveLength(1);
            expect(territoryRows.get(1n)).toEqual({ seasons: [], sectors: [] });
            expect(games.get(1n)!.statsComputedAt).toBeInstanceOf(Date);
            expect(games.get(1n)!.statsError).toBeNull();
            expect(games.get(1n)!.territoriesComputedAt).toBeNull();
        });
    });

    test("only one of two concurrent runs claims the season", async () => {
        const recording = await writeRecording("1.mltn", [
            { at: NOW + 1000, changes: [px(0, who(7n))] },
        ]);

        const { app, seasonRows } = makeApp([makeGame({ recording })]);
        const service = makeService(app);

        await Promise.all([service.runPending(), service.runPending()]);

        // One row, not two - the loser bailed before doing any work.
        expect(seasonRows).toHaveLength(1);
        expect(seasonRows[0]!.placed).toBe(1);
    });

    test("leaves the claim stamped when aggregation throws", async () => {
        const { app, games } = makeApp([
            makeGame({ recording: "missing-but-claimed.mltn" }),
        ]);

        // Make the write blow up after the claim but before completion.
        (app.repository.seasonStats as { writeSeason: unknown }).writeSeason =
            async () => {
                throw new Error("mongo is down");
            };

        await writeRecording("missing-but-claimed.mltn", [
            { at: NOW + 1000, changes: [px(0, who(7n))] },
        ]);

        expect(makeService(app).runPending()).rejects.toThrow("mongo is down");

        const game = games.get(1n)!;

        // Not marked done, so the next poll retries it once the claim ages out.
        expect(game.statsComputedAt).toBeNull();
    });

    test("abandons a season whose recording is gone rather than retrying forever", async () => {
        const { app, games, seasonRows } = makeApp([
            makeGame({ recording: "nope.mltn" }),
        ]);

        await makeService(app).runPending();

        expect(seasonRows).toHaveLength(0);
        expect(games.get(1n)!.statsError).toBe("recording_missing");
        // Marked done so the job stops picking it up.
        expect(games.get(1n)!.statsComputedAt).toBeInstanceOf(Date);
    });

    describe("repeated failures", () => {
        const fail = async (error: unknown, times = 3) => {
            const recording = await writeRecording("1.mltn", [
                { at: NOW + 1000, changes: [px(0, who(7n))] },
            ]);
            const { app, games } = makeApp([makeGame({ recording })]);

            app.repository.seasonStats.writeSeason = async () => {
                throw error;
            };

            const service = makeService(app);

            for (let attempt = 0; attempt < times; attempt++) {
                await expect(service.runPending()).rejects.toBe(error);
                // The claim ageing out, as the next poll would find it.
                games.set(1n, { ...games.get(1n)!, statsStartedAt: null });
            }

            return games.get(1n)!;
        };

        test("abandon a season whose aggregation keeps throwing", async () => {
            const game = await fail(new Error("boom"));

            expect(game.statsError).toBe("aggregation_failed");
            expect(game.statsComputedAt).toBeInstanceOf(Date);
        });

        /* Regression: an outage failed every attempt the same way, and the
         * season's stats were given up on for good. */
        test("do not count a database outage", async () => {
            const game = await fail(
                Object.assign(new Error("canceling statement"), {
                    code: "57014",
                }),
            );

            expect(game.statsError).toBeNull();
            expect(game.statsComputedAt).toBeNull();
        });

        /* Regression: every connection carries a statement timeout, so a
         * statement that always outlasts it read as an endless outage and
         * the season was retried forever. */
        test("abandon a season that keeps timing out, eventually", async () => {
            const timeout = Object.assign(new Error("canceling statement"), {
                code: "57014",
            });

            expect((await fail(timeout, 35)).statsError).toBeNull();
            expect((await fail(timeout, 36)).statsError).toBe(
                "aggregation_failed",
            );
        });
    });

    test("abandons a season that never had a recording", async () => {
        const { app, games } = makeApp([makeGame({ recording: null })]);

        await makeService(app).runPending();

        expect(games.get(1n)!.statsError).toBe("no_recording");
    });

    test("skips a season that has already been aggregated", async () => {
        const { app, seasonRows } = makeApp([
            makeGame({
                recording: "x.mltn",
                statsComputedAt: new Date(NOW),
            }),
        ]);

        await makeService(app).runPending();

        expect(seasonRows).toHaveLength(0);
    });

    test("reclaims a run whose claim has gone stale", async () => {
        const recording = await writeRecording("1.mltn", [
            { at: NOW + 1000, changes: [px(0, who(7n))] },
        ]);

        const { app, seasonRows } = makeApp([
            makeGame({
                recording,
                // Older than staleClaimMs: whoever held it is gone.
                statsStartedAt: new Date(
                    Date.now() - config.stats.staleClaimMs - 60_000,
                ),
            }),
        ]);

        await makeService(app).runPending();

        expect(seasonRows).toHaveLength(1);
    });

    test("ranks deterministically, breaking ties by first placement", async () => {
        const recording = await writeRecording("1.mltn", [
            // Same count each; 9n got there first.
            { at: NOW + 1000, changes: [px(0, who(9n))] },
            { at: NOW + 2000, changes: [px(1, who(5n))] },
        ]);

        const { app, seasonRows } = makeApp([makeGame({ recording })]);

        await makeService(app).runPending();

        expect(seasonRows.find((row) => row.user === who(9n))!.rank).toBe(1);
        expect(seasonRows.find((row) => row.user === who(5n))!.rank).toBe(2);
    });
});

/**
 * `LiveStats.reset`'s `minX`/`minY` are positional and default to 0, so passing
 * three of five arguments anchored the heat map at the origin while
 * `GameService.start()` had just reset the canvas to the season's real corner.
 * `Heatmap.record` then subtracted the wrong one: every negative x failed its
 * bounds check and was dropped, and every other one landed |minX| columns off.
 * It stayed wrong until the season's first expansion happened to call
 * `onCanvasResize`, which does pass all four.
 */
describe("StatsService.onSeasonStart", () => {
    test("anchors the heat map at the season's own corner", () => {
        const { app } = makeApp([makeGame()]);
        const service = makeService(app);

        service.onSeasonStart(
            makeGame({ id: 2n, width: 4, height: 4, minX: -2, minY: -3 }),
        );

        const heat = service.live.heat;

        expect(heat.minX).toBe(-2);
        expect(heat.minY).toBe(-3);
    });

    test("a placement in the negative quadrant is counted, not dropped", () => {
        const { app } = makeApp([makeGame()]);
        const service = makeService(app);

        service.onSeasonStart(
            makeGame({ id: 2n, width: 4, height: 4, minX: -2, minY: -3 }),
        );

        service.live.heat.record(-2, -3);

        expect([...service.live.heat.counts].filter(Boolean)).toEqual([1]);
    });
});
