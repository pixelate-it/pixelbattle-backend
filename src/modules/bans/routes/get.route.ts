import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { UserRole } from "@modules/users";
import { EntityNotFoundError } from "@core/errors/api";
import { NotAuthorizedError } from "@modules/auth/errors";
import { limit } from "@core/rate-limit";
import { SNOWFLAKE_PARAM } from "@core/schemas";
import { selfOf } from "@core/hooks";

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

        /* The player it bans may read it: that is the one reader who is
         * banned, and so the one `authRequired` would turn away - the self
         * branch below used to be unreachable, and their own profile showed
         * "account banned" for its ban details on every open. Staff are read
         * off `user` only; a banned row grants nothing else.
         *
         * Before the lookup, which is what `authRequired` used to guarantee:
         * after it, an anonymous caller got 404 for a missing id and 401 for
         * a real one - an oracle for ban ids, at a database read apiece. */
        const viewer = selfOf(request);
        if (!viewer) throw new NotAuthorizedError();

        const ban = await request.server.repository.bans.findById(BigInt(id));
        if (!ban) throw new EntityNotFoundError("ban");

        /* Somebody else's ban reads as no ban at all. A refusal here told any
         * signed-in player which ids exist, the same oracle as above. */
        const isSelf = viewer.id === ban.player;
        const isModerator = (request.user?.role ?? 0) >= UserRole.Academy;
        if (!isSelf && !isModerator) throw new EntityNotFoundError("ban");

        /* Not who issued it or lifted it, to the player it bans: a staff
         * member's id is staff's business, and the client shows nothing from
         * either. */
        if (!isModerator) {
            const { moderator: _, revokedBy: __, ...own } = ban;
            return response.code(200).send(own);
        }

        return response.code(200).send(ban);
    },
};
