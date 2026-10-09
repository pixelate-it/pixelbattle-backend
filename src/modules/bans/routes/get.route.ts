import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { UserRole } from "@modules/users";
import { EntityNotFoundError } from "@core/errors/api";
import { NotEnoughPrivilegesError } from "@modules/users/errors";
import { NotAuthorizedError } from "@modules/auth/errors";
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

        /* The player it bans may read it: that is the one reader who is
         * banned, and so the one `authRequired` would turn away - the self
         * branch below used to be unreachable, and their own profile showed
         * "account banned" for its ban details on every open. Staff are read
         * off `user` only; a banned row grants nothing else. */
        const viewer = request.user ?? request.banned;
        if (!viewer) throw new NotAuthorizedError();

        const isSelf = viewer.id === ban.player;
        const isModerator = (request.user?.role ?? 0) >= UserRole.Academy;
        if (!isSelf && !isModerator)
            throw new NotEnoughPrivilegesError(UserRole.Academy);

        /* Not who issued it, to the player it bans: the staff member's id is
         * staff's business, and the client shows nothing from it. */
        if (!isModerator) {
            const { moderator: _, ...own } = ban;
            return response.code(200).send(own);
        }

        return response.code(200).send(ban);
    },
};
