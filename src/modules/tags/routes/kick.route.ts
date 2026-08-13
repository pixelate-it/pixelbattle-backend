import type { RouteOptions } from "fastify";
import type { IncomingMessage, Server, ServerResponse } from "http";
import { EntityNotFoundError } from "@core/errors/api";
import { NotAllowedError } from "@modules/bans/errors";
import { UserRole } from "@modules/users/entity";
import { requireTag, SNOWFLAKE_PARAM } from "../types";
import { removeMember } from "../service";

export const kick: RouteOptions<
    Server,
    IncomingMessage,
    ServerResponse,
    { Params: { id: string; userId: string } }
> = {
    method: "DELETE",
    url: "/:id/members/:userId",
    schema: {
        params: {
            type: "object",
            required: ["id", "userId"],
            properties: { id: SNOWFLAKE_PARAM, userId: SNOWFLAKE_PARAM },
        },
    },
    config: {
        rateLimit: {
            max: 10,
            timeWindow: "10s",
        },
    },
    async handler(request, response) {
        const actor = request.user!;
        const tag = await requireTag(request, request.params.id);
        const targetId = BigInt(request.params.userId);

        const isOwner = tag.owner === actor._id;
        const isModerator = actor.role >= UserRole.Moderator;

        if (!isOwner && !isModerator) {
            throw new NotAllowedError(request.params.userId);
        }

        const target = await request.server.repository.users.findById(targetId);
        if (!target) throw new EntityNotFoundError("user");

        /* A moderator kicking on someone else's behalf still may not act on an
         * equal or a superior - the same rule PATCH /users/:id applies. The
         * owner is exempt inside their own tag. */
        if (!isOwner && target.role >= actor.role) {
            throw new NotAllowedError(request.params.userId);
        }

        await removeMember(request.server, tag, targetId);

        return response.code(204).send();
    },
};
