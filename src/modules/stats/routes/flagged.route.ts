import type { FastifyInstance, RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { GameStatus } from "@modules/game";
import type { PlayerRef } from "./serialize";
import { limit } from "@core/rate-limit";
import { SNOWFLAKE_PARAM } from "@core/schemas";
import type { FlaggedEntry } from "@core/anticheat";

/** One batched lookup, same idiom as `season.route.ts`'s `hydrate`. */
async function hydrate(app: FastifyInstance, entries: FlaggedEntry[]) {
    const players: PlayerRef[] = await app.repository.users.findByIds(
        entries.map((entry) => entry.user),
    );

    const byId = new Map(players.map((player) => [player.id, player]));

    return entries.map((entry) => {
        const player = byId.get(entry.user);

        return {
            ...entry,
            user: player
                ? {
                      id: player.id,
                      username: player.username,
                      role: player.role,
                      avatar: player.avatar,
                  }
                : { id: entry.user, username: null, role: null, avatar: null },
        };
    });
}

/** Academy+ read-only triage for the running season. */
export const flagged: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string }; Querystring: { limit?: number; skip?: number } }
> = {
    method: "GET",
    url: "/seasons/:id/flagged",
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
    config: { rateLimit: limit("staff") },
    async handler(request, response) {
        response.header("cache-control", "private, no-store");
        const app = request.server;
        const { limit = 25, skip = 0 } = request.query;

        const game =
            request.params.id === "current"
                ? app.game
                : await app.repository.games.findById(
                      BigInt(request.params.id),
                  );

        if (!game) throw new EntityNotFoundError("game");

        const running = game.status === GameStatus.Running;

        /* Nothing to triage for a season that isn't running - not a caller
         * mistake (asking about "current" between seasons is ordinary), so
         * this is a 200 with an empty list rather than an error, the same
         * way season.route.ts answers a not-yet-aggregated season. */
        if (!running) {
            return response.code(200).send({
                game: { id: game.id, name: game.name, status: game.status },
                running: false,
                total: 0,
                entries: [],
            });
        }

        // Page before hydrating so the user lookup stays bounded.
        const all = app.stats.live.flaggedLive();

        return response.code(200).send({
            game: { id: game.id, name: game.name, status: game.status },
            running: true,
            total: all.length,
            entries: await hydrate(app, all.slice(skip, skip + limit)),
        });
    },
};
