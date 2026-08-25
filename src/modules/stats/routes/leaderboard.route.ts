import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { serializeStanding, type PlayerRef } from "./serialize";

export const leaderboard: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Querystring: { limit?: number; skip?: number } }
> = {
    method: "GET",
    url: "/leaderboard",
    schema: {
        querystring: {
            type: "object",
            additionalProperties: false,
            properties: {
                limit: { type: "integer", minimum: 1, maximum: 100 },
                skip: { type: "integer", minimum: 0, maximum: 100_000 },
            },
        },
    },
    config: {
        rateLimit: {
            max: 5,
            timeWindow: "1s",
        },
    },
    async handler(request, response) {
        const { limit = 25, skip = 0 } = request.query;

        const rows = await request.server.repository.userStats.leaderboard(
            limit,
            skip,
        );

        const players: PlayerRef[] =
            await request.server.repository.users.findMany((eb) =>
                eb(
                    "id",
                    "in",
                    rows.map((row) => row.user),
                ),
            );

        const byId = new Map(players.map((player) => [player.id, player]));

        return response.code(200).send(
            rows.map((row, index) =>
                serializeStanding(
                    {
                        user: row.user,
                        placed: row.placed,
                        survived: row.survived,
                        tag: null,
                        // Rank is positional: the collection is the ranking.
                        rank: skip + index + 1,
                    },
                    byId.get(row.user),
                ),
            ),
        );
    },
};
