import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { limit } from "@core/rate-limit";
import { SNOWFLAKE_PARAM } from "@core/schemas";
import { GameStatus } from "@modules/game/entity";
import { tagRefs } from "./tags";

/**
 * A finished season's final map and standings, as the aggregation job
 * stored them. The running season is `GET /territories`; this is the record.
 *
 * `pending` until the job has processed the season - the same answer
 * `GET /stats/seasons/:id` gives, rather than an empty map that reads as
 * "nobody held anything".
 */
export const season: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string } }
> = {
    method: "GET",
    url: "/seasons/:id",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: { id: SNOWFLAKE_PARAM },
        },
    },
    config: { rateLimit: limit("read") },
    async handler(request, response) {
        const game = await request.server.repository.games.findById(
            BigInt(request.params.id),
        );

        if (!game) throw new EntityNotFoundError("game");

        const summary = {
            id: game.id,
            name: game.name,
            status: game.status,
            endedAt: game.endedAt,
        };

        if (game.status !== GameStatus.Ended || !game.statsComputedAt) {
            return response.code(200).send({
                game: summary,
                pending: true,
                unavailable: false,
                sectorSize: game.territoryRules.sectorSize,
                sectors: [],
                scores: [],
                tags: [],
            });
        }

        /* Given up on by the stats job (no readable recording, or it kept
         * failing), or aggregated without territories (a season without the
         * tag war, one from before they existed, or a failed territory
         * replay): stamped as computed, but nothing was written - which an
         * empty map would present as "nobody held anything". */
        if (game.statsError || !game.territoriesComputedAt) {
            return response.code(200).send({
                game: summary,
                pending: false,
                unavailable: true,
                sectorSize: game.territoryRules.sectorSize,
                sectors: [],
                scores: [],
                tags: [],
            });
        }

        const { seasons, sectors } =
            await request.server.repository.territories.forGame(game.id);

        // A stored season never changes again.
        response.header("Cache-Control", "public, max-age=300");

        return response.code(200).send({
            game: summary,
            pending: false,
            unavailable: false,
            sectorSize: game.territoryRules.sectorSize,
            sectors: sectors.map(({ x, y, tag }) => ({ x, y, tag })),
            scores: seasons.map(
                ({ tag, score, peakSectors, finalSectors }) => ({
                    tag,
                    score: Math.round(score * 100) / 100,
                    peakSectors,
                    finalSectors,
                }),
            ),
            tags: await tagRefs(
                request.server,
                seasons.map((row) => row.tag),
            ),
        });
    },
};
