import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { NotAuthorizedError } from "@modules/auth/errors";
import { serializeLifetime, serializeSeasonRow } from "./serialize";
import { limit } from "@core/rate-limit";
import { SNOWFLAKE_PARAM } from "@core/schemas";
import { selfOf } from "@core/hooks";

export const user: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string } }
> = {
    method: "GET",
    url: "/users/:id",
    schema: {
        params: {
            type: "object",
            required: ["id"],
            properties: {
                // "me" mirrors the alias on GET /users/:id.
                id: {
                    oneOf: [{ type: "string", const: "me" }, SNOWFLAKE_PARAM],
                },
            },
        },
    },
    config: { rateLimit: limit("read") },
    async handler(request, response) {
        const isSelf = request.params.id === "me";
        // A banned player's own stats stay theirs - see `GET /users/me`.
        const self = selfOf(request);
        if (isSelf && !self) throw new NotAuthorizedError();

        const id = isSelf ? self!.id : BigInt(request.params.id);

        const player = await request.server.repository.users.findById(id);
        if (!player) throw new EntityNotFoundError("user");

        const [lifetime, seasons] = await Promise.all([
            request.server.repository.userStats.findById(id),
            request.server.repository.seasonStats.forUser(id),
        ]);

        /* Games are hydrated in one query rather than per row - a prolific
         * player has a row for every season they played. */
        const games = await request.server.repository.games.findByIds(
            seasons.map((row) => row.game),
        );

        const byId = new Map(games.map((game) => [game.id, game]));

        return response.code(200).send({
            user: {
                id: player.id,
                username: player.username,
                role: player.role,
                avatar: player.avatar,
            },
            lifetime: serializeLifetime(lifetime),
            seasons: seasons.map((row) => ({
                ...serializeSeasonRow(row),
                name: byId.get(row.game)?.name ?? null,
                endedAt: byId.get(row.game)?.endedAt ?? null,
            })),
        });
    },
};
