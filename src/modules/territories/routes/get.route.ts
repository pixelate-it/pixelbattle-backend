import type { FastifyInstance, RouteOptions } from "fastify";
import { limit } from "@core/rate-limit";
import { GameStatus } from "@modules/game/entity";
import { tagService } from "@modules/tags";
import { tagRefs, type TagRef } from "./tags";

interface SectorEntry {
    x: number;
    y: number;
    holder: bigint | null;
    share: number;
    challenger: bigint | null;
    challengerShare: number;
}

interface ScoreEntry {
    tag: bigint;
    score: number;
    sectors: number;
    peakSectors: number;
}

export interface TerritoryMap {
    game: bigint;
    /** Whether the map is still being played - between seasons it is the last one. */
    running: boolean;
    sectorSize: number;
    maturityMs: number;
    holdShare: number;
    /**
     * When players who have painted under one tag stop being able to join
     * another, or null when no window applies (no season running). The
     * client shows it on the tags panel.
     */
    transferClosesAt: number | null;
    /** The sample the holders and scores are as of, or null before the first. */
    sampledAt: number | null;
    /** Holders as of the sample; shares as of now. */
    sectors: SectorEntry[];
    /** Highest score first. */
    scores: ScoreEntry[];
    /** Every tag either list names, once. */
    tags: TagRef[];
}

/* Half the client's 30s poll, the same as `GET /pixels/tag`. Holders only move
 * once a minute, so this costs nothing in freshness that matters. */
const TTL = 15_000;

/** Shares to three places - a sector is at most 4096 pixels, so no more is meaningful. */
const round = (share: number) => Math.round(share * 1000) / 1000;

/**
 * Single-flight, keyed on the season as well as the clock: a season start
 * swaps the ledger, and the old season's map must not survive it by a TTL.
 */
let cached: {
    game: bigint;
    expires: number;
    value: Promise<TerritoryMap>;
} | null = null;

/** Exported for the tests; the route reaches it through the cache above. */
export async function build(app: FastifyInstance): Promise<TerritoryMap> {
    const game = app.game;
    const ledger = app.stats.live.territory;

    const sectors: SectorEntry[] = [];
    const named = new Set<bigint>();

    for (const sector of ledger.sectors(app.canvas)) {
        sectors.push({
            ...sector,
            share: round(sector.share),
            challengerShare: round(sector.challengerShare),
        });

        if (sector.holder !== null) named.add(sector.holder);
        if (sector.challenger !== null) named.add(sector.challenger);
    }

    const scores: ScoreEntry[] = [];

    for (const [tag, score] of ledger.scoreboard()) {
        scores.push({
            tag,
            score: Math.round(score.score * 100) / 100,
            sectors: score.sectors,
            peakSectors: score.peakSectors,
        });
        named.add(tag);
    }

    scores.sort((a, b) => b.score - a.score || (a.tag < b.tag ? -1 : 1));

    return {
        game: game.id,
        running: game.status === GameStatus.Running,
        sectorSize: ledger.rules.sectorSize,
        maturityMs: ledger.rules.maturityMs,
        holdShare: ledger.rules.holdShare,
        transferClosesAt: tagService.transferClosesAt(app),
        sampledAt: ledger.sampledAt,
        sectors,
        scores,
        tags: await tagRefs(app, named),
    };
}

/** Exported for the tests - the cache is module state. */
export function resetTerritoryCache() {
    cached = null;
}

/**
 * The territory map and the tags' standings, for the running season - or,
 * between seasons, as the last one left them.
 *
 * Public and per deployment, never per player, so it caches publicly.
 */
export const getTerritories: RouteOptions = {
    method: "GET",
    url: "/",
    config: { rateLimit: limit("cached") },
    async handler(request, response) {
        const now = Date.now();
        const game = request.server.game.id;

        if (!cached || cached.game !== game || cached.expires <= now) {
            const value = build(request.server);

            cached = { game, expires: now + TTL, value };

            // A failed build must not be served for the rest of the window.
            value.catch(() => {
                if (cached?.value === value) cached = null;
            });
        }

        return response
            .header("Cache-Control", `public, max-age=${TTL / 1000}`)
            .send(await cached.value);
    },
};
