import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { NotAuthorizedError } from "@modules/auth/errors";
import { UserRole } from "@modules/users";
import { serializeLifetime, serializeSeasonRow } from "./serialize";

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
                    oneOf: [
                        { type: "string", const: "me" },
                        {
                            type: "string",
                            minLength: 16,
                            maxLength: 20,
                            pattern: "^[1-9][0-9]*$",
                        },
                    ],
                },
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
        const isSelf = request.params.id === "me";
        if (isSelf && !request.user) throw new NotAuthorizedError();

        const id = isSelf ? request.user!._id : BigInt(request.params.id);

        const player = await request.server.repository.users.findById(id);
        if (!player) throw new EntityNotFoundError("user");

        const [lifetime, seasons] = await Promise.all([
            request.server.repository.userStats.findById(id),
            request.server.repository.seasonStats.forUser(id),
        ]);

        /* Games are hydrated in one query rather than per row - a prolific
         * player has a row for every season they played. */
        const games = await request.server.repository.games.collection
            .find({ _id: { $in: seasons.map((row) => row.game) } })
            .project<{ _id: bigint; name: string; endedAt: Date | null }>({
                _id: 1,
                name: 1,
                endedAt: 1,
            })
            .toArray();

        const byId = new Map(games.map((game) => [game._id, game]));

        /* The behaviour signals (plans/unsteady-hand-plan.md) are not part
         * of what a profile shows anybody who asks - see serializeSeasonRow's
         * own doc comment on why. */
        const includeBehavior = (request.user?.role ?? UserRole.User) >=
            UserRole.Moderator;

        return response.code(200).send({
            user: {
                _id: player._id,
                username: player.username,
                role: player.role,
                avatar: player.avatar,
            },
            lifetime: serializeLifetime(lifetime),
            seasons: seasons.map((row) => ({
                ...serializeSeasonRow(row, includeBehavior),
                name: byId.get(row.game)?.name ?? null,
                endedAt: byId.get(row.game)?.endedAt ?? null,
            })),
        });
    },
};
