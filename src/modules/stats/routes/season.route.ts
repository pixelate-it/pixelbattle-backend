import type { FastifyInstance, RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { GameStatus, type MongoGame } from "@modules/game";
import type { MongoUser } from "@modules/users";
import { config } from "@core/config";
import { serializeStanding, type PlayerRef } from "./serialize";
import { limit } from "@core/rate-limit";
import { SNOWFLAKE_PARAM } from "@core/schemas";

interface Standing {
    user: bigint;
    placed: number;
    survived: number;
    tag: bigint | null;
    rank: number;
}

/* Live standings mean a full scan of canvas.pixels - 1.5M entries at the size
 * cap. Cached, and the in-flight promise is what is stored, so a burst after
 * expiry shares one scan rather than starting several. */
let liveCache: {
    game: bigint;
    value: Promise<Standing[]>;
    expires: number;
} | null = null;

function liveStandings(app: FastifyInstance, game: MongoGame) {
    const now = Date.now();

    if (liveCache && liveCache.game === game.id && liveCache.expires > now) {
        return liveCache.value;
    }

    const value = Promise.resolve(
        app.stats.live.standings(app.canvas).map((row, index) => ({
            ...row,
            rank: index + 1,
        })),
    );

    liveCache = {
        game: game.id,
        value,
        expires: now + config.stats.liveTtlMs,
    };

    return value;
}

async function hydrate(app: FastifyInstance, rows: Standing[]) {
    /* One batched lookup. A findById per row would be 25 sequential
     * round-trips for a single page. */
    const players: PlayerRef[] = await app.repository.users.findByIds(
        rows.map((row) => row.user),
    );

    const byId = new Map(players.map((player) => [player.id, player]));

    return rows.map((row) => serializeStanding(row, byId.get(row.user)));
}

export const season: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string }; Querystring: { limit?: number; skip?: number } }
> = {
    method: "GET",
    url: "/seasons/:id",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: {
                id: {
                    oneOf: [
                        { type: "string", const: "current" },
                        SNOWFLAKE_PARAM,
                    ],
                },
            },
        },
        querystring: {
            type: "object",
            additionalProperties: false,
            properties: {
                limit: { type: "integer", minimum: 1, maximum: 100 },
                skip: { type: "integer", minimum: 0, maximum: 100_000 },
            },
        },
    },
    config: { rateLimit: limit("read") },
    async handler(request, response) {
        const { limit = 25, skip = 0 } = request.query;

        /* `current` itself only for a running season. Between seasons it is
         * the row `end()` published, from before the stats job stamped
         * `statsComputedAt` - nothing republishes it after - so it read as
         * "pending" until the next season or a restart. The repository's
         * copy is the one that job's write refreshed. */
        const current = request.server.game;
        const game =
            request.params.id === "current" &&
            current.status === GameStatus.Running
                ? current
                : await request.server.repository.games.findById(
                      request.params.id === "current"
                          ? current.id
                          : BigInt(request.params.id),
                  );

        if (!game) throw new EntityNotFoundError("game");

        /* A running season has no aggregated rows - they only exist once it
         * ends - so it is answered from the live tally instead. */
        const isLive =
            game.status === GameStatus.Running || !game.statsComputedAt;

        if (isLive && game.status !== GameStatus.Running) {
            // Ended but not yet processed: say so rather than report zeroes.
            return response.code(200).send({
                game: { id: game.id, name: game.name, status: game.status },
                live: false,
                pending: true,
                total: 0,
                entries: [],
            });
        }

        const rows = isLive
            ? (await liveStandings(request.server, game)).slice(
                  skip,
                  skip + limit,
              )
            : await request.server.repository.seasonStats.leaderboard(
                  game.id,
                  limit,
                  skip,
              );

        const total = isLive
            ? (await liveStandings(request.server, game)).length
            : await request.server.repository.seasonStats.countForGame(game.id);

        /* Aggregated rows never change again, so they cache hard. Live ones
         * only hold for as long as the tally behind them does. */
        response.header(
            "Cache-Control",
            isLive
                ? `public, max-age=${Math.floor(config.stats.liveTtlMs / 1000)}`
                : "public, max-age=300",
        );

        return response.code(200).send({
            game: {
                id: game.id,
                name: game.name,
                status: game.status,
                endedAt: game.endedAt,
            },
            live: isLive,
            pending: false,
            total,
            entries: await hydrate(request.server, rows as Standing[]),
        });
    },
};

/** Exported for the tests - the cache is module state. */
export function resetSeasonCache() {
    liveCache = null;
}

export type { MongoUser };
