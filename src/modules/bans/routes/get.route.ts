import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { UserRole } from "@modules/users";
import { EntityNotFoundError } from "@core/errors/api";
import { NotEnoughPrivilegesError } from "@modules/users/errors";
import { limit } from "@core/rate-limit";
import { SNOWFLAKE_PARAM } from "@core/schemas";

export const get: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string } }
> = {
    method: "GET",
    url: "/:id",
    schema: {
        params: {
            type: "object",
            properties: {
                id: SNOWFLAKE_PARAM,
            },
        },
    },
    config: { rateLimit: limit("staff") },
    async handler(request, response) {
        const { id } = request.params;

        const ban = await request.server.repository.bans.findById(BigInt(id));
        if (!ban) throw new EntityNotFoundError("ban");

        const isSelf = request.user!.id === ban.player;
        const isModerator = request.user!.role >= UserRole.Academy;
        if (!isSelf && !isModerator)
            throw new NotEnoughPrivilegesError(UserRole.Academy);

        return response.code(200).send(ban);
    },
};
