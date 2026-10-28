import { describe, expect, test } from "bun:test";
import type { FastifyInstance } from "fastify";
import { pack } from "@modules/canvas";
import { GameStatus } from "@modules/game/entity";
import { TerritoryLedger, type TerritoryRules } from "./ledger";
import { build } from "./routes/get.route";
import { season } from "./routes/season.route";

const RULES: TerritoryRules = {
    sectorSize: 4,
    maturityMs: 1000,
    holdShare: 0.25,
    sampleMs: 60_000,
    // Not the config's, so the window is seen to come from the season.
    transferWindowMs: 5 * 60_000,
};

const STARTED = 1_690_000_000_000;

interface TagDoc {
    id: bigint;
    name: string;
    color: string | null;
    disbandedAt: Date | null;
}

/**
 * The map reads the live ledger, the canvas' window and one batched lookup
 * of the tags - a stand-in for those is the whole world it needs.
 */
function makeApp(
    ledger: TerritoryLedger,
    tags: TagDoc[],
    status = GameStatus.Running,
    stored: { tag: bigint; score: number; finalSectors: number }[] = [],
): FastifyInstance {
    return {
        game: {
            id: 10n,
            status,
            startedAt: new Date(STARTED),
            startsAt: new Date(STARTED),
            tagsEnabled: true,
            territoryRules: RULES,
        },
        canvas: { minX: 0, minY: 0, width: 8, height: 4 },
        stats: { live: { territory: ledger } },
        repository: {
            tags: {
                findByIds: async (ids: bigint[]) =>
                    tags.filter((tag) => ids.includes(tag.id)),
            },
            territories: {
                forGame: async () => ({
                    seasons: stored.map((row) => ({ ...row, peakSectors: 1 })),
                    sectors: [],
                }),
            },
        },
    } as unknown as FastifyInstance;
}

/** Paints `n` pixels of `tag` into row `y` of sector (`sx`, 0), timeless. */
function paint(
    ledger: TerritoryLedger,
    tag: bigint,
    sx: number,
    y: number,
    n: number,
) {
    for (let i = 0; i < n; i++) {
        const x = sx * 4 + i;
        ledger.write(pack(x, y), undefined, {
            x,
            y,
            tag,
            author: 900_000_000_000_000_001n,
            placedAt: null,
        });
    }
}

const tag = (id: bigint, name: string, disbanded = false): TagDoc => ({
    id,
    name,
    color: "#ff0000",
    disbandedAt: disbanded ? new Date(1_800_000_000_000) : null,
});

const tagRef = (id: bigint, name: string) => ({
    id,
    name,
    color: "#ff0000",
    disbanded: false,
});

/** Drives a route's handler with a request and a response that records. */
async function call(
    route: { handler: unknown },
    request: Record<string, unknown>,
) {
    let sent: unknown;
    const response = {
        code: () => response,
        header: () => response,
        send: (body: unknown) => {
            sent = body;
            return response;
        },
    };

    await (route.handler as (req: unknown, res: unknown) => Promise<unknown>)(
        request,
        response,
    );

    return sent as Record<string, unknown>;
}

describe("GET /territories/seasons/:id", () => {
    const stored = {
        seasons: [
            {
                id: 1n,
                game: 10n,
                tag: 2n,
                score: 12.3456,
                peakSectors: 4,
                finalSectors: 3,
            },
        ],
        sectors: [{ id: 2n, game: 10n, x: 0, y: 0, tag: 2n }],
    };

    const server = (game: Record<string, unknown>) => ({
        repository: {
            games: {
                findById: async () => ({
                    id: 10n,
                    name: "Season",
                    endedAt: null,
                    territoryRules: { ...RULES, sectorSize: 64 },
                    ...game,
                }),
            },
            territories: { forGame: async () => stored },
            tags: {
                findByIds: async (ids: bigint[]) =>
                    ids.map((id) => tag(id, "Blue")),
            },
        },
    });

    /* Not an empty map, which would read as "nobody held anything". */
    test("says pending until the season has been aggregated", async () => {
        const body = await call(season, {
            params: { id: "10" },
            server: server({
                status: GameStatus.Ended,
                statsComputedAt: null,
            }),
        });

        expect(body.pending).toBe(true);
        expect(body.sectors).toEqual([]);
    });

    test("serves the stored map and standings once it has", async () => {
        const body = await call(season, {
            params: { id: "10" },
            server: server({
                status: GameStatus.Ended,
                statsComputedAt: new Date(),
                territoriesComputedAt: new Date(),
            }),
        });

        expect(body.pending).toBe(false);
        expect(body.unavailable).toBe(false);
        expect(body.sectors).toEqual([{ x: 0, y: 0, tag: 2n }]);
        expect(body.scores).toEqual([
            { tag: 2n, score: 12.35, peakSectors: 4, finalSectors: 3 },
        ]);
        expect(body.tags).toEqual([tagRef(2n, "Blue")]);
    });

    /* Aggregated, but with no territories behind it - from before they
     * existed, or a failed replay. Its stored rows (if any) are not the
     * record, and an empty map would read as "nobody held anything". */
    test("says unavailable when the territories were never stored", async () => {
        const body = await call(season, {
            params: { id: "10" },
            server: server({
                status: GameStatus.Ended,
                statsComputedAt: new Date(),
                territoriesComputedAt: null,
            }),
        });

        expect(body.pending).toBe(false);
        expect(body.unavailable).toBe(true);
        expect(body.sectors).toEqual([]);
    });
});

describe("GET /territories", () => {
    test("names every holder and challenger once, scores best first", async () => {
        const ledger = new TerritoryLedger(RULES, (m) => m.tag);
        const window = { minX: 0, minY: 0, width: 8, height: 4 };

        paint(ledger, 1n, 0, 0, 4);
        paint(ledger, 2n, 0, 1, 3);
        paint(ledger, 2n, 1, 0, 4);
        paint(ledger, 2n, 1, 1, 4);
        ledger.advance(1_700_000_000_000);
        ledger.sample(window);

        const map = await build(
            makeApp(ledger, [tag(1n, "Red"), tag(2n, "Blue")]),
        );

        expect(map.running).toBe(true);
        expect(map.sampledAt).toBe(1_700_000_000_000);
        expect(map.transferClosesAt).toBe(STARTED + RULES.transferWindowMs);
        expect(map.sectors).toEqual([
            {
                x: 0,
                y: 0,
                holder: 1n,
                share: 0.25,
                challenger: 2n,
                challengerShare: 0.188,
            },
            {
                x: 1,
                y: 0,
                holder: 2n,
                share: 0.5,
                challenger: null,
                challengerShare: 0,
            },
        ]);
        expect(map.scores.map((s) => s.tag)).toEqual([1n, 2n]);
        expect(map.tags.map((t) => t.id).sort()).toEqual([1n, 2n]);
    });

    /* Between seasons the live ledger still holds what this process paid,
     * and the job's record can differ from it; once stored, the record is
     * what the board shows, not only after a restart emptied the ledger. */
    describe("a finished season's scores", () => {
        const played = () => {
            const ledger = new TerritoryLedger(RULES, (m) => m.tag);
            paint(ledger, 1n, 0, 0, 4);
            ledger.advance(1_700_000_000_000);
            ledger.sample({ minX: 0, minY: 0, width: 8, height: 4 });
            return ledger;
        };

        test("are the stored ones once the job has run", async () => {
            const map = await build(
                makeApp(played(), [tag(1n, "Red")], GameStatus.Ended, [
                    { tag: 1n, score: 42.123, finalSectors: 3 },
                ]),
            );

            expect(map.scores).toEqual([
                { tag: 1n, score: 42.12, sectors: 3, peakSectors: 1 },
            ]);
        });

        test("are the live ones until it has", async () => {
            const ledger = played();
            const map = await build(
                makeApp(ledger, [tag(1n, "Red")], GameStatus.Ended),
            );

            expect(map.scores.map((s) => s.tag)).toEqual([1n]);
            expect(map.scores[0]!.score).toBe(
                Math.round(ledger.scoreboard().get(1n)!.score * 100) / 100,
            );
        });
    });

    test("says which tags are disbanded", async () => {
        const ledger = new TerritoryLedger(RULES, (m) => m.tag);

        paint(ledger, 3n, 0, 0, 4);
        ledger.sample({ minX: 0, minY: 0, width: 8, height: 4 });

        const map = await build(makeApp(ledger, [tag(3n, "Gone", true)]));

        expect(map.tags).toEqual([
            { id: 3n, name: "Gone", color: "#ff0000", disbanded: true },
        ]);
    });
});
